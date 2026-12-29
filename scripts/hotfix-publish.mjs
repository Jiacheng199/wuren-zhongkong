#!/usr/bin/env node
/**
 * Mac 开发者本地离线 Ed25519 签名热更新打包与发布脚本（RD-0065）。
 *
 * 特点：
 * - 纯 Node 22 ESM，零第三方依赖（仅 node:crypto / node:zlib / node:fs / node:child_process）。
 * - `canonicalJson` 与 Ed25519 签名算法与 `src/main/hotfix/crypto.ts` 100% 一致。
 * - 默认仅在本地输出已签名产物，不自动上传；显式传入 `--upload-oss` 时调用本地 `ossutil cp`（先传制品再传清单）。
 * - 严禁在任何输出、日志或报错中打印私钥内容。
 */
import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, sign } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

export const HOTFIX_LIMITS = {
  manifestMaxBytes: 128 * 1024,
  rulesArtifactMaxBytes: 512 * 1024,
  uiBundleMaxBytes: 8 * 1024 * 1024,
  uiUncompressedMaxBytes: 24 * 1024 * 1024,
  uiMaxFiles: 120
}

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/
const HOTFIX_VERSION_RE = /^[a-zA-Z0-9._-]{1,48}$/
const CHANNEL_RE = /^[a-zA-Z0-9_-]{1,32}$/
const ALLOWED_UI_EXT_RE = /\.(html|js|css|svg|json|woff2|png|ico)$/i
const ALLOWED_UI_ROOTS = new Set([
  'assets',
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
const FORBIDDEN_SEGMENTS = new Set(['.', '..', '__proto__', 'constructor', 'prototype'])

export const DEFAULT_PRIVATE_KEY_PATH = join(
  homedir(),
  'Library',
  'Application Support',
  '无人中控台管理',
  'hotfix-keys',
  'ed25519-private.pem'
)

/** 与 src/main/hotfix/crypto.ts 100% 一致的规范化 JSON 序列化 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']'
  const keys = Object.keys(value).sort()
  const parts = []
  for (const key of keys) {
    const v = value[key]
    if (v === undefined) continue
    parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`)
  }
  return '{' + parts.join(',') + '}'
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

export function publicKeyFingerprint(publicKeyPem) {
  return createHash('sha256').update(publicKeyPem.trim()).digest('hex').slice(0, 16)
}

export function deriveKeyFingerprint(privateKeyPem) {
  const pubPem = createPublicKey(privateKeyPem).export({ type: 'spki', format: 'pem' }).toString()
  return publicKeyFingerprint(pubPem)
}

export function signManifest(manifest, privateKeyPem, keyFingerprint = deriveKeyFingerprint(privateKeyPem)) {
  const payload = Buffer.from(canonicalJson(manifest), 'utf8')
  const signature = sign(null, payload, privateKeyPem).toString('base64')
  return { manifest, keyFingerprint, signature }
}

export function isSafeUiRelativePath(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 200) return false
  if (raw.startsWith('/') || raw.includes('\\') || raw.includes('..') || raw.includes('\0')) return false
  if (!/^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/.test(raw)) return false
  const parts = raw.split('/')
  for (const seg of parts) {
    if (FORBIDDEN_SEGMENTS.has(seg)) return false
  }
  const topDir = parts[0]
  if (!ALLOWED_UI_ROOTS.has(topDir)) return false
  if (!ALLOWED_UI_EXT_RE.test(raw)) return false
  return true
}

function compareSemver(a, b) {
  const ma = VERSION_RE.exec(a)
  const mb = VERSION_RE.exec(b)
  if (!ma || !mb) return NaN
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i])
    if (diff !== 0) return diff
  }
  return 0
}

function normalizeChannels(channels) {
  const list = Array.isArray(channels)
    ? channels
    : typeof channels === 'string'
      ? channels.split(',')
      : ['canary']
  const out = []
  const seen = new Set()
  for (const raw of list) {
    const trimmed = String(raw).trim()
    if (!trimmed) continue
    if (!CHANNEL_RE.test(trimmed)) {
      throw new Error(`非法灰度分组名: ${trimmed}`)
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  if (out.length === 0) throw new Error('channels 不能为空')
  return out
}

function validateCommonOptions({ version, minAppVersion, maxAppVersion, channels }) {
  if (typeof version !== 'string' || !HOTFIX_VERSION_RE.test(version)) {
    throw new Error(`热更新版本号格式无效: ${String(version)}`)
  }
  if (typeof minAppVersion !== 'string' || !VERSION_RE.test(minAppVersion)) {
    throw new Error(`minAppVersion 格式无效（需为 x.y.z）: ${String(minAppVersion)}`)
  }
  if (maxAppVersion !== undefined) {
    if (typeof maxAppVersion !== 'string' || !VERSION_RE.test(maxAppVersion)) {
      throw new Error(`maxAppVersion 格式无效（需为 x.y.z）: ${String(maxAppVersion)}`)
    }
    if (compareSemver(maxAppVersion, minAppVersion) < 0) {
      throw new Error(`maxAppVersion (${maxAppVersion}) 不能小于 minAppVersion (${minAppVersion})`)
    }
  }
  return normalizeChannels(channels)
}

function resolvePrivateKeyPem(options) {
  if (typeof options.privateKeyPem === 'string' && options.privateKeyPem.trim()) {
    return options.privateKeyPem
  }
  const keyPath = expandHomePath(options.privateKeyPath ?? DEFAULT_PRIVATE_KEY_PATH)
  if (!existsSync(keyPath)) {
    throw new Error(`找不到 Ed25519 私钥文件: ${keyPath}`)
  }
  const pem = readFileSync(keyPath, 'utf8')
  if (!pem.includes('PRIVATE KEY')) {
    throw new Error(`私钥文件格式异常: ${keyPath}`)
  }
  return pem
}

function expandHomePath(rawPath) {
  if (typeof rawPath !== 'string') return rawPath
  if (rawPath === '~') return homedir()
  if (rawPath.startsWith('~/')) return join(homedir(), rawPath.slice(2))
  return rawPath
}

function validateRulesPayload(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('规则文件根节点必须是 JSON 对象')
  }
  if (typeof parsed.version !== 'string' || !parsed.version.trim()) {
    throw new Error('规则 JSON 缺少字符串字段 version')
  }
  if (!parsed.urlPatterns || typeof parsed.urlPatterns !== 'object' || Array.isArray(parsed.urlPatterns)) {
    throw new Error('规则 JSON 缺少对象字段 urlPatterns')
  }
  if (!parsed.rules || typeof parsed.rules !== 'object' || Array.isArray(parsed.rules)) {
    throw new Error('规则 JSON 缺少对象字段 rules')
  }
}

/**
 * 构建并签名 BAIYING_RULES 热更新产物（含紧急回滚清单）。
 */
export function buildRulesHotfix(options) {
  const channels = validateCommonOptions(options)
  const privateKeyPem = resolvePrivateKeyPem(options)
  const outDir = resolve(options.outDir ?? mkdtempSync(join(tmpdir(), 'wzk-hotfix-rules-')))
  mkdirSync(outDir, { recursive: true })

  const publishedAt = options.publishedAt ?? new Date().toISOString()
  const manifest = {
    schema: 1,
    kind: 'rules',
    version: options.version,
    publishedAt,
    minAppVersion: options.minAppVersion,
    channels
  }
  if (options.maxAppVersion !== undefined) manifest.maxAppVersion = options.maxAppVersion
  if (options.note) manifest.note = options.note

  let artifactPath = null
  if (options.rollback) {
    manifest.rollbackToBuiltIn = true
  } else {
    let rulesObj
    if (options.rulesData !== undefined) {
      rulesObj = options.rulesData
    } else {
      if (!options.rulesFile) {
        throw new Error('rules 模式必须指定 --rules-file 或 rulesData')
      }
      const rulesFilePath = resolve(expandHomePath(options.rulesFile))
      if (!existsSync(rulesFilePath)) {
        throw new Error(`找不到规则输入文件: ${rulesFilePath}`)
      }
      try {
        rulesObj = JSON.parse(readFileSync(rulesFilePath, 'utf8'))
      } catch {
        throw new Error(`规则输入文件不是合法 JSON: ${rulesFilePath}`)
      }
    }
    validateRulesPayload(rulesObj)
    const artifactBuf = Buffer.from(JSON.stringify(rulesObj, null, 2) + '\n', 'utf8')
    if (artifactBuf.byteLength > HOTFIX_LIMITS.rulesArtifactMaxBytes) {
      throw new Error(`规则文件超过体积上限（${artifactBuf.byteLength} > ${HOTFIX_LIMITS.rulesArtifactMaxBytes}）`)
    }
    const artifactName = `rules-${options.version}.json`
    artifactPath = join(outDir, artifactName)
    writeFileSync(artifactPath, artifactBuf)
    manifest.artifact = {
      path: artifactName,
      sha256: sha256Hex(artifactBuf),
      size: artifactBuf.byteLength
    }
  }

  const envelope = signManifest(manifest, privateKeyPem)
  const manifestBuf = Buffer.from(JSON.stringify(envelope, null, 2) + '\n', 'utf8')
  if (manifestBuf.byteLength > HOTFIX_LIMITS.manifestMaxBytes) {
    throw new Error(`规则签名清单超过体积上限（${manifestBuf.byteLength} > ${HOTFIX_LIMITS.manifestMaxBytes}）`)
  }
  const manifestPath = join(outDir, 'rules-manifest.json')
  writeFileSync(manifestPath, manifestBuf)

  return { manifest, envelope, manifestPath, artifactPath, outDir }
}

function collectRendererFiles(rendererDir) {
  const root = resolve(rendererDir)
  if (!existsSync(root)) {
    throw new Error(`找不到前端构建目录: ${root}`)
  }
  const rootStat = lstatSync(root)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`前端构建目录非法（禁止符号链接）: ${root}`)
  }

  const collected = []
  const walk = (currentDir, prefix) => {
    const entries = readdirSync(currentDir).sort()
    for (const entry of entries) {
      if (entry === '.DS_Store') continue
      const fullPath = join(currentDir, entry)
      const stat = lstatSync(fullPath)
      const rel = prefix ? `${prefix}/${entry}` : entry
      if (stat.isSymbolicLink()) {
        throw new Error(`前端构建目录包含禁止的符号链接: ${rel}`)
      }
      if (stat.isDirectory()) {
        walk(fullPath, rel)
      } else if (stat.isFile()) {
        if (!isSafeUiRelativePath(rel)) {
          throw new Error(`前端构建目录包含禁止打包的文件路径或扩展名: ${rel}`)
        }
        collected.push({ rel, fullPath })
      } else {
        throw new Error(`前端构建目录包含非普通文件: ${rel}`)
      }
    }
  }
  walk(root, '')
  collected.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  return collected
}

/**
 * 构建并签名纯静态前端 UI 热更新包（确定性 gzipped JSON）与清单（含紧急回滚清单）。
 */
export function buildUiHotfix(options) {
  const channels = validateCommonOptions(options)
  const privateKeyPem = resolvePrivateKeyPem(options)
  const outDir = resolve(options.outDir ?? mkdtempSync(join(tmpdir(), 'wzk-hotfix-ui-')))
  mkdirSync(outDir, { recursive: true })

  const publishedAt = options.publishedAt ?? new Date().toISOString()
  const manifest = {
    schema: 1,
    kind: 'ui',
    version: options.version,
    publishedAt,
    minAppVersion: options.minAppVersion,
    channels
  }
  if (options.maxAppVersion !== undefined) manifest.maxAppVersion = options.maxAppVersion
  if (options.note) manifest.note = options.note

  let artifactPath = null
  if (options.rollback) {
    manifest.rollbackToBuiltIn = true
  } else {
    const rendererDir = expandHomePath(options.rendererDir ?? 'out/renderer')
    const entries = collectRendererFiles(rendererDir)
    if (entries.length === 0) {
      throw new Error(`前端构建目录为空: ${rendererDir}`)
    }
    if (entries.length > HOTFIX_LIMITS.uiMaxFiles) {
      throw new Error(`前端文件数超过上限（${entries.length} > ${HOTFIX_LIMITS.uiMaxFiles}）`)
    }

    const manifestFiles = {}
    const bundleFiles = {}
    let hasPageEntry = false

    for (const { rel, fullPath } of entries) {
      const content = readFileSync(fullPath)
      manifestFiles[rel] = sha256Hex(content)
      bundleFiles[rel] = content.toString('base64')
      const parts = rel.split('/')
      if (parts.length === 2 && parts[1] === 'index.html' && UI_ENTRY_PAGES.has(parts[0])) {
        hasPageEntry = true
      }
    }

    if (!hasPageEntry) {
      throw new Error('前端构建目录缺少合法页面入口（如 console/index.html）')
    }

    const bundleJsonBuf = Buffer.from(JSON.stringify({ format: 1, files: bundleFiles }), 'utf8')
    if (bundleJsonBuf.byteLength > HOTFIX_LIMITS.uiUncompressedMaxBytes) {
      throw new Error(`前端包未压缩体积超过上限（${bundleJsonBuf.byteLength} > ${HOTFIX_LIMITS.uiUncompressedMaxBytes}）`)
    }

    const bundleGz = gzipSync(bundleJsonBuf, { level: 9 })
    // 清零 gzip header 的 mtime（字节 4-7）与 OS 标记（字节 9），保证跨平台完全确定性
    if (bundleGz.byteLength >= 10) {
      bundleGz[4] = 0
      bundleGz[5] = 0
      bundleGz[6] = 0
      bundleGz[7] = 0
      bundleGz[9] = 0xff
    }
    if (bundleGz.byteLength > HOTFIX_LIMITS.uiBundleMaxBytes) {
      throw new Error(`前端压缩包超过体积上限（${bundleGz.byteLength} > ${HOTFIX_LIMITS.uiBundleMaxBytes}）`)
    }

    const artifactName = `ui-${options.version}.bundle.json.gz`
    artifactPath = join(outDir, artifactName)
    writeFileSync(artifactPath, bundleGz)

    manifest.artifact = {
      path: artifactName,
      sha256: sha256Hex(bundleGz),
      size: bundleGz.byteLength,
      uncompressedMaxBytes: bundleJsonBuf.byteLength
    }
    manifest.files = manifestFiles
  }

  const envelope = signManifest(manifest, privateKeyPem)
  const manifestBuf = Buffer.from(JSON.stringify(envelope, null, 2) + '\n', 'utf8')
  if (manifestBuf.byteLength > HOTFIX_LIMITS.manifestMaxBytes) {
    throw new Error(`前端签名清单超过体积上限（${manifestBuf.byteLength} > ${HOTFIX_LIMITS.manifestMaxBytes}）`)
  }
  const manifestPath = join(outDir, 'ui-manifest.json')
  writeFileSync(manifestPath, manifestBuf)

  return { manifest, envelope, manifestPath, artifactPath, outDir }
}

export function parseCliArgs(argv) {
  const args = {
    kind: undefined,
    version: undefined,
    minAppVersion: undefined,
    maxAppVersion: undefined,
    channels: ['canary'],
    rollback: false,
    privateKeyPath: DEFAULT_PRIVATE_KEY_PATH,
    rulesFile: undefined,
    rendererDir: 'out/renderer',
    outDir: undefined,
    note: undefined,
    uploadOss: undefined,
    help: false
  }

  const nextValue = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`参数 ${flag} 缺少取值`)
    return argv[i + 1]
  }

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    switch (token) {
      case '-h':
      case '--help':
        args.help = true
        break
      case '--kind':
        args.kind = nextValue(i++, token)
        break
      case '--version':
        args.version = nextValue(i++, token)
        break
      case '--min-app':
        args.minAppVersion = nextValue(i++, token)
        break
      case '--max-app':
        args.maxAppVersion = nextValue(i++, token)
        break
      case '--channels':
        args.channels = normalizeChannels(nextValue(i++, token))
        break
      case '--rollback':
        args.rollback = true
        break
      case '--key':
        args.privateKeyPath = expandHomePath(nextValue(i++, token))
        break
      case '--rules-file':
        args.rulesFile = nextValue(i++, token)
        break
      case '--renderer-dir':
        args.rendererDir = nextValue(i++, token)
        break
      case '--out-dir':
        args.outDir = nextValue(i++, token)
        break
      case '--note':
        args.note = nextValue(i++, token)
        break
      case '--upload-oss':
        args.uploadOss = nextValue(i++, token)
        break
      default:
        throw new Error(`未知参数: ${token}`)
    }
  }
  return args
}

export function uploadToOss(ossBaseUri, artifactPath, manifestPath) {
  if (typeof ossBaseUri !== 'string' || !/^oss:\/\/[a-zA-Z0-9._/-]+$/.test(ossBaseUri)) {
    throw new Error(`非法 OSS 目标地址（需以 oss:// 开头）: ${String(ossBaseUri)}`)
  }
  const base = ossBaseUri.endsWith('/') ? ossBaseUri : `${ossBaseUri}/`
  const uploads = []
  // 必须先上传制品包，最后上传 manifest，避免客户端在制品尚未就绪时拉到新清单
  if (artifactPath) {
    const name = artifactPath.split(/[/\\]/).pop()
    uploads.push({ local: artifactPath, remote: `${base}${name}` })
  }
  const manifestName = manifestPath.split(/[/\\]/).pop()
  uploads.push({ local: manifestPath, remote: `${base}${manifestName}` })

  for (const item of uploads) {
    execFileSync('ossutil', ['cp', '-f', item.local, item.remote], { stdio: 'inherit' })
  }
  return uploads
}

function printHelp() {
  console.log(`用法: node scripts/hotfix-publish.mjs --kind <rules|ui> --version <ver> --min-app <semver> [选项]

选项:
  --kind <rules|ui>              热更新类型（必填）
  --version <ver>                热更新版本号（如 20261222.1，必填）
  --min-app <semver>             最低兼容客户端版本（如 0.1.132，必填）
  --max-app <semver>             最高兼容客户端版本（ui 可选；rules 必填，写现在最新的软件版本，以后的新版用自带的规则）
  --channels <csv>               灰度分组列表，默认 canary（支持 all 或 canary,shop-2）
  --rollback                     生成 rollbackToBuiltIn=true 紧急回滚清单
  --key <path>                   Ed25519 私钥路径（默认 ~/Library/Application Support/无人中控台管理/hotfix-keys/ed25519-private.pem）
  --rules-file <path>            rules 模式输入规则 JSON 路径
  --renderer-dir <path>          ui 模式前端构建目录（默认 out/renderer）
  --out-dir <path>               本地产物输出目录（默认自动创建临时目录）
  --note <text>                  发布说明（可选）
  --upload-oss <oss://...>       显式指定时调用本地 ossutil cp 上传（先制品后清单）
`)
}

function main() {
  const args = parseCliArgs(process.argv.slice(2))
  if (args.help) {
    printHelp()
    return
  }
  if (args.kind !== 'rules' && args.kind !== 'ui') {
    throw new Error('必须指定 --kind rules 或 --kind ui')
  }
  if (args.kind === 'rules' && !args.rollback && !args.maxAppVersion) {
    throw new Error('发规则必须用 --max-app 写明现在最新的软件版本，否则它会一直盖过以后新版自带的规则')
  }

  const result = args.kind === 'rules' ? buildRulesHotfix(args) : buildUiHotfix(args)
  console.log(`[hotfix-publish] 生成成功 (${args.kind} ${result.manifest.version})`)
  console.log(`  keyFingerprint: ${result.envelope.keyFingerprint}`)
  console.log(`  channels:       ${result.manifest.channels.join(',')}`)
  console.log(`  manifest:       ${result.manifestPath}`)
  if (result.artifactPath) {
    console.log(`  artifact:       ${result.artifactPath}`)
  }
  if (args.uploadOss) {
    const uploaded = uploadToOss(args.uploadOss, result.artifactPath, result.manifestPath)
    for (const item of uploaded) {
      console.log(`  uploaded:       ${item.remote}`)
    }
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isDirectExecution()) {
  try {
    main()
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.error(`[hotfix-publish] 失败: ${msg}`)
    process.exit(1)
  }
}
