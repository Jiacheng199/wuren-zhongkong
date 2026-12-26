/**
 * 纯静态前端 UI Ed25519 签名热更新管理器（含白屏熔断与直播期安全隔离，RD-0065）。
 *
 * 安全红线：
 * - 仅允许加载经内置 Ed25519 公钥验签通过的纯静态 renderer 资源，严禁 main/preload、符号链接、路径穿越或未签名额外文件。
 * - 直播中绝不主动刷新或切换运行中的前端页面；`apply()` 在直播中直接拒绝。
 * - 白屏熔断 `reportLoadFailure()` 触发后立即拉黑版本、清空 `activeVersion` 并持久化 `ui-state.json`，即刻回落内置版。
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import {
  HOTFIX_LIMITS,
  HOTFIX_PUBLIC_KEY_PEM,
  type HotfixTrackStatus,
  type SignedHotfixEnvelope,
  type UiHotfixManifest
} from '@shared/hotfix'
import { isPrivateLanHost } from '../updater/config'
import {
  isAppVersionCompatible,
  isSafeArtifactPath,
  isSafeUiRelativePath,
  isValidSha256,
  matchesChannel,
  safeGunzip,
  sanitizeChannel,
  sha256Hex,
  verifySignedEnvelope
} from './crypto'

const HOTFIX_VERSION_RE = /^[a-zA-Z0-9._-]{1,48}$/
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_BLACKLIST_ENTRIES = 100
const DEFAULT_FETCH_TIMEOUT_MS = 15_000

/** 允许作为页面入口（`<name>/index.html`）的 renderer 目录白名单（排除 `assets`） */
const UI_ENTRY_PAGES = new Set([
  'console',
  'config',
  'feedback',
  'recap',
  'navigation',
  'prompter',
  'media-config',
  'player',
  'voice',
  'webTabs'
])

export interface UiHotfixSource {
  url: string
  headers?: Record<string, string>
}

export type UiHotfixFetcher = (
  url: string,
  headers?: Record<string, string>,
  maxBytes?: number
) => Promise<Buffer>

export interface UiHotfixManagerOptions {
  /** 用户数据根目录（内部持久化到 `<dir>/hotfix/ui/` 与 `<dir>/hotfix/ui-state.json`） */
  dir: string
  appVersion: string
  builtinVersion?: string
  getSource: () => UiHotfixSource | null
  getChannel: () => string
  isLive: () => boolean
  publicKeyPem?: string
  fetcher?: UiHotfixFetcher
  now?: () => number
  onLog?: (level: 'info' | 'warn', message: string) => void
}

export interface UiHotfixCheckResult {
  ok: boolean
  updated: boolean
  action: 'staged' | 'rollback' | 'pending-rollback' | 'noop' | 'rejected'
  version?: string
  message: string
  status: HotfixTrackStatus
}

export interface UiHotfixBootResult {
  activated: boolean
  rolledBack?: boolean
  version?: string
  reason?: string
  status: HotfixTrackStatus
}

export interface UiHotfixApplyResult {
  ok: boolean
  applied: boolean
  version?: string
  message: string
  status: HotfixTrackStatus
}

export interface UiHotfixRollbackResult {
  ok: boolean
  deferred: boolean
  message: string
  status: HotfixTrackStatus
}

export interface UiHotfixManager {
  check(): Promise<UiHotfixCheckResult>
  activateStagedOnBoot(): UiHotfixBootResult
  resolveEntry(name: string): { file: string; version: string } | null
  reportLoadFailure(version: string, reason: string): { blacklisted: boolean; status: HotfixTrackStatus }
  markLoadHealthy(version: string): void
  apply(): UiHotfixApplyResult
  rollback(): UiHotfixRollbackResult
  getStatus(): HotfixTrackStatus
}

interface UiHotfixState {
  activeVersion?: string
  stagedVersion?: string
  pendingRollback?: boolean
  blacklistedVersions: string[]
  lastCheckedAt?: number
  lastError?: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isValidVersionId(raw: unknown): raw is string {
  return typeof raw === 'string' && HOTFIX_VERSION_RE.test(raw) && !FORBIDDEN_KEYS.has(raw) && raw !== '.' && raw !== '..'
}

function isStrictUiPath(relPath: unknown): relPath is string {
  if (!isSafeUiRelativePath(relPath)) return false
  const segments = relPath.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || FORBIDDEN_KEYS.has(seg)) return false
  }
  return true
}

function hasValidPageEntry(files: Record<string, string>): boolean {
  for (const key of Object.keys(files)) {
    const parts = key.split('/')
    if (parts.length === 2 && parts[1] === 'index.html' && UI_ENTRY_PAGES.has(parts[0]!)) {
      return true
    }
  }
  return false
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`
}

async function defaultHttpsFetcher(url: string, headers?: Record<string, string>, maxBytes = HOTFIX_LIMITS.uiBundleMaxBytes): Promise<Buffer> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('热更新地址格式无效')
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isPrivateLanHost(parsed.hostname))) {
    throw new Error('热更新仅允许使用 HTTPS 或受信任的局域网地址')
  }

  const response = await fetch(parsed.href, {
    method: 'GET',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS)
  })
  if (!response.ok) {
    throw new Error(`热更新拉取失败（HTTP ${response.status}）`)
  }

  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`热更新响应体超过大小上限（${declared} > ${maxBytes}）`)
    }
  }

  if (!response.body) {
    const ab = await response.arrayBuffer()
    if (ab.byteLength > maxBytes) {
      throw new Error(`热更新响应体超过大小上限（${ab.byteLength} > ${maxBytes}）`)
    }
    return Buffer.from(ab)
  }

  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error(`热更新响应体超过大小上限（>${maxBytes} 字节）`)
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      }
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

function validateManifestFilesMap(rawFiles: unknown): { ok: true; files: Record<string, string> } | { ok: false; reason: string } {
  if (!isPlainObject(rawFiles)) {
    return { ok: false, reason: '清单缺少合法的 files 校验表' }
  }
  const keys = Object.keys(rawFiles)
  if (keys.length === 0) {
    return { ok: false, reason: '清单 files 列表为空' }
  }
  if (keys.length > HOTFIX_LIMITS.uiMaxFiles) {
    return { ok: false, reason: `清单文件数超过上限（${keys.length} > ${HOTFIX_LIMITS.uiMaxFiles}）` }
  }
  const files: Record<string, string> = Object.create(null) as Record<string, string>
  for (const key of keys) {
    if (!isStrictUiPath(key)) {
      return { ok: false, reason: `清单包含非法前端路径: ${key}` }
    }
    const hash = rawFiles[key]
    if (!isValidSha256(hash)) {
      return { ok: false, reason: `清单文件 SHA-256 格式无效: ${key}` }
    }
    files[key] = hash.toLowerCase()
  }
  if (!hasValidPageEntry(files)) {
    return { ok: false, reason: '清单未包含任何合法前端页面入口（如 console/index.html）' }
  }
  return { ok: true, files }
}

function validateArtifactRef(manifest: UiHotfixManifest): { ok: true; path: string; sha256: string; size: number; uncompressedMaxBytes: number } | { ok: false; reason: string } {
  const artifact = manifest.artifact
  if (!artifact || typeof artifact !== 'object') {
    return { ok: false, reason: '清单缺少 artifact 描述' }
  }
  if (!isSafeArtifactPath(artifact.path)) {
    return { ok: false, reason: '清单 artifact.path 路径不安全' }
  }
  if (!isValidSha256(artifact.sha256)) {
    return { ok: false, reason: '清单 artifact.sha256 格式无效' }
  }
  if (typeof artifact.size !== 'number' || !Number.isInteger(artifact.size) || artifact.size <= 0 || artifact.size > HOTFIX_LIMITS.uiBundleMaxBytes) {
    return { ok: false, reason: '清单 artifact.size 超出合法范围' }
  }
  if (
    artifact.uncompressedMaxBytes !== undefined &&
    (typeof artifact.uncompressedMaxBytes !== 'number' || !Number.isInteger(artifact.uncompressedMaxBytes) || artifact.uncompressedMaxBytes <= 0)
  ) {
    return { ok: false, reason: '清单 artifact.uncompressedMaxBytes 格式无效' }
  }
  const uncompressedMaxBytes = Math.min(
    artifact.uncompressedMaxBytes ?? HOTFIX_LIMITS.uiUncompressedMaxBytes,
    HOTFIX_LIMITS.uiUncompressedMaxBytes
  )
  return {
    ok: true,
    path: artifact.path,
    sha256: artifact.sha256.toLowerCase(),
    size: artifact.size,
    uncompressedMaxBytes
  }
}

function collectDiskFilesNoSymlink(rootDir: string): { ok: true; files: string[] } | { ok: false; reason: string } {
  const out: string[] = []
  const walk = (currentDir: string, prefix: string): { ok: true } | { ok: false; reason: string } => {
    const entries = readdirSync(currentDir)
    for (const entry of entries) {
      const fullPath = join(currentDir, entry)
      const stat = lstatSync(fullPath)
      if (stat.isSymbolicLink()) {
        return { ok: false, reason: `热更新目录包含非法符号链接: ${prefix ? `${prefix}/${entry}` : entry}` }
      }
      const rel = prefix ? `${prefix}/${entry}` : entry
      if (stat.isDirectory()) {
        const sub = walk(fullPath, rel)
        if (!sub.ok) return sub
      } else if (stat.isFile()) {
        out.push(rel)
      } else {
        return { ok: false, reason: `热更新目录包含非普通文件: ${rel}` }
      }
    }
    return { ok: true }
  }
  const res = walk(rootDir, '')
  if (!res.ok) return res
  return { ok: true, files: out }
}

export function createUiHotfixManager(options: UiHotfixManagerOptions): UiHotfixManager {
  const hotfixDir = join(options.dir, 'hotfix')
  const uiRootDir = join(hotfixDir, 'ui')
  const stateFilePath = join(hotfixDir, 'ui-state.json')
  const builtinVersion = options.builtinVersion ?? options.appVersion
  const publicKeyPem = options.publicKeyPem ?? HOTFIX_PUBLIC_KEY_PEM
  const fetcher = options.fetcher ?? defaultHttpsFetcher
  const now = options.now ?? (() => Date.now())
  const log = options.onLog ?? (() => {})
  const healthyVersions = new Set<string>()

  const loadState = (): UiHotfixState => {
    const empty: UiHotfixState = { blacklistedVersions: [] }
    try {
      if (!existsSync(stateFilePath)) return empty
      const stat = lstatSync(stateFilePath)
      if (!stat.isFile()) return empty
      const parsed = JSON.parse(readFileSync(stateFilePath, 'utf8')) as unknown
      if (!isPlainObject(parsed)) return empty
      const next: UiHotfixState = { blacklistedVersions: [] }
      if (isValidVersionId(parsed['activeVersion'])) next.activeVersion = parsed['activeVersion']
      if (isValidVersionId(parsed['stagedVersion'])) next.stagedVersion = parsed['stagedVersion']
      if (parsed['pendingRollback'] === true) next.pendingRollback = true
      if (Array.isArray(parsed['blacklistedVersions'])) {
        const seen = new Set<string>()
        for (const item of parsed['blacklistedVersions']) {
          if (isValidVersionId(item) && !seen.has(item)) {
            seen.add(item)
            next.blacklistedVersions.push(item)
            if (next.blacklistedVersions.length >= MAX_BLACKLIST_ENTRIES) break
          }
        }
      }
      if (typeof parsed['lastCheckedAt'] === 'number' && Number.isFinite(parsed['lastCheckedAt'])) {
        next.lastCheckedAt = parsed['lastCheckedAt']
      }
      if (typeof parsed['lastError'] === 'string' && parsed['lastError'].length > 0) {
        next.lastError = parsed['lastError'].slice(0, 300)
      }
      return next
    } catch {
      return empty
    }
  }

  let state: UiHotfixState = loadState()

  const saveState = (): void => {
    mkdirSync(hotfixDir, { recursive: true })
    const serialized: UiHotfixState = {
      blacklistedVersions: state.blacklistedVersions.slice(-MAX_BLACKLIST_ENTRIES)
    }
    if (state.activeVersion) serialized.activeVersion = state.activeVersion
    if (state.stagedVersion) serialized.stagedVersion = state.stagedVersion
    if (state.pendingRollback) serialized.pendingRollback = true
    if (state.lastCheckedAt !== undefined) serialized.lastCheckedAt = state.lastCheckedAt
    if (state.lastError) serialized.lastError = state.lastError.slice(0, 300)

    const tmpPath = `${stateFilePath}.${process.pid}.${now()}.tmp`
    writeFileSync(tmpPath, JSON.stringify(serialized, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, stateFilePath)
  }

  const getStatus = (): HotfixTrackStatus => {
    const activeValid = Boolean(state.activeVersion && !state.blacklistedVersions.includes(state.activeVersion))
    const status: HotfixTrackStatus = {
      activeSource: activeValid ? 'hotfix' : 'builtin',
      activeVersion: activeValid && state.activeVersion ? state.activeVersion : builtinVersion,
      blacklistedCount: state.blacklistedVersions.length
    }
    if (state.stagedVersion) status.stagedVersion = state.stagedVersion
    if (state.lastCheckedAt !== undefined) status.lastCheckedAt = state.lastCheckedAt
    if (state.lastError) status.lastError = state.lastError
    return status
  }

  const verifyInstalledVersion = (version: string): { ok: true; manifest: UiHotfixManifest } | { ok: false; reason: string } => {
    if (!isValidVersionId(version)) {
      return { ok: false, reason: '热更新版本号格式无效' }
    }
    if (state.blacklistedVersions.includes(version)) {
      return { ok: false, reason: `版本 ${version} 已被白屏熔断拉黑` }
    }
    const versionDir = join(uiRootDir, version)
    const resolvedRoot = resolve(uiRootDir)
    const resolvedVersion = resolve(versionDir)
    if (!resolvedVersion.startsWith(`${resolvedRoot}${sep}`)) {
      return { ok: false, reason: '热更新版本目录路径越界' }
    }
    if (!existsSync(versionDir)) {
      return { ok: false, reason: `热更新目录不存在: ${version}` }
    }
    const dirStat = lstatSync(versionDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false, reason: `热更新版本目录类型非法: ${version}` }
    }

    const signedManifestPath = join(versionDir, 'manifest.signed.json')
    if (!existsSync(signedManifestPath)) {
      return { ok: false, reason: '缺少本地签名清单 manifest.signed.json' }
    }
    const manifestStat = lstatSync(signedManifestPath)
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile() || manifestStat.size > HOTFIX_LIMITS.manifestMaxBytes) {
      return { ok: false, reason: '本地签名清单文件异常' }
    }

    let envelope: unknown
    try {
      envelope = JSON.parse(readFileSync(signedManifestPath, 'utf8'))
    } catch {
      return { ok: false, reason: '本地签名清单 JSON 解析失败' }
    }
    const verified = verifySignedEnvelope<UiHotfixManifest>(envelope, 'ui', publicKeyPem)
    if (!verified.ok) return verified
    const manifest = verified.manifest
    if (manifest.version !== version) {
      return { ok: false, reason: '本地签名清单版本号与目录不一致' }
    }
    if (manifest.rollbackToBuiltIn) {
      return { ok: false, reason: '回滚清单不可作为前端热更版本激活' }
    }
    if (!isAppVersionCompatible(options.appVersion, manifest.minAppVersion, manifest.maxAppVersion)) {
      return { ok: false, reason: `热更版本 ${version} 与当前客户端版本 ${options.appVersion} 不兼容` }
    }

    const filesCheck = validateManifestFilesMap(manifest.files)
    if (!filesCheck.ok) return filesCheck
    const expectedFiles = filesCheck.files

    const diskWalk = collectDiskFilesNoSymlink(versionDir)
    if (!diskWalk.ok) return diskWalk

    const diskNonManifest = diskWalk.files.filter((rel) => rel !== 'manifest.signed.json')
    const expectedKeys = Object.keys(expectedFiles)
    if (diskNonManifest.length !== expectedKeys.length) {
      return { ok: false, reason: '磁盘文件数量与签名清单不一致' }
    }
    for (const rel of diskNonManifest) {
      if (!Object.prototype.hasOwnProperty.call(expectedFiles, rel)) {
        return { ok: false, reason: `磁盘存在签名清单外的未授权文件: ${rel}` }
      }
      const fullPath = join(versionDir, ...rel.split('/'))
      const resolvedFile = resolve(fullPath)
      if (!resolvedFile.startsWith(`${resolvedVersion}${sep}`)) {
        return { ok: false, reason: `文件路径越界: ${rel}` }
      }
      const actualHash = sha256Hex(readFileSync(fullPath))
      if (actualHash !== expectedFiles[rel]) {
        return { ok: false, reason: `磁盘文件校验失败（疑似被篡改）: ${rel}` }
      }
    }
    return { ok: true, manifest }
  }

  const stageFilesAtomically = (
    version: string,
    decodedFiles: Map<string, Buffer>,
    envelope: SignedHotfixEnvelope<UiHotfixManifest>
  ): void => {
    mkdirSync(uiRootDir, { recursive: true })
    const resolvedRoot = resolve(uiRootDir)
    const versionDir = join(uiRootDir, version)
    const tmpDir = join(uiRootDir, `${version}.tmp`)
    const backupDir = join(uiRootDir, `${version}.bak.${now()}`)

    if (!resolve(versionDir).startsWith(`${resolvedRoot}${sep}`) || !resolve(tmpDir).startsWith(`${resolvedRoot}${sep}`)) {
      throw new Error('热更新暂存目录越界')
    }

    rmSync(tmpDir, { recursive: true, force: true })
    mkdirSync(tmpDir, { recursive: true })

    let movedExisting = false
    try {
      const resolvedTmp = resolve(tmpDir)
      for (const [relPath, content] of decodedFiles.entries()) {
        const destPath = join(tmpDir, ...relPath.split('/'))
        const resolvedDest = resolve(destPath)
        if (!resolvedDest.startsWith(`${resolvedTmp}${sep}`)) {
          throw new Error(`暂存文件路径越界: ${relPath}`)
        }
        mkdirSync(dirname(destPath), { recursive: true })
        writeFileSync(destPath, content)
      }
      writeFileSync(join(tmpDir, 'manifest.signed.json'), JSON.stringify(envelope, null, 2), { encoding: 'utf8', mode: 0o600 })

      if (existsSync(versionDir)) {
        rmSync(backupDir, { recursive: true, force: true })
        renameSync(versionDir, backupDir)
        movedExisting = true
      }
      renameSync(tmpDir, versionDir)
      if (movedExisting) {
        rmSync(backupDir, { recursive: true, force: true })
      }
    } catch (error) {
      rmSync(tmpDir, { recursive: true, force: true })
      if (movedExisting && !existsSync(versionDir) && existsSync(backupDir)) {
        try {
          renameSync(backupDir, versionDir)
        } catch {
          // 忽略恢复失败，调用方将回退内置版
        }
      }
      throw error
    }
  }

  const check = async (): Promise<UiHotfixCheckResult> => {
    state.lastCheckedAt = now()
    const source = options.getSource()
    if (!source || !source.url || !source.url.trim()) {
      state.lastError = '未配置热更新源地址'
      saveState()
      return { ok: false, updated: false, action: 'rejected', message: state.lastError, status: getStatus() }
    }

    const baseUrl = normalizeBaseUrl(source.url)
    const manifestUrl = `${baseUrl}hotfix/ui-manifest.json`

    let manifestRaw: Buffer
    try {
      manifestRaw = await fetcher(manifestUrl, source.headers, HOTFIX_LIMITS.manifestMaxBytes)
    } catch (error) {
      const message = error instanceof Error ? error.message : '拉取前端热更新清单失败'
      state.lastError = message
      saveState()
      log('warn', `[ui-hotfix] ${message}`)
      return { ok: false, updated: false, action: 'rejected', message, status: getStatus() }
    }

    if (manifestRaw.byteLength > HOTFIX_LIMITS.manifestMaxBytes) {
      const message = `前端热更新清单超过大小上限（${manifestRaw.byteLength} > ${HOTFIX_LIMITS.manifestMaxBytes}）`
      state.lastError = message
      saveState()
      return { ok: false, updated: false, action: 'rejected', message, status: getStatus() }
    }

    let parsedEnvelope: unknown
    try {
      parsedEnvelope = JSON.parse(manifestRaw.toString('utf8'))
    } catch {
      const message = '前端热更新清单 JSON 解析失败'
      state.lastError = message
      saveState()
      return { ok: false, updated: false, action: 'rejected', message, status: getStatus() }
    }

    const verified = verifySignedEnvelope<UiHotfixManifest>(parsedEnvelope, 'ui', publicKeyPem)
    if (!verified.ok) {
      state.lastError = verified.reason
      saveState()
      log('warn', `[ui-hotfix] 验签拒绝: ${verified.reason}`)
      return { ok: false, updated: false, action: 'rejected', message: verified.reason, status: getStatus() }
    }

    const manifest = verified.manifest
    const signedEnvelope = parsedEnvelope as SignedHotfixEnvelope<UiHotfixManifest>

    if (!isAppVersionCompatible(options.appVersion, manifest.minAppVersion, manifest.maxAppVersion)) {
      state.lastError = undefined
      saveState()
      return {
        ok: true,
        updated: false,
        action: 'noop',
        version: manifest.version,
        message: `热更版本 ${manifest.version} 不适用于当前客户端 ${options.appVersion}`,
        status: getStatus()
      }
    }

    const currentChannel = sanitizeChannel(options.getChannel())
    if (!matchesChannel(manifest.channels, currentChannel)) {
      state.lastError = undefined
      saveState()
      return {
        ok: true,
        updated: false,
        action: 'noop',
        version: manifest.version,
        message: `热更版本 ${manifest.version} 未命中当前灰度分组 ${currentChannel}`,
        status: getStatus()
      }
    }

    // 远端紧急回滚指令
    if (manifest.rollbackToBuiltIn === true) {
      state.lastError = undefined
      if (!options.isLive()) {
        state.activeVersion = undefined
        state.stagedVersion = undefined
        state.pendingRollback = undefined
        saveState()
        log('info', `[ui-hotfix] 已执行远端回滚清单 ${manifest.version}，切回内置界面`)
        return {
          ok: true,
          updated: true,
          action: 'rollback',
          version: manifest.version,
          message: '已按远端签名指令回滚至内置界面',
          status: getStatus()
        }
      }
      state.stagedVersion = undefined
      state.pendingRollback = true
      saveState()
      log('info', `[ui-hotfix] 直播中收到回滚清单 ${manifest.version}，已登记 pendingRollback`)
      return {
        ok: true,
        updated: true,
        action: 'pending-rollback',
        version: manifest.version,
        message: '直播进行中，已登记回滚至内置界面，下播或下次启动生效',
        status: getStatus()
      }
    }

    if (state.blacklistedVersions.includes(manifest.version)) {
      const message = `版本 ${manifest.version} 已被白屏熔断拉黑，拒绝重复安装`
      state.lastError = message
      saveState()
      return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
    }

    if (state.activeVersion === manifest.version && verifyInstalledVersion(manifest.version).ok) {
      state.pendingRollback = undefined
      state.lastError = undefined
      saveState()
      return {
        ok: true,
        updated: false,
        action: 'noop',
        version: manifest.version,
        message: `当前已是最新前端热更版本 ${manifest.version}`,
        status: getStatus()
      }
    }

    if (state.stagedVersion === manifest.version && verifyInstalledVersion(manifest.version).ok) {
      state.pendingRollback = undefined
      state.lastError = undefined
      saveState()
      return {
        ok: true,
        updated: false,
        action: 'noop',
        version: manifest.version,
        message: `前端热更版本 ${manifest.version} 已暂存，等待应用或下次启动生效`,
        status: getStatus()
      }
    }

    const artifactCheck = validateArtifactRef(manifest)
    if (!artifactCheck.ok) {
      state.lastError = artifactCheck.reason
      saveState()
      return { ok: false, updated: false, action: 'rejected', version: manifest.version, message: artifactCheck.reason, status: getStatus() }
    }

    const filesCheck = validateManifestFilesMap(manifest.files)
    if (!filesCheck.ok) {
      state.lastError = filesCheck.reason
      saveState()
      return { ok: false, updated: false, action: 'rejected', version: manifest.version, message: filesCheck.reason, status: getStatus() }
    }
    const expectedFiles = filesCheck.files

    const artifactUrl = `${baseUrl}hotfix/${artifactCheck.path}`
    let bundleGz: Buffer
    try {
      bundleGz = await fetcher(artifactUrl, source.headers, HOTFIX_LIMITS.uiBundleMaxBytes)
    } catch (error) {
      const message = error instanceof Error ? error.message : '拉取前端热更新包失败'
      state.lastError = message
      saveState()
      return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
    }

    if (bundleGz.byteLength > HOTFIX_LIMITS.uiBundleMaxBytes) {
      const message = `热更新包超过下载大小上限（${bundleGz.byteLength} > ${HOTFIX_LIMITS.uiBundleMaxBytes}）`
      state.lastError = message
      saveState()
      return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
    }
    if (bundleGz.byteLength !== artifactCheck.size) {
      const message = `热更新包字节长度与签名清单不一致（${bundleGz.byteLength} !== ${artifactCheck.size}）`
      state.lastError = message
      saveState()
      return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
    }
    const actualBundleHash = sha256Hex(bundleGz)
    if (actualBundleHash !== artifactCheck.sha256) {
      const message = '热更新包整体 SHA-256 校验失败'
      state.lastError = message
      saveState()
      return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
    }

    let decompressed: Buffer
    try {
      decompressed = safeGunzip(bundleGz, artifactCheck.uncompressedMaxBytes)
    } catch (error) {
      const message = error instanceof Error ? `热更新包解压失败: ${error.message}` : '热更新包解压超限或损坏'
      state.lastError = message
      saveState()
      return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
    }

    let bundleObj: unknown
    try {
      bundleObj = JSON.parse(decompressed.toString('utf8'))
    } catch {
      const message = '热更新包 JSON 解析失败'
      state.lastError = message
      saveState()
      return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
    }

    if (!isPlainObject(bundleObj) || bundleObj['format'] !== 1 || !isPlainObject(bundleObj['files'])) {
      const message = '热更新包内部格式无效（需为 { format: 1, files }）'
      state.lastError = message
      saveState()
      return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
    }

    const bundleFiles = bundleObj['files'] as Record<string, unknown>
    const bundleKeys = Object.keys(bundleFiles)
    const expectedKeys = Object.keys(expectedFiles)

    if (bundleKeys.length > HOTFIX_LIMITS.uiMaxFiles) {
      const message = `热更新包文件数超过上限（${bundleKeys.length} > ${HOTFIX_LIMITS.uiMaxFiles}）`
      state.lastError = message
      saveState()
      return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
    }

    for (const relPath of bundleKeys) {
      if (!isStrictUiPath(relPath)) {
        const message = `热更新包包含非法路径: ${relPath}`
        state.lastError = message
        saveState()
        return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
      }
      if (!Object.prototype.hasOwnProperty.call(expectedFiles, relPath)) {
        const message = `热更新包包含清单外未签名文件: ${relPath}`
        state.lastError = message
        saveState()
        return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
      }
    }

    for (const relPath of expectedKeys) {
      if (!Object.prototype.hasOwnProperty.call(bundleFiles, relPath)) {
        const message = `热更新包缺少清单声明文件: ${relPath}`
        state.lastError = message
        saveState()
        return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
      }
    }

    const decodedFiles = new Map<string, Buffer>()
    let totalDecodedBytes = 0
    for (const relPath of expectedKeys) {
      const rawContent = bundleFiles[relPath]
      if (typeof rawContent !== 'string' || rawContent.length % 4 !== 0 || !BASE64_RE.test(rawContent)) {
        const message = `热更新包文件 base64 编码无效: ${relPath}`
        state.lastError = message
        saveState()
        return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
      }
      const contentBuf = Buffer.from(rawContent, 'base64')
      totalDecodedBytes += contentBuf.byteLength
      if (totalDecodedBytes > artifactCheck.uncompressedMaxBytes) {
        const message = '热更新包解码总字节数超过安全上限'
        state.lastError = message
        saveState()
        return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
      }
      const fileHash = sha256Hex(contentBuf)
      if (fileHash !== expectedFiles[relPath]) {
        const message = `热更新包单文件 SHA-256 校验失败: ${relPath}`
        state.lastError = message
        saveState()
        return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
      }
      decodedFiles.set(relPath, contentBuf)
    }

    try {
      stageFilesAtomically(manifest.version, decodedFiles, signedEnvelope)
    } catch (error) {
      const message = error instanceof Error ? `热更新包落盘失败: ${error.message}` : '热更新包落盘失败'
      state.lastError = message
      saveState()
      return { ok: false, updated: false, action: 'rejected', version: manifest.version, message, status: getStatus() }
    }

    state.stagedVersion = manifest.version
    state.pendingRollback = undefined
    state.lastError = undefined
    saveState()
    log('info', `[ui-hotfix] 已下载并暂存前端热更版本 ${manifest.version}（共 ${decodedFiles.size} 个文件）`)
    return {
      ok: true,
      updated: true,
      action: 'staged',
      version: manifest.version,
      message: options.isLive()
        ? `前端热更 ${manifest.version} 已暂存，直播不中断，下播后可应用或下次启动自动生效`
        : `前端热更 ${manifest.version} 已下载并校验完成，等待应用或下次启动生效`,
      status: getStatus()
    }
  }

  const activateStagedOnBoot = (): UiHotfixBootResult => {
    state = loadState()

    if (state.pendingRollback) {
      state.activeVersion = undefined
      state.stagedVersion = undefined
      state.pendingRollback = undefined
      state.lastError = undefined
      saveState()
      log('info', '[ui-hotfix] 启动阶段执行待定回滚，已切回内置界面')
      return { activated: false, rolledBack: true, status: getStatus() }
    }

    // 检查现有 activeVersion 是否仍兼容且磁盘文件完整
    if (state.activeVersion) {
      const activeCheck = verifyInstalledVersion(state.activeVersion)
      if (!activeCheck.ok) {
        log('warn', `[ui-hotfix] 已激活版本 ${state.activeVersion} 启动自检失败，回落内置版: ${activeCheck.reason}`)
        state.activeVersion = undefined
        state.lastError = activeCheck.reason
        saveState()
      }
    }

    if (!state.stagedVersion) {
      return { activated: false, version: state.activeVersion, status: getStatus() }
    }

    const candidate = state.stagedVersion
    const verified = verifyInstalledVersion(candidate)
    if (!verified.ok) {
      log('warn', `[ui-hotfix] 暂存版本 ${candidate} 启动复验失败，已丢弃: ${verified.reason}`)
      state.stagedVersion = undefined
      state.lastError = verified.reason
      saveState()
      return { activated: false, reason: verified.reason, status: getStatus() }
    }

    state.activeVersion = candidate
    state.stagedVersion = undefined
    state.lastError = undefined
    saveState()
    log('info', `[ui-hotfix] 启动阶段已激活前端热更版本 ${candidate}`)
    return { activated: true, version: candidate, status: getStatus() }
  }

  const resolveEntry = (name: string): { file: string; version: string } | null => {
    if (!UI_ENTRY_PAGES.has(name)) return null
    const active = state.activeVersion
    if (!active || state.blacklistedVersions.includes(active)) return null
    if (state.pendingRollback && !options.isLive()) return null

    const versionDir = join(uiRootDir, active)
    const entryFile = join(versionDir, name, 'index.html')
    const resolvedVersionDir = resolve(versionDir)
    const resolvedEntry = resolve(entryFile)
    if (!resolvedEntry.startsWith(`${resolvedVersionDir}${sep}`)) return null

    try {
      if (!existsSync(entryFile)) return null
      const stat = lstatSync(entryFile)
      if (stat.isSymbolicLink() || !stat.isFile()) return null
      return { file: entryFile, version: active }
    } catch {
      return null
    }
  }

  const reportLoadFailure = (version: string, reason: string): { blacklisted: boolean; status: HotfixTrackStatus } => {
    const cleanVersion = typeof version === 'string' ? version.trim() : ''
    let blacklisted = false
    if (isValidVersionId(cleanVersion)) {
      if (!state.blacklistedVersions.includes(cleanVersion)) {
        state.blacklistedVersions.push(cleanVersion)
        if (state.blacklistedVersions.length > MAX_BLACKLIST_ENTRIES) {
          state.blacklistedVersions = state.blacklistedVersions.slice(-MAX_BLACKLIST_ENTRIES)
        }
      }
      blacklisted = true
      healthyVersions.delete(cleanVersion)
      if (state.stagedVersion === cleanVersion) {
        state.stagedVersion = undefined
      }
    }
    state.activeVersion = undefined
    state.lastError = `白屏熔断(${cleanVersion || 'unknown'}): ${reason || '页面加载失败'}`
    saveState()
    log('warn', `[ui-hotfix] ${state.lastError}，已回落内置界面`)
    return { blacklisted, status: getStatus() }
  }

  const markLoadHealthy = (version: string): void => {
    if (!isValidVersionId(version)) return
    healthyVersions.add(version)
    log('info', `[ui-hotfix] 前端热更版本 ${version} 首屏渲染健康`)
  }

  const apply = (): UiHotfixApplyResult => {
    if (options.isLive()) {
      return {
        ok: false,
        applied: false,
        message: '直播进行中，禁止应用界面热更新，请下播后再切换',
        status: getStatus()
      }
    }
    if (state.pendingRollback) {
      state.activeVersion = undefined
      state.stagedVersion = undefined
      state.pendingRollback = undefined
      state.lastError = undefined
      saveState()
      return {
        ok: true,
        applied: true,
        message: '已执行待定回滚，切回内置界面',
        status: getStatus()
      }
    }
    if (!state.stagedVersion) {
      return {
        ok: false,
        applied: false,
        message: '当前没有已暂存的前端热更新',
        status: getStatus()
      }
    }
    const candidate = state.stagedVersion
    const verified = verifyInstalledVersion(candidate)
    if (!verified.ok) {
      state.stagedVersion = undefined
      state.lastError = verified.reason
      saveState()
      return {
        ok: false,
        applied: false,
        message: `待激活前端热更复验失败: ${verified.reason}`,
        status: getStatus()
      }
    }
    state.activeVersion = candidate
    state.stagedVersion = undefined
    state.pendingRollback = undefined
    state.lastError = undefined
    saveState()
    log('info', `[ui-hotfix] 已激活前端热更版本 ${candidate}`)
    return {
      ok: true,
      applied: true,
      version: candidate,
      message: `前端热更版本 ${candidate} 已激活`,
      status: getStatus()
    }
  }

  const rollback = (): UiHotfixRollbackResult => {
    const live = options.isLive()
    state.activeVersion = undefined
    state.stagedVersion = undefined
    state.pendingRollback = undefined
    state.lastError = undefined
    saveState()
    if (live) {
      log('info', '[ui-hotfix] 直播中已写入回滚至内置版状态，当前窗口保持不刷新')
      return {
        ok: true,
        deferred: true,
        message: '已清除热更新状态，直播中不中断当前界面，将在下播或重启后切回内置版',
        status: getStatus()
      }
    }
    log('info', '[ui-hotfix] 已回滚至内置界面')
    return {
      ok: true,
      deferred: false,
      message: '已回滚至内置界面',
      status: getStatus()
    }
  }

  return {
    check,
    activateStagedOnBoot,
    resolveEntry,
    reportLoadFailure,
    markLoadHealthy,
    apply,
    rollback,
    getStatus
  }
}
