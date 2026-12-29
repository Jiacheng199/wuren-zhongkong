#!/usr/bin/env node
/**
 * 办公室 Mac mini 局域网 Ed25519 签名发布脚本（RD-0071）。
 *
 * 用法：
 * 1) 发布 Windows 完整安装包（由 win-ci 打包并拉回 dist/ 目录后执行）：
 *    node scripts/lan-publish.mjs installer --dist <dist目录> [--updates-dir <目录>] [--key <私钥路径>]
 * 2) 发布纯前端 UI 热更新（直接在 Mac mini 构建 + 签名 + 落盘，2 秒上线）：
 *    node scripts/lan-publish.mjs ui --version <ui版本号> [--min-app 0.1.138] [--channel stable] [--renderer-dir out/renderer]
 * 3) 发布百应规则热更新：
 *    node scripts/lan-publish.mjs rules --version <规则版本号> --rules-file <规则 JSON> [--min-app 0.1.138] [--max-app 0.1.146] [--channel stable]
 *    --max-app 不写就用仓库里最新安装包的版本：规则只管到这一版，以后的新版用自带的规则。
 */
import { createHash, sign, verify } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildRulesHotfix, buildUiHotfix } from './hotfix-publish.mjs'

const DEFAULT_UPDATES_DIR = join(homedir(), 'Library', 'Application Support', '无人中控台管理', 'updates')
const DEFAULT_PRIVATE_KEY_PATH = join(homedir(), 'Library', 'Application Support', '无人中控台管理', 'hotfix-keys', 'ed25519-private.pem')
const DEFAULT_PUBLIC_KEY_PATH = join(homedir(), 'Library', 'Application Support', '无人中控台管理', 'hotfix-keys', 'ed25519-public.pem')

function expandHome(p) {
  if (typeof p !== 'string') return p
  return p.startsWith('~/') ? join(homedir(), p.slice(2)) : p
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function sha512Base64(buf) {
  return createHash('sha512').update(buf).digest('base64')
}

function atomicCopy(src, dst) {
  mkdirSync(resolve(dst, '..'), { recursive: true })
  const tmp = `${dst}.${process.pid}.${Date.now()}.tmp`
  copyFileSync(src, tmp)
  renameSync(tmp, dst)
}

function atomicWriteText(dst, text) {
  mkdirSync(resolve(dst, '..'), { recursive: true })
  const tmp = `${dst}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, dst)
}

function parseLatestYml(ymlText) {
  const field = (key) => {
    const rows = ymlText.split(/\r?\n/).filter((line) => line.startsWith(`${key}:`))
    return rows.length === 1 ? rows[0].slice(key.length + 1).trim() : ''
  }
  return { version: field('version'), file: field('path'), sha512: field('sha512') }
}

function readPublicKeyFingerprint(publicKeyPath) {
  const pubPem = readFileSync(publicKeyPath, 'utf8').trim()
  return {
    pem: pubPem,
    fingerprint: createHash('sha256').update(pubPem).digest('hex').slice(0, 16)
  }
}

export function publishLanInstaller(options) {
  const distDir = resolve(expandHome(options.distDir))
  const updatesDir = resolve(expandHome(options.updatesDir || DEFAULT_UPDATES_DIR))
  const privateKeyPath = resolve(expandHome(options.privateKeyPath || DEFAULT_PRIVATE_KEY_PATH))
  const publicKeyPath = resolve(expandHome(options.publicKeyPath || DEFAULT_PUBLIC_KEY_PATH))

  const ymlSrc = join(distDir, 'latest.yml')
  if (!existsSync(ymlSrc)) throw new Error(`找不到 latest.yml：${ymlSrc}`)
  if (!existsSync(privateKeyPath)) throw new Error(`找不到 Ed25519 私钥：${privateKeyPath}`)
  if (!existsSync(publicKeyPath)) throw new Error(`找不到 Ed25519 公钥：${publicKeyPath}`)

  const ymlText = readFileSync(ymlSrc, 'utf8')
  const parsed = parseLatestYml(ymlText)
  if (!parsed.version || !parsed.file || !parsed.sha512) {
    throw new Error('latest.yml 缺少 version / path / sha512 字段')
  }
  if (basename(parsed.file) !== parsed.file || !parsed.file.endsWith('.exe')) {
    throw new Error(`latest.yml 指向的安装包文件名不合法：${parsed.file}`)
  }

  const exeSrc = join(distDir, parsed.file)
  if (!existsSync(exeSrc)) throw new Error(`找不到安装包：${exeSrc}`)
  const exeBuf = readFileSync(exeSrc)
  if (exeBuf.length < 2 || exeBuf[0] !== 0x4d || exeBuf[1] !== 0x5a) {
    throw new Error(`安装包不是有效的 Windows PE (MZ) 文件：${exeSrc}`)
  }
  const actualSha512 = sha512Base64(exeBuf)
  if (actualSha512 !== parsed.sha512) {
    throw new Error(`安装包 SHA-512 与 latest.yml 不一致：期望 ${parsed.sha512}，实际 ${actualSha512}`)
  }

  const privateKeyPem = readFileSync(privateKeyPath, 'utf8')
  const pub = readPublicKeyFingerprint(publicKeyPath)
  const payload = Buffer.from(ymlText, 'utf8')
  const sigBuf = sign(null, payload, privateKeyPem)
  if (!verify(null, payload, pub.pem, sigBuf)) {
    throw new Error('生成的 Ed25519 签名自检失败，请核对公私钥是否成对')
  }
  const sigEnvelope = {
    schema: 1,
    keyFingerprint: pub.fingerprint,
    sha256: sha256Hex(payload),
    signature: sigBuf.toString('base64')
  }

  mkdirSync(updatesDir, { recursive: true })
  // 先写大体积二进制与 blockmap，最后原子切换 latest.yml.sig 与 latest.yml，避免客户端读到半截更新
  atomicCopy(exeSrc, join(updatesDir, parsed.file))
  const blockmapName = `${parsed.file}.blockmap`
  const blockmapSrc = join(distDir, blockmapName)
  if (existsSync(blockmapSrc)) {
    atomicCopy(blockmapSrc, join(updatesDir, blockmapName))
  }
  atomicWriteText(join(updatesDir, 'latest.yml.sig'), JSON.stringify(sigEnvelope, null, 2) + '\n')
  atomicWriteText(join(updatesDir, 'latest.yml'), ymlText)

  return {
    version: parsed.version,
    file: parsed.file,
    size: exeBuf.byteLength,
    sha512: actualSha512,
    keyFingerprint: pub.fingerprint,
    updatesDir,
    hasBlockmap: existsSync(blockmapSrc)
  }
}

/** 规则管到哪一版为止：没指定就是现在发布着的最新安装包。不写上限的话，它会一直盖过以后新版自带的规则 */
function rulesMaxAppVersion(options, updatesDir) {
  if (options.maxAppVersion) return options.maxAppVersion
  const yml = join(updatesDir, 'latest.yml')
  const version = existsSync(yml) ? parseLatestYml(readFileSync(yml, 'utf8')).version : ''
  if (!version) throw new Error(`不知道规则该管到哪一版：${updatesDir} 里没有 latest.yml，请用 --max-app 写明现在最新的软件版本`)
  return version
}

export function publishLanHotfix(kind, options) {
  const updatesDir = resolve(expandHome(options.updatesDir || DEFAULT_UPDATES_DIR))
  const stageDir = mkdtempSync(join(tmpdir(), `wzk-lan-hf-${kind}-`))
  try {
    const built =
      kind === 'ui'
        ? buildUiHotfix({
            version: options.version,
            minAppVersion: options.minAppVersion || '0.1.135',
            maxAppVersion: options.maxAppVersion,
            channels: options.channels || ['stable'],
            rendererDir: resolve(options.rendererDir || 'out/renderer'),
            outDir: stageDir,
            privateKeyPath: options.privateKeyPath,
            note: options.notes
          })
        : buildRulesHotfix({
            version: options.version,
            minAppVersion: options.minAppVersion || '0.1.135',
            maxAppVersion: rulesMaxAppVersion(options, updatesDir),
            channels: options.channels || ['stable'],
            rulesFile: options.rulesFile,
            outDir: stageDir,
            privateKeyPath: options.privateKeyPath,
            note: options.notes
          })

    // 先拷贝压缩包/产物，最后原子切换 manifest.json。客户端从 <源地址>/hotfix/ 下取这两个文件
    const artifactRel = `hotfix/${built.manifest.artifact.path}`
    atomicCopy(built.artifactPath, join(updatesDir, artifactRel))
    const manifestRel = `hotfix/${basename(built.manifestPath)}`
    atomicCopy(built.manifestPath, join(updatesDir, manifestRel))

    return {
      kind,
      version: built.manifest.version,
      maxAppVersion: built.manifest.maxAppVersion,
      artifactPath: artifactRel,
      manifestPath: manifestRel,
      keyFingerprint: built.envelope.keyFingerprint,
      updatesDir
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

function parseCli(argv) {
  const [sub, ...rest] = argv
  const opts = { sub }
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]
    const next = () => {
      if (i + 1 >= rest.length) throw new Error(`参数 ${tok} 缺少值`)
      return rest[++i]
    }
    if (tok === '--dist') opts.distDir = next()
    else if (tok === '--updates-dir') opts.updatesDir = next()
    else if (tok === '--key') opts.privateKeyPath = next()
    else if (tok === '--pub-key') opts.publicKeyPath = next()
    else if (tok === '--version') opts.version = next()
    else if (tok === '--min-app') opts.minAppVersion = next()
    else if (tok === '--max-app') opts.maxAppVersion = next()
    else if (tok === '--channel') opts.channels = next().split(',').map((s) => s.trim()).filter(Boolean)
    else if (tok === '--renderer-dir') opts.rendererDir = next()
    else if (tok === '--rules-file') opts.rulesFile = next()
    else if (tok === '--notes') opts.notes = next()
    else if (tok === '-h' || tok === '--help') opts.help = true
    else throw new Error(`未知参数：${tok}`)
  }
  return opts
}

function isEntrypoint() {
  return process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
}

if (isEntrypoint()) {
  try {
    const opts = parseCli(process.argv.slice(2))
    if (opts.help || !opts.sub) {
      console.log('用法：node scripts/lan-publish.mjs <installer|ui|rules> [参数]')
      process.exit(0)
    }
    if (opts.sub === 'installer') {
      if (!opts.distDir) throw new Error('installer 模式需要 --dist <目录>')
      const res = publishLanInstaller(opts)
      console.log(`[lan-publish] 安装包已签名发布到局域网仓库：${res.version} (${res.size} 字节, fingerprint=${res.keyFingerprint}) -> ${res.updatesDir}`)
    } else if (opts.sub === 'ui' || opts.sub === 'rules') {
      if (!opts.version) throw new Error(`${opts.sub} 模式需要 --version <版本号>`)
      const res = publishLanHotfix(opts.sub, opts)
      console.log(`[lan-publish] ${opts.sub} 热更新已签名发布到局域网仓库：${res.version}${res.maxAppVersion ? `，管到软件 ${res.maxAppVersion} 为止` : ''} (fingerprint=${res.keyFingerprint}) -> ${res.updatesDir}`)
    } else {
      throw new Error(`未知子命令：${opts.sub}`)
    }
  } catch (err) {
    console.error('[lan-publish] 失败:', err instanceof Error ? err.message : err)
    process.exit(1)
  }
}
