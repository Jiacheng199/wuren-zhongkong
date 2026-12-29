/**
 * 百应读取规则（BAIYING_RULES）Ed25519 签名热更新管理器（RD-0065）。
 *
 * 安全红线：
 * 1. 所有远程下载强制 HTTPS + 流式体积上限，防超限与明文劫持。
 * 2. 所有远端与本地磁盘规则均必须通过 Ed25519 公钥验签、软件版本区间、SHA-256 及语义白名单校验。
 * 3. urlPatterns.liveConsole 每一项必须为 https://buyin.jinritemai.com/ 前缀，严禁把中控台指向外部域名。
 * 4. 直播中严禁热替换或立即回滚生效中的规则，只允许暂存到 staged.json，待下播后 apply()。
 * 5. 启动加载任何异常/篡改/缺失一律静默回落内置 builtinRules，绝不阻断启动。
 * 6. 换上以后读不到页面、旧规则却读得到（./rulesWatch 判断）：退回旧规则，这一版记进 rejected.json 不再自动装（运营手动点“检查热更新”可以再装）。
 *    直播中也退：换回来的是原来就能用的规则，不是新规则。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PageRules } from '@shared/adapter'
import {
  HOTFIX_LIMITS,
  HOTFIX_PUBLIC_KEY_PEM,
  type HotfixTrackStatus,
  type RulesHotfixManifest,
  type SignedHotfixEnvelope
} from '@shared/hotfix'
import { parseRuleSet, RULE_KEYS } from '../../preload/page/rules'
import { isPrivateLanHost } from '../updater/config'
import {
  isAppVersionCompatible,
  isSafeArtifactPath,
  isValidSha256,
  matchesChannel,
  sanitizeChannel,
  sha256Hex,
  verifySignedEnvelope
} from './crypto'
import type { RulesFallback, RulesTrial } from './rulesWatch'

const LIVE_CONSOLE_PREFIX = 'https://buyin.jinritemai.com/'
const LIVE_CONSOLE_HOST = 'buyin.jinritemai.com'
const REQUIRED_RULE_KEYS = [RULE_KEYS.live, RULE_KEYS.cart, RULE_KEYS.login] as const
const MAX_VERSION_LEN = 64
const MAX_URL_PATTERN_LEN = 512
const DEFAULT_FETCH_TIMEOUT_MS = 15_000
/** 最多记住这么多个退回过的版本 */
const REJECTED_MAX = 50

export interface HotfixSource {
  url: string
  headers?: Record<string, string>
}

export type HotfixFetcher = (url: string, headers?: Record<string, string>, maxBytes?: number) => Promise<Buffer>

export interface RulesHotfixManagerOptions {
  /** 应用数据目录，缓存存放于 <dir>/hotfix/rules/ */
  dir: string
  appVersion: string
  builtinRules: PageRules
  getSource: () => HotfixSource | null
  getChannel: () => string
  isLive: () => boolean
  publicKeyPem?: string
  fetcher?: HotfixFetcher
  onRulesApplied?: (rules: PageRules) => void
  now?: () => number
}

export interface RulesHotfixCheckResult {
  ok: boolean
  changed: boolean
  staged?: boolean
  message: string
  status: HotfixTrackStatus
}

export interface RulesHotfixActionResult {
  ok: boolean
  message: string
  status: HotfixTrackStatus
}

export interface RulesHotfixManager {
  loadInitialRules(): PageRules
  /** manual = 运营手动点的：退回过的那一版也再装一次（百应分批改版时，上次读不到是因为这台电脑上还是老页面） */
  check(manual?: boolean): Promise<RulesHotfixCheckResult>
  apply(): RulesHotfixActionResult
  rollback(): RulesHotfixActionResult
  getActiveRules(): PageRules
  /** 生效中的热更规则和能退回的规则；用着内置规则时是 undefined */
  getTrial(): RulesTrial | undefined
  /** 生效中的热更规则读不到页面：退回去，并记住这一版不再自动装。返回给运营看的说明 */
  reject(to: RulesFallback, lost: string[]): string
  getStatus(): HotfixTrackStatus
}

interface StoredRulesHotfix {
  envelope: SignedHotfixEnvelope<RulesHotfixManifest>
  rulesRaw: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateUrlPatternList(raw: unknown, fieldName: string, requireLiveConsoleOrigin: boolean): { ok: true; urls: string[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, reason: `urlPatterns.${fieldName} 必须为非空字符串数组` }
  }
  const urls: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || item !== item.trim() || item.length > MAX_URL_PATTERN_LEN) {
      return { ok: false, reason: `urlPatterns.${fieldName} 包含无效地址` }
    }
    let parsed: URL
    try {
      parsed = new URL(item)
    } catch {
      return { ok: false, reason: `urlPatterns.${fieldName} 包含非法 URL` }
    }
    if (parsed.protocol !== 'https:') {
      return { ok: false, reason: `urlPatterns.${fieldName} 仅允许 https 地址` }
    }
    if (requireLiveConsoleOrigin) {
      if (!item.startsWith(LIVE_CONSOLE_PREFIX) || parsed.hostname !== LIVE_CONSOLE_HOST) {
        return { ok: false, reason: `urlPatterns.liveConsole 每一项必须以 ${LIVE_CONSOLE_PREFIX} 开头` }
      }
    }
    urls.push(item)
  }
  return { ok: true, urls }
}

/**
 * 严格校验热更新下来的 BAIYING_RULES 结构与安全白名单：
 * - version 为非空字符串且不超过 64 字
 * - urlPatterns 含合法非空 liveConsole / shopAdmin / login，且 liveConsole 仅允许百应官方域名
 * - rules 必须完全通过 parseRuleSet（0 错误）并包含核心键 live / cart / login
 */
export function validateHotfixRules(raw: unknown): { ok: true; rules: PageRules } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: '规则文件根节点必须为 JSON 对象' }
  }
  const version = raw['version']
  if (typeof version !== 'string' || !version.trim() || version.length > MAX_VERSION_LEN) {
    return { ok: false, reason: '规则 version 必须为 1~64 字非空字符串' }
  }

  const urlPatternsRaw = raw['urlPatterns']
  if (!isPlainObject(urlPatternsRaw)) {
    return { ok: false, reason: '规则缺少 urlPatterns 配置' }
  }
  const liveConsole = validateUrlPatternList(urlPatternsRaw['liveConsole'], 'liveConsole', true)
  if (!liveConsole.ok) return liveConsole
  const shopAdmin = validateUrlPatternList(urlPatternsRaw['shopAdmin'], 'shopAdmin', false)
  if (!shopAdmin.ok) return shopAdmin
  const login = validateUrlPatternList(urlPatternsRaw['login'], 'login', false)
  if (!login.ok) return login

  const rulesObj = raw['rules']
  if (!isPlainObject(rulesObj)) {
    return { ok: false, reason: '规则缺少 rules 对象' }
  }

  const candidate: PageRules = {
    version,
    urlPatterns: {
      liveConsole: liveConsole.urls,
      shopAdmin: shopAdmin.urls,
      login: login.urls
    },
    rules: { ...rulesObj }
  }

  let parsedResult: ReturnType<typeof parseRuleSet>
  try {
    parsedResult = parseRuleSet(candidate)
  } catch {
    return { ok: false, reason: '规则字段结构解析异常' }
  }

  if (parsedResult.errors.length > 0) {
    return { ok: false, reason: `规则语法校验未通过：${parsedResult.errors[0]}` }
  }

  for (const key of REQUIRED_RULE_KEYS) {
    if (!parsedResult.ruleSet[key]) {
      return { ok: false, reason: `规则缺少核心键：${key}` }
    }
  }

  return { ok: true, rules: candidate }
}

function isAllowedHotfixProtocol(parsed: URL): boolean {
  return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isPrivateLanHost(parsed.hostname))
}

function normalizeHttpsBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('热更新源地址无效')
  }
  if (!isAllowedHotfixProtocol(parsed)) {
    throw new Error('热更新源地址仅允许 HTTPS 或受信任的局域网地址')
  }
  return parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`
}

/** 默认拉取器：允许 HTTPS 与受信任私网局域网 HTTP（后续强制 Ed25519 验签），按流式字节上限截断拒绝超限响应 */
export async function defaultHttpsFetcher(
  url: string,
  headers?: Record<string, string>,
  maxBytes: number = HOTFIX_LIMITS.rulesArtifactMaxBytes
): Promise<Buffer> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('热更新下载地址无效')
  }
  if (!isAllowedHotfixProtocol(parsed)) {
    throw new Error('热更新下载地址仅允许 HTTPS 或受信任的局域网地址')
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error('热更新字节上限配置无效')
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DEFAULT_FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(parsed.href, {
      method: 'GET',
      headers,
      redirect: 'follow',
      signal: controller.signal
    })
    if (res.url) {
      let finalUrl: URL
      try {
        finalUrl = new URL(res.url)
      } catch {
        throw new Error('热更新重定向地址无效')
      }
      if (!isAllowedHotfixProtocol(finalUrl)) {
        throw new Error('热更新重定向目标非 HTTPS 或受信任局域网地址')
      }
    }
    if (!res.ok) {
      throw new Error(`热更新下载失败（HTTP ${res.status}）`)
    }
    const contentLengthHeader = res.headers.get('content-length')
    if (contentLengthHeader !== null) {
      const declared = Number(contentLengthHeader)
      if (Number.isFinite(declared) && declared > maxBytes) {
        controller.abort()
        throw new Error('热更新响应超过体积上限')
      }
    }

    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.byteLength > maxBytes) throw new Error('热更新响应超过体积上限')
      return buf
    }

    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          controller.abort()
          await reader.cancel().catch(() => {})
          throw new Error('热更新响应超过体积上限')
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks, total)
  } finally {
    clearTimeout(timer)
  }
}

function validateManifestArtifact(manifest: RulesHotfixManifest): { ok: true; artifact: NonNullable<RulesHotfixManifest['artifact']> } | { ok: false; reason: string } {
  const artifact = manifest.artifact
  if (!artifact || !isPlainObject(artifact)) {
    return { ok: false, reason: '规则清单缺少 artifact 元数据' }
  }
  if (!isSafeArtifactPath(artifact.path)) {
    return { ok: false, reason: '规则制品路径不安全' }
  }
  if (!isValidSha256(artifact.sha256)) {
    return { ok: false, reason: '规则制品 SHA-256 格式无效' }
  }
  if (typeof artifact.size !== 'number' || !Number.isInteger(artifact.size) || artifact.size <= 0 || artifact.size > HOTFIX_LIMITS.rulesArtifactMaxBytes) {
    return { ok: false, reason: '规则制品大小无效或超出安全上限' }
  }
  return { ok: true, artifact }
}

function verifyStoredPayload(
  raw: unknown,
  appVersion: string,
  publicKeyPem: string
): { ok: true; manifest: RulesHotfixManifest; rules: PageRules; sha256: string } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: '本地规则缓存格式无效' }
  }
  const rulesRaw = raw['rulesRaw']
  if (typeof rulesRaw !== 'string' || !rulesRaw) {
    return { ok: false, reason: '本地规则缓存缺少正文' }
  }
  const verifiedEnv = verifySignedEnvelope<RulesHotfixManifest>(raw['envelope'], 'rules', publicKeyPem)
  if (!verifiedEnv.ok) return verifiedEnv

  const manifest = verifiedEnv.manifest
  if (manifest.rollbackToBuiltIn === true) {
    return { ok: false, reason: '回滚清单不能作为生效规则缓存' }
  }
  if (!isAppVersionCompatible(appVersion, manifest.minAppVersion, manifest.maxAppVersion)) {
    return { ok: false, reason: `规则版本不兼容当前软件版本 ${appVersion}` }
  }

  const artifactCheck = validateManifestArtifact(manifest)
  if (!artifactCheck.ok) return artifactCheck
  const { artifact } = artifactCheck

  const rawBuf = Buffer.from(rulesRaw, 'utf8')
  if (rawBuf.byteLength > HOTFIX_LIMITS.rulesArtifactMaxBytes || rawBuf.byteLength !== artifact.size) {
    return { ok: false, reason: '规则正文字节长度与清单不一致' }
  }
  const actualSha256 = sha256Hex(rawBuf).toLowerCase()
  if (actualSha256 !== artifact.sha256.toLowerCase()) {
    return { ok: false, reason: '规则正文 SHA-256 校验失败' }
  }

  let parsedRules: unknown
  try {
    parsedRules = JSON.parse(rulesRaw)
  } catch {
    return { ok: false, reason: '规则正文不是合法 JSON' }
  }
  const validated = validateHotfixRules(parsedRules)
  if (!validated.ok) return validated

  return { ok: true, manifest, rules: validated.rules, sha256: actualSha256 }
}

function atomicWriteJson0600(filePath: string, data: unknown): void {
  const dirPath = join(filePath, '..')
  mkdirSync(dirPath, { recursive: true })
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmpPath, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 })
  renameSync(tmpPath, filePath)
}

function removeFileQuietly(filePath: string): void {
  try {
    rmSync(filePath, { force: true })
  } catch {
    // 忽略删除失败
  }
}

export function createRulesHotfixManager(options: RulesHotfixManagerOptions): RulesHotfixManager {
  const rulesDir = join(options.dir, 'hotfix', 'rules')
  const activeFile = join(rulesDir, 'active.json')
  const stagedFile = join(rulesDir, 'staged.json')
  /** 换上现在这份之前用的热更规则；之前用的是内置规则就没有 */
  const previousFile = join(rulesDir, 'previous.json')
  const rejectedFile = join(rulesDir, 'rejected.json')
  const publicKeyPem = options.publicKeyPem ?? HOTFIX_PUBLIC_KEY_PEM
  const fetcher = options.fetcher ?? defaultHttpsFetcher
  const now = options.now ?? (() => Date.now())

  let activeSource: 'builtin' | 'hotfix' = 'builtin'
  let activeVersion: string = options.builtinRules.version
  let activeSha256: string | undefined
  let activeRules: PageRules = options.builtinRules
  let stagedVersion: string | undefined
  let pendingRollback = false
  let lastCheckedAt: number | undefined
  let lastError: string | undefined
  let previous: { version: string; rules: PageRules; sha256: string } | undefined
  /** 退回过的版本。同一个版本号改了内容、或者同样的内容换了版本号，都算新的一版 */
  let rejected: string[] = []
  try {
    const saved: unknown = JSON.parse(readFileSync(rejectedFile, 'utf8'))
    if (Array.isArray(saved)) rejected = saved.filter((x): x is string => typeof x === 'string')
  } catch {
    // 没退回过，或者文件坏了：当作没有
  }
  const rejectKey = (version: string, sha256: string): string => `${version}@${sha256}`
  const saveRejected = (next: string[]): void => {
    rejected = next.slice(-REJECTED_MAX)
    try {
      atomicWriteJson0600(rejectedFile, rejected)
    } catch {
      // 磁盘写不进去：这次运行里照样记得
    }
  }

  const getStatus = (): HotfixTrackStatus => {
    const status: HotfixTrackStatus = {
      activeSource,
      activeVersion
    }
    if (stagedVersion !== undefined) status.stagedVersion = stagedVersion
    if (lastCheckedAt !== undefined) status.lastCheckedAt = lastCheckedAt
    if (lastError !== undefined) status.lastError = lastError
    return status
  }

  const resetToBuiltInInMemory = (): void => {
    activeSource = 'builtin'
    activeVersion = options.builtinRules.version
    activeSha256 = undefined
    activeRules = options.builtinRules
    previous = undefined
  }

  /** 热更规则全部清掉，用回内置规则 */
  const dropHotfix = (): void => {
    for (const file of [activeFile, stagedFile, previousFile]) removeFileQuietly(file)
    pendingRollback = false
    stagedVersion = undefined
    resetToBuiltInInMemory()
    options.onRulesApplied?.(options.builtinRules)
  }

  const readAndVerifyDiskFile = (filePath: string) => {
    if (!existsSync(filePath)) return null
    try {
      const text = readFileSync(filePath, 'utf8')
      const parsed = JSON.parse(text) as unknown
      return verifyStoredPayload(parsed, options.appVersion, publicKeyPem)
    } catch {
      return { ok: false as const, reason: '读取或解析本地规则缓存失败' }
    }
  }

  const loadInitialRules = (): PageRules => {
    pendingRollback = false
    stagedVersion = undefined
    try {
      const loaded = readAndVerifyDiskFile(activeFile)
      if (loaded && loaded.ok && !rejected.includes(rejectKey(loaded.manifest.version, loaded.sha256))) {
        activeSource = 'hotfix'
        activeVersion = loaded.manifest.version
        activeSha256 = loaded.sha256
        activeRules = loaded.rules
        const before = readAndVerifyDiskFile(previousFile)
        previous = before?.ok ? { version: before.manifest.version, rules: before.rules, sha256: before.sha256 } : undefined
      } else {
        resetToBuiltInInMemory()
      }

      // 若磁盘上有上次直播中暂存的有效规则，恢复 stagedVersion 供状态展示
      const staged = readAndVerifyDiskFile(stagedFile)
      if (staged && staged.ok) {
        stagedVersion = staged.manifest.version
      }
    } catch {
      resetToBuiltInInMemory()
      stagedVersion = undefined
    }
    return activeRules
  }

  const apply = (): RulesHotfixActionResult => {
    if (options.isLive()) {
      return {
        ok: false,
        message: '正在直播中，禁止热切换百应规则，请下播后再应用',
        status: getStatus()
      }
    }

    if (pendingRollback) {
      lastError = undefined
      dropHotfix()
      return {
        ok: true,
        message: '已回退至内置百应规则',
        status: getStatus()
      }
    }

    if (!existsSync(stagedFile)) {
      stagedVersion = undefined
      return {
        ok: false,
        message: '没有待生效的暂存规则',
        status: getStatus()
      }
    }

    const verified = readAndVerifyDiskFile(stagedFile)
    if (!verified || !verified.ok) {
      const reason = verified ? verified.reason : '暂存规则文件不存在'
      removeFileQuietly(stagedFile)
      stagedVersion = undefined
      lastError = reason
      return {
        ok: false,
        message: `暂存规则校验失败：${reason}`,
        status: getStatus()
      }
    }

    const before = activeSource === 'hotfix' ? { version: activeVersion, rules: activeRules, sha256: activeSha256! } : undefined
    removeFileQuietly(previousFile)
    try {
      if (before) copyFileSync(activeFile, previousFile)
    } catch {
      // 换之前那份存不下来：这次运行里还记得，重开后只能退回内置规则
    }
    try {
      renameSync(stagedFile, activeFile)
    } catch (err) {
      const reason = err instanceof Error ? err.message : '原子切换规则文件失败'
      lastError = reason
      return {
        ok: false,
        message: `应用规则失败：${reason}`,
        status: getStatus()
      }
    }

    activeSource = 'hotfix'
    activeVersion = verified.manifest.version
    activeSha256 = verified.sha256
    activeRules = verified.rules
    previous = before
    stagedVersion = undefined
    pendingRollback = false
    lastError = undefined
    options.onRulesApplied?.(verified.rules)

    return {
      ok: true,
      message: `规则热更新 ${verified.manifest.version} 已生效`,
      status: getStatus()
    }
  }

  const rollback = (): RulesHotfixActionResult => {
    if (options.isLive()) {
      return {
        ok: false,
        message: '正在直播中，禁止立即回滚百应规则，请下播后再操作',
        status: getStatus()
      }
    }

    lastError = undefined
    dropHotfix()

    return {
      ok: true,
      message: '已回滚至内置百应规则',
      status: getStatus()
    }
  }

  const getTrial = (): RulesTrial | undefined =>
    activeSource === 'builtin'
      ? undefined
      : {
          rules: activeRules,
          fallbacks: [...(previous ? [{ to: 'previous' as const, rules: previous.rules }] : []), { to: 'builtin' as const, rules: options.builtinRules }]
        }

  const reject = (to: RulesFallback, lost: string[]): string => {
    const bad = activeVersion
    const back = to === 'previous' ? previous : undefined
    // 先记下来再换：中途退出，下次启动也不会再用这一版
    saveRejected([...rejected, rejectKey(bad, activeSha256!)])
    if (back) {
      try {
        renameSync(previousFile, activeFile)
      } catch {
        // 文件没换成：这次用内存里的，下次启动用内置规则
        removeFileQuietly(activeFile)
      }
      activeVersion = back.version
      activeSha256 = back.sha256
      activeRules = back.rules
      previous = undefined
    } else {
      removeFileQuietly(activeFile)
      removeFileQuietly(previousFile)
      resetToBuiltInInMemory()
    }
    lastError = `规则 ${bad} 读不到${lost.join('、')}，已退回，不再自动装`
    options.onRulesApplied?.(activeRules)
    return `百应规则热更新 ${bad} 读不到${lost.join('、')}，换之前的规则读得到，已自动退回${back ? `规则 ${back.version}` : '内置规则'}。这一版不会再自动装，请联系开发者核对。如果是这台电脑上的百应还没改版，等改版后点“检查热更新”可以再装`
  }

  const check = async (manual = false): Promise<RulesHotfixCheckResult> => {
    lastCheckedAt = now()
    const source = options.getSource()
    if (!source) {
      return {
        ok: false,
        changed: false,
        message: '未配置规则热更新源地址',
        status: getStatus()
      }
    }

    let baseUrl: string
    try {
      baseUrl = normalizeHttpsBaseUrl(source.url)
    } catch (err) {
      const reason = err instanceof Error ? err.message : '热更新源地址无效'
      lastError = reason
      return { ok: false, changed: false, message: reason, status: getStatus() }
    }

    let manifestBuf: Buffer
    try {
      manifestBuf = await fetcher(`${baseUrl}hotfix/rules-manifest.json`, source.headers, HOTFIX_LIMITS.manifestMaxBytes)
    } catch (err) {
      const reason = err instanceof Error ? err.message : '拉取规则热更新清单失败'
      lastError = reason
      return { ok: false, changed: false, message: reason, status: getStatus() }
    }

    if (manifestBuf.byteLength > HOTFIX_LIMITS.manifestMaxBytes) {
      lastError = '规则热更新清单超过体积上限'
      return { ok: false, changed: false, message: lastError, status: getStatus() }
    }

    let envelopeRaw: unknown
    try {
      envelopeRaw = JSON.parse(manifestBuf.toString('utf8'))
    } catch {
      lastError = '规则热更新清单不是合法 JSON'
      return { ok: false, changed: false, message: lastError, status: getStatus() }
    }

    const verifiedEnv = verifySignedEnvelope<RulesHotfixManifest>(envelopeRaw, 'rules', publicKeyPem)
    if (!verifiedEnv.ok) {
      lastError = verifiedEnv.reason
      return { ok: false, changed: false, message: verifiedEnv.reason, status: getStatus() }
    }

    const manifest = verifiedEnv.manifest
    if (!isAppVersionCompatible(options.appVersion, manifest.minAppVersion, manifest.maxAppVersion)) {
      lastError = undefined
      return {
        ok: true,
        changed: false,
        message: `当前软件版本 ${options.appVersion} 不在规则热更新适用区间内，保持现有规则`,
        status: getStatus()
      }
    }

    const channel = sanitizeChannel(options.getChannel())
    if (!matchesChannel(manifest.channels, channel)) {
      lastError = undefined
      return {
        ok: true,
        changed: false,
        message: `当前分组 ${channel} 未命中规则热更新发布渠道，保持现有规则`,
        status: getStatus()
      }
    }

    if (manifest.rollbackToBuiltIn === true) {
      lastError = undefined
      if (activeSource === 'builtin' && !stagedVersion && !pendingRollback) {
        removeFileQuietly(activeFile)
        removeFileQuietly(stagedFile)
        return {
          ok: true,
          changed: false,
          message: '当前已使用内置百应规则，无需回滚',
          status: getStatus()
        }
      }
      if (!options.isLive()) {
        dropHotfix()
        return {
          ok: true,
          changed: true,
          staged: false,
          message: '已按远端指令回退至内置百应规则',
          status: getStatus()
        }
      }
      removeFileQuietly(stagedFile)
      pendingRollback = true
      stagedVersion = 'builtin'
      return {
        ok: true,
        changed: false,
        staged: true,
        message: '直播中已暂存回退内置规则指令，下播后生效',
        status: getStatus()
      }
    }

    const artifactCheck = validateManifestArtifact(manifest)
    if (!artifactCheck.ok) {
      lastError = artifactCheck.reason
      return { ok: false, changed: false, message: artifactCheck.reason, status: getStatus() }
    }
    const { artifact } = artifactCheck
    const expectedSha256 = artifact.sha256.toLowerCase()

    if (activeSource === 'hotfix' && activeVersion === manifest.version && activeSha256 === expectedSha256) {
      pendingRollback = false
      if (stagedVersion !== undefined) {
        removeFileQuietly(stagedFile)
        stagedVersion = undefined
      }
      lastError = undefined
      return {
        ok: true,
        changed: false,
        message: `百应规则 ${manifest.version} 已是最新版本`,
        status: getStatus()
      }
    }

    const key = rejectKey(manifest.version, expectedSha256)
    const again = rejected.includes(key)
    if (again && !manual) {
      lastError = `规则 ${manifest.version} 在这台电脑上读不到页面，已经退回过，不再自动装`
      return { ok: false, changed: false, message: lastError, status: getStatus() }
    }

    let artifactBuf: Buffer
    try {
      artifactBuf = await fetcher(`${baseUrl}hotfix/${artifact.path}`, source.headers, HOTFIX_LIMITS.rulesArtifactMaxBytes)
    } catch (err) {
      const reason = err instanceof Error ? err.message : '拉取规则制品失败'
      lastError = reason
      return { ok: false, changed: false, message: reason, status: getStatus() }
    }

    if (artifactBuf.byteLength > HOTFIX_LIMITS.rulesArtifactMaxBytes || artifactBuf.byteLength !== artifact.size) {
      lastError = '规则制品字节长度与清单不匹配或超限'
      return { ok: false, changed: false, message: lastError, status: getStatus() }
    }

    const actualSha256 = sha256Hex(artifactBuf).toLowerCase()
    if (actualSha256 !== expectedSha256) {
      lastError = '规则制品 SHA-256 校验失败'
      return { ok: false, changed: false, message: lastError, status: getStatus() }
    }

    const rulesRaw = artifactBuf.toString('utf8')
    if (!Buffer.from(rulesRaw, 'utf8').equals(artifactBuf)) {
      lastError = '规则制品包含无效 UTF-8 字节序列'
      return { ok: false, changed: false, message: lastError, status: getStatus() }
    }

    let parsedRules: unknown
    try {
      parsedRules = JSON.parse(rulesRaw)
    } catch {
      lastError = '规则制品不是合法 JSON'
      return { ok: false, changed: false, message: lastError, status: getStatus() }
    }

    const validated = validateHotfixRules(parsedRules)
    if (!validated.ok) {
      lastError = validated.reason
      return { ok: false, changed: false, message: validated.reason, status: getStatus() }
    }

    const stored: StoredRulesHotfix = {
      envelope: envelopeRaw as SignedHotfixEnvelope<RulesHotfixManifest>,
      rulesRaw
    }

    try {
      atomicWriteJson0600(stagedFile, stored)
    } catch (err) {
      const reason = err instanceof Error ? err.message : '写入暂存规则文件失败'
      lastError = reason
      return { ok: false, changed: false, message: reason, status: getStatus() }
    }

    pendingRollback = false
    stagedVersion = manifest.version
    lastError = undefined
    if (again) saveRejected(rejected.filter((x) => x !== key))
    const note = again ? '（这一版之前退回过，再试一次，读不到会再退回）' : ''

    if (options.isLive()) {
      return {
        ok: true,
        changed: false,
        staged: true,
        message: `直播中已暂存规则热更新 ${manifest.version}，下播后自动换上${note}`,
        status: getStatus()
      }
    }

    const applied = apply()
    return {
      ok: applied.ok,
      changed: applied.ok,
      staged: !applied.ok,
      message: `${applied.message}${note}`,
      status: applied.status
    }
  }

  return {
    loadInitialRules,
    check,
    apply,
    rollback,
    getActiveRules: () => activeRules,
    getTrial,
    reject,
    getStatus
  }
}
