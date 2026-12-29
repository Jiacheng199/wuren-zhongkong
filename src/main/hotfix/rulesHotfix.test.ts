import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PageRules } from '@shared/adapter'
import { HOTFIX_LIMITS, type RulesHotfixManifest } from '@shared/hotfix'
import { BAIYING_RULES } from '../../preload/page/defaultRules'
import { publicKeyFingerprint, sha256Hex, signManifest } from './crypto'
import { createRulesHotfixManager, defaultHttpsFetcher, validateHotfixRules, type HotfixFetcher } from './rulesHotfix'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wzk-rules-hotfix-'))
  tempDirs.push(dir)
  return dir
}

function makeTestKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const fingerprint = publicKeyFingerprint(publicKeyPem)
  return { publicKeyPem, privateKeyPem, fingerprint }
}

function makeUpdatedRules(version = 'baiying-5-hotfix'): PageRules {
  return {
    version,
    urlPatterns: {
      liveConsole: [...BAIYING_RULES.urlPatterns.liveConsole],
      shopAdmin: [...BAIYING_RULES.urlPatterns.shopAdmin],
      login: [...BAIYING_RULES.urlPatterns.login]
    },
    rules: structuredClone(BAIYING_RULES.rules)
  }
}

function buildSignedBundle(options: {
  keys: ReturnType<typeof makeTestKeyPair>
  rules: PageRules
  manifestVersion?: string
  artifactPath?: string
  minAppVersion?: string
  maxAppVersion?: string
  channels?: string[]
  rollbackToBuiltIn?: boolean
  tamperArtifactBytes?: Buffer
  manifestOverrides?: Partial<RulesHotfixManifest>
}) {
  const rulesBuf = Buffer.from(JSON.stringify(options.rules, null, 2), 'utf8')
  const artifactPath = options.artifactPath ?? `rules/${options.manifestVersion ?? options.rules.version}.json`
  const manifest: RulesHotfixManifest = {
    schema: 1,
    kind: 'rules',
    version: options.manifestVersion ?? options.rules.version,
    publishedAt: '2026-12-21T16:30:00Z',
    minAppVersion: options.minAppVersion ?? '0.1.0',
    ...(options.maxAppVersion !== undefined ? { maxAppVersion: options.maxAppVersion } : {}),
    channels: options.channels ?? ['all'],
    ...(options.rollbackToBuiltIn
      ? { rollbackToBuiltIn: true }
      : {
          artifact: {
            path: artifactPath,
            sha256: sha256Hex(rulesBuf),
            size: rulesBuf.byteLength
          }
        }),
    ...options.manifestOverrides
  }
  const envelope = signManifest(manifest, options.keys.privateKeyPem, options.keys.fingerprint)
  const manifestBuf = Buffer.from(JSON.stringify(envelope), 'utf8')
  const servedArtifactBuf = options.tamperArtifactBytes ?? rulesBuf
  return { manifest, envelope, manifestBuf, rulesBuf, servedArtifactBuf, artifactPath }
}

function createMockFetcher(routes: Record<string, Buffer | (() => Buffer | Promise<Buffer>)>): {
  fetcher: HotfixFetcher
  calls: Array<{ url: string; headers?: Record<string, string>; maxBytes?: number }>
} {
  const calls: Array<{ url: string; headers?: Record<string, string>; maxBytes?: number }> = []
  const fetcher: HotfixFetcher = async (url, headers, maxBytes) => {
    calls.push({ url, headers, maxBytes })
    const hit = routes[url]
    if (!hit) throw new Error(`404 Not Found: ${url}`)
    return typeof hit === 'function' ? await hit() : hit
  }
  return { fetcher, calls }
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('validateHotfixRules', () => {
  it('accepts built-in BAIYING_RULES', () => {
    const res = validateHotfixRules(BAIYING_RULES)
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.rules.version).toBe(BAIYING_RULES.version)
  })

  it('rejects invalid version or non-object root', () => {
    expect(validateHotfixRules(null).ok).toBe(false)
    expect(validateHotfixRules({ ...BAIYING_RULES, version: '' }).ok).toBe(false)
    expect(validateHotfixRules({ ...BAIYING_RULES, version: '   ' }).ok).toBe(false)
    expect(validateHotfixRules({ ...BAIYING_RULES, version: 'v'.repeat(65) }).ok).toBe(false)
  })

  it('rejects malicious or non-Baiying liveConsole domains and empty urlPatterns', () => {
    const evilDomain = makeUpdatedRules()
    evilDomain.urlPatterns.liveConsole = ['https://evil.example.com/dashboard/live/control']
    expect(validateHotfixRules(evilDomain).ok).toBe(false)

    const lookalikeDomain = makeUpdatedRules()
    lookalikeDomain.urlPatterns.liveConsole = ['https://buyin.jinritemai.com.evil.com/dashboard']
    expect(validateHotfixRules(lookalikeDomain).ok).toBe(false)

    const plainHttp = makeUpdatedRules()
    plainHttp.urlPatterns.liveConsole = ['http://buyin.jinritemai.com/dashboard/live/control']
    expect(validateHotfixRules(plainHttp).ok).toBe(false)

    const mixedEvil = makeUpdatedRules()
    mixedEvil.urlPatterns.liveConsole = [
      'https://buyin.jinritemai.com/dashboard/live/control',
      'https://phishing.test/live'
    ]
    expect(validateHotfixRules(mixedEvil).ok).toBe(false)

    const emptyShopAdmin = makeUpdatedRules()
    emptyShopAdmin.urlPatterns.shopAdmin = []
    expect(validateHotfixRules(emptyShopAdmin).ok).toBe(false)

    const emptyLogin = makeUpdatedRules()
    emptyLogin.urlPatterns.login = []
    expect(validateHotfixRules(emptyLogin).ok).toBe(false)
  })

  it('rejects missing core keys (live / cart / login) and invalid parseRuleSet rules', () => {
    for (const coreKey of ['live', 'cart', 'login'] as const) {
      const missing = makeUpdatedRules()
      delete missing.rules[coreKey]
      const res = validateHotfixRules(missing)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.reason).toContain(coreKey)
    }

    const badRegex = makeUpdatedRules()
    badRegex.rules['badValue'] = { kind: 'value', label: { equals: ['在线人数'] }, regex: '[unclosed' }
    expect(validateHotfixRules(badRegex).ok).toBe(false)

    const unknownKind = makeUpdatedRules()
    unknownKind.rules['unknown'] = { kind: 'script', code: 'alert(1)' }
    expect(validateHotfixRules(unknownKind).ok).toBe(false)
  })
})

describe('createRulesHotfixManager', () => {
  const BASE_URL = 'https://oss.example.com/wzk/'

  it('downloads, verifies, persists active.json (0o600), and applies rules when not live', async () => {
    const dir = makeTempDir()
    const keys = makeTestKeyPair()
    const newRules = makeUpdatedRules('baiying-5')
    const bundle = buildSignedBundle({ keys, rules: newRules, manifestVersion: 'rules-20261221-5' })
    const { fetcher, calls } = createMockFetcher({
      [`${BASE_URL}hotfix/rules-manifest.json`]: bundle.manifestBuf,
      [`${BASE_URL}hotfix/${bundle.artifactPath}`]: bundle.servedArtifactBuf
    })
    const onRulesApplied = vi.fn()

    const manager = createRulesHotfixManager({
      dir,
      appVersion: '0.1.0',
      builtinRules: BAIYING_RULES,
      getSource: () => ({ url: BASE_URL, headers: { 'X-Token': 'demo' } }),
      getChannel: () => 'stable',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher,
      onRulesApplied,
      now: () => 1700000000000
    })

    expect(manager.loadInitialRules().version).toBe(BAIYING_RULES.version)
    expect(manager.getStatus().activeSource).toBe('builtin')

    const res = await manager.check()
    expect(res.ok).toBe(true)
    expect(res.changed).toBe(true)
    expect(res.status.activeSource).toBe('hotfix')
    expect(res.status.activeVersion).toBe('rules-20261221-5')
    expect(res.status.stagedVersion).toBeUndefined()
    expect(res.status.lastCheckedAt).toBe(1700000000000)
    expect(res.status.lastError).toBeUndefined()
    expect(manager.getActiveRules().version).toBe('baiying-5')
    expect(onRulesApplied).toHaveBeenCalledTimes(1)
    expect(onRulesApplied).toHaveBeenCalledWith(expect.objectContaining({ version: 'baiying-5' }))

    expect(calls[0]?.headers).toEqual({ 'X-Token': 'demo' })
    expect(calls[0]?.maxBytes).toBe(HOTFIX_LIMITS.manifestMaxBytes)
    expect(calls[1]?.maxBytes).toBe(HOTFIX_LIMITS.rulesArtifactMaxBytes)

    const activePath = join(dir, 'hotfix', 'rules', 'active.json')
    const stagedPath = join(dir, 'hotfix', 'rules', 'staged.json')
    expect(existsSync(activePath)).toBe(true)
    expect(existsSync(stagedPath)).toBe(false)
    if (process.platform !== 'win32') {
      expect(statSync(activePath).mode & 0o777).toBe(0o600)
    }

    // 再次检查相同版本：幂等跳过，不重复触发 onRulesApplied
    const res2 = await manager.check()
    expect(res2.ok).toBe(true)
    expect(res2.changed).toBe(false)
    expect(onRulesApplied).toHaveBeenCalledTimes(1)
  })

  it('loads verified local active.json offline on startup and falls back silently when tampered or incompatible', async () => {
    const dir = makeTempDir()
    const keys = makeTestKeyPair()
    const newRules = makeUpdatedRules('baiying-offline-ok')
    const bundle = buildSignedBundle({
      keys,
      rules: newRules,
      manifestVersion: 'rules-20261221-6',
      minAppVersion: '0.1.0',
      maxAppVersion: '0.2.0'
    })
    const { fetcher } = createMockFetcher({
      [`${BASE_URL}hotfix/rules-manifest.json`]: bundle.manifestBuf,
      [`${BASE_URL}hotfix/${bundle.artifactPath}`]: bundle.servedArtifactBuf
    })

    const writer = createRulesHotfixManager({
      dir,
      appVersion: '0.1.5',
      builtinRules: BAIYING_RULES,
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'stable',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher
    })
    expect((await writer.check()).changed).toBe(true)

    // 断网（getSource 返回 null）重启加载本地缓存
    const offlineManager = createRulesHotfixManager({
      dir,
      appVersion: '0.1.5',
      builtinRules: BAIYING_RULES,
      getSource: () => null,
      getChannel: () => 'stable',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem
    })
    const loaded = offlineManager.loadInitialRules()
    expect(loaded.version).toBe('baiying-offline-ok')
    expect(offlineManager.getStatus().activeSource).toBe('hotfix')
    expect(offlineManager.getStatus().activeVersion).toBe('rules-20261221-6')

    // 软件升级到超出 maxAppVersion：启动自动静默回落内置
    const upgradedManager = createRulesHotfixManager({
      dir,
      appVersion: '0.3.0',
      builtinRules: BAIYING_RULES,
      getSource: () => null,
      getChannel: () => 'stable',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem
    })
    expect(upgradedManager.loadInitialRules().version).toBe(BAIYING_RULES.version)
    expect(upgradedManager.getStatus().activeSource).toBe('builtin')

    // 篡改磁盘上的 active.json：启动不抛异常，静默回落内置
    const activePath = join(dir, 'hotfix', 'rules', 'active.json')
    const raw = JSON.parse(readFileSync(activePath, 'utf8')) as { envelope: unknown; rulesRaw: string }
    raw.rulesRaw = raw.rulesRaw.replace('baiying-offline-ok', 'baiying-tampered!!')
    writeFileSync(activePath, JSON.stringify(raw), 'utf8')

    const tamperedManager = createRulesHotfixManager({
      dir,
      appVersion: '0.1.5',
      builtinRules: BAIYING_RULES,
      getSource: () => null,
      getChannel: () => 'stable',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem
    })
    expect(tamperedManager.loadInitialRules().version).toBe(BAIYING_RULES.version)
    expect(tamperedManager.getStatus().activeSource).toBe('builtin')

    // 损坏 JSON 文件：同样静默回落
    writeFileSync(activePath, '{corrupted json', 'utf8')
    expect(tamperedManager.loadInitialRules().version).toBe(BAIYING_RULES.version)
  })

  it('rejects tampered manifest, artifact sha256 mismatch, malicious liveConsole, and missing core keys', async () => {
    const dir = makeTempDir()
    const keys = makeTestKeyPair()
    const otherKeys = makeTestKeyPair()
    const onRulesApplied = vi.fn()

    const runCheckWithBundle = async (bundle: ReturnType<typeof buildSignedBundle>, manifestOverrideBuf?: Buffer) => {
      const { fetcher } = createMockFetcher({
        [`${BASE_URL}hotfix/rules-manifest.json`]: manifestOverrideBuf ?? bundle.manifestBuf,
        [`${BASE_URL}hotfix/${bundle.artifactPath}`]: bundle.servedArtifactBuf
      })
      const manager = createRulesHotfixManager({
        dir,
        appVersion: '0.1.0',
        builtinRules: BAIYING_RULES,
        getSource: () => ({ url: BASE_URL }),
        getChannel: () => 'stable',
        isLive: () => false,
        publicKeyPem: keys.publicKeyPem,
        fetcher,
        onRulesApplied
      })
      return { manager, result: await manager.check() }
    }

    // 1. 篡改清单签名（使用错误密钥签发）
    const wrongKeyBundle = buildSignedBundle({ keys: otherKeys, rules: makeUpdatedRules('bad-key') })
    const r1 = await runCheckWithBundle(wrongKeyBundle)
    expect(r1.result.ok).toBe(false)
    expect(r1.result.status.activeSource).toBe('builtin')
    expect(r1.result.status.lastError).toBeTruthy()

    // 2. 制品内容被篡改（长度相同但 SHA-256 不一致）
    const origRules = makeUpdatedRules('baiying-sha-1')
    const tamperedBuf = Buffer.from(JSON.stringify(makeUpdatedRules('baiying-sha-2'), null, 2), 'utf8')
    const badShaBundle = buildSignedBundle({ keys, rules: origRules, tamperArtifactBytes: tamperedBuf })
    const r2 = await runCheckWithBundle(badShaBundle)
    expect(r2.result.ok).toBe(false)
    expect(r2.result.message).toContain('SHA-256')
    expect(r2.manager.getActiveRules().version).toBe(BAIYING_RULES.version)

    // 3. 合法签名但 liveConsole 指向外部恶意域名
    const evilRules = makeUpdatedRules('baiying-evil-domain')
    evilRules.urlPatterns.liveConsole = ['https://evil.attacker.example/control']
    const evilBundle = buildSignedBundle({ keys, rules: evilRules })
    const r3 = await runCheckWithBundle(evilBundle)
    expect(r3.result.ok).toBe(false)
    expect(r3.result.message).toContain('https://buyin.jinritemai.com/')
    expect(r3.manager.getActiveRules().version).toBe(BAIYING_RULES.version)

    // 4. 合法签名但缺少核心规则键 cart
    const missingCart = makeUpdatedRules('baiying-no-cart')
    delete missingCart.rules['cart']
    const missingCartBundle = buildSignedBundle({ keys, rules: missingCart })
    const r4 = await runCheckWithBundle(missingCartBundle)
    expect(r4.result.ok).toBe(false)
    expect(r4.result.message).toContain('cart')

    // 5. 合法签名但 artifact.path 试图路径穿越
    const traversalBundle = buildSignedBundle({
      keys,
      rules: makeUpdatedRules('baiying-traversal'),
      artifactPath: '../evil.json'
    })
    const r5 = await runCheckWithBundle(traversalBundle)
    expect(r5.result.ok).toBe(false)
    expect(r5.result.message).toContain('路径')

    expect(onRulesApplied).not.toHaveBeenCalled()
  })

  it('skips gracefully on app version or channel mismatch and preserves active rules on network errors', async () => {
    const dir = makeTempDir()
    const keys = makeTestKeyPair()
    let channel = 'stable'
    const bundle = buildSignedBundle({
      keys,
      rules: makeUpdatedRules('baiying-canary-1'),
      manifestVersion: 'rules-canary-1',
      minAppVersion: '0.2.0',
      maxAppVersion: '0.5.0',
      channels: ['canary']
    })
    const { fetcher } = createMockFetcher({
      [`${BASE_URL}hotfix/rules-manifest.json`]: bundle.manifestBuf,
      [`${BASE_URL}hotfix/${bundle.artifactPath}`]: bundle.servedArtifactBuf
    })

    // 软件版本低于 minAppVersion
    const lowVerManager = createRulesHotfixManager({
      dir,
      appVersion: '0.1.0',
      builtinRules: BAIYING_RULES,
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'canary',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher
    })
    const rLow = await lowVerManager.check()
    expect(rLow.ok).toBe(true)
    expect(rLow.changed).toBe(false)
    expect(rLow.status.activeSource).toBe('builtin')
    expect(rLow.status.lastError).toBeUndefined()

    // 灰度分组不匹配
    const channelManager = createRulesHotfixManager({
      dir,
      appVersion: '0.2.5',
      builtinRules: BAIYING_RULES,
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => channel,
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher
    })
    const rChMiss = await channelManager.check()
    expect(rChMiss.ok).toBe(true)
    expect(rChMiss.changed).toBe(false)
    expect(rChMiss.status.activeSource).toBe('builtin')

    // 切入 canary 后立即命中生效
    channel = 'canary'
    const rChHit = await channelManager.check()
    expect(rChHit.ok).toBe(true)
    expect(rChHit.changed).toBe(true)
    expect(rChHit.status.activeVersion).toBe('rules-canary-1')

    // 后续断网检查失败时保留已生效热更版本并记录 lastError
    const failingManager = createRulesHotfixManager({
      dir,
      appVersion: '0.2.5',
      builtinRules: BAIYING_RULES,
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'canary',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher: async () => {
        throw new Error('ECONNREFUSED')
      }
    })
    expect(failingManager.loadInitialRules().version).toBe('baiying-canary-1')
    const rNetErr = await failingManager.check()
    expect(rNetErr.ok).toBe(false)
    expect(rNetErr.status.lastError).toContain('ECONNREFUSED')
    expect(failingManager.getActiveRules().version).toBe('baiying-canary-1')
    expect(rNetErr.status.activeSource).toBe('hotfix')
  })

  it('stages during live stream without switching, rejects apply while live, and applies cleanly after live ends', async () => {
    const dir = makeTempDir()
    const keys = makeTestKeyPair()
    let live = true
    const v1Rules = makeUpdatedRules('baiying-live-staged')
    const bundle = buildSignedBundle({ keys, rules: v1Rules, manifestVersion: 'rules-20261221-9' })
    const { fetcher } = createMockFetcher({
      [`${BASE_URL}hotfix/rules-manifest.json`]: bundle.manifestBuf,
      [`${BASE_URL}hotfix/${bundle.artifactPath}`]: bundle.servedArtifactBuf
    })
    const onRulesApplied = vi.fn()

    const manager = createRulesHotfixManager({
      dir,
      appVersion: '0.1.0',
      builtinRules: BAIYING_RULES,
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'stable',
      isLive: () => live,
      publicKeyPem: keys.publicKeyPem,
      fetcher,
      onRulesApplied
    })

    // 直播中拉取：仅暂存 staged.json，不切换 activeRules
    const checkRes = await manager.check()
    expect(checkRes.ok).toBe(true)
    expect(checkRes.changed).toBe(false)
    expect(checkRes.staged).toBe(true)
    expect(checkRes.status.activeSource).toBe('builtin')
    expect(checkRes.status.stagedVersion).toBe('rules-20261221-9')
    expect(manager.getActiveRules().version).toBe(BAIYING_RULES.version)
    expect(onRulesApplied).not.toHaveBeenCalled()
    expect(existsSync(join(dir, 'hotfix', 'rules', 'staged.json'))).toBe(true)
    expect(existsSync(join(dir, 'hotfix', 'rules', 'active.json'))).toBe(false)

    // 直播中手动调用 apply()：必须拒绝
    const liveApply = manager.apply()
    expect(liveApply.ok).toBe(false)
    expect(manager.getActiveRules().version).toBe(BAIYING_RULES.version)
    expect(onRulesApplied).not.toHaveBeenCalled()

    // 下播后调用 apply()：重新验签并原子切换为 active.json
    live = false
    const postLiveApply = manager.apply()
    expect(postLiveApply.ok).toBe(true)
    expect(postLiveApply.status.activeSource).toBe('hotfix')
    expect(postLiveApply.status.activeVersion).toBe('rules-20261221-9')
    expect(postLiveApply.status.stagedVersion).toBeUndefined()
    expect(manager.getActiveRules().version).toBe('baiying-live-staged')
    expect(onRulesApplied).toHaveBeenCalledTimes(1)
    expect(existsSync(join(dir, 'hotfix', 'rules', 'active.json'))).toBe(true)
    expect(existsSync(join(dir, 'hotfix', 'rules', 'staged.json'))).toBe(false)
  })

  it('rejects apply() and cleans up when staged.json is tampered on disk', async () => {
    const dir = makeTempDir()
    const keys = makeTestKeyPair()
    let live = true
    const bundle = buildSignedBundle({ keys, rules: makeUpdatedRules('baiying-stage-tamper'), manifestVersion: 'rules-30' })
    const { fetcher } = createMockFetcher({
      [`${BASE_URL}hotfix/rules-manifest.json`]: bundle.manifestBuf,
      [`${BASE_URL}hotfix/${bundle.artifactPath}`]: bundle.servedArtifactBuf
    })
    const onRulesApplied = vi.fn()

    const manager = createRulesHotfixManager({
      dir,
      appVersion: '0.1.0',
      builtinRules: BAIYING_RULES,
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'stable',
      isLive: () => live,
      publicKeyPem: keys.publicKeyPem,
      fetcher,
      onRulesApplied
    })

    expect((await manager.check()).staged).toBe(true)
    const stagedPath = join(dir, 'hotfix', 'rules', 'staged.json')
    const stagedObj = JSON.parse(readFileSync(stagedPath, 'utf8')) as { envelope: unknown; rulesRaw: string }
    stagedObj.rulesRaw = stagedObj.rulesRaw.replace('baiying-stage-tamper', 'baiying-evil-tamper!')
    writeFileSync(stagedPath, JSON.stringify(stagedObj), 'utf8')

    live = false
    const applyRes = manager.apply()
    expect(applyRes.ok).toBe(false)
    expect(applyRes.status.activeSource).toBe('builtin')
    expect(applyRes.status.stagedVersion).toBeUndefined()
    expect(applyRes.status.lastError).toBeTruthy()
    expect(existsSync(stagedPath)).toBe(false)
    expect(onRulesApplied).not.toHaveBeenCalled()
  })

  it('handles remote rollbackToBuiltIn both immediately (offline) and deferred (during live)', async () => {
    const dir = makeTempDir()
    const keys = makeTestKeyPair()
    let live = false
    const onRulesApplied = vi.fn()

    const hotfixRules = makeUpdatedRules('baiying-to-rollback')
    const installBundle = buildSignedBundle({ keys, rules: hotfixRules, manifestVersion: 'rules-10' })
    const rollbackBundle = buildSignedBundle({
      keys,
      rules: hotfixRules,
      manifestVersion: 'rules-11-rollback',
      rollbackToBuiltIn: true
    })

    let currentManifestBuf = installBundle.manifestBuf
    const { fetcher } = createMockFetcher({
      [`${BASE_URL}hotfix/rules-manifest.json`]: () => currentManifestBuf,
      [`${BASE_URL}hotfix/${installBundle.artifactPath}`]: installBundle.servedArtifactBuf
    })

    const manager = createRulesHotfixManager({
      dir,
      appVersion: '0.1.0',
      builtinRules: BAIYING_RULES,
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'stable',
      isLive: () => live,
      publicKeyPem: keys.publicKeyPem,
      fetcher,
      onRulesApplied
    })

    // 先装上热更规则
    expect((await manager.check()).changed).toBe(true)
    expect(manager.getStatus().activeSource).toBe('hotfix')

    // 直播中收到远端 rollbackToBuiltIn：暂存待回滚，不打断直播
    live = true
    currentManifestBuf = rollbackBundle.manifestBuf
    const liveRollbackCheck = await manager.check()
    expect(liveRollbackCheck.ok).toBe(true)
    expect(liveRollbackCheck.changed).toBe(false)
    expect(liveRollbackCheck.staged).toBe(true)
    expect(manager.getActiveRules().version).toBe('baiying-to-rollback')
    expect(manager.apply().ok).toBe(false)

    // 下播后 apply() 执行待回滚
    live = false
    const appliedRollback = manager.apply()
    expect(appliedRollback.ok).toBe(true)
    expect(appliedRollback.status.activeSource).toBe('builtin')
    expect(manager.getActiveRules().version).toBe(BAIYING_RULES.version)
    expect(existsSync(join(dir, 'hotfix', 'rules', 'active.json'))).toBe(false)
    expect(onRulesApplied).toHaveBeenLastCalledWith(BAIYING_RULES)

    // 未直播时再次安装后直接收到 rollbackToBuiltIn：立刻回退
    currentManifestBuf = installBundle.manifestBuf
    expect((await manager.check()).changed).toBe(true)
    expect(manager.getStatus().activeSource).toBe('hotfix')

    currentManifestBuf = rollbackBundle.manifestBuf
    const immediateRollback = await manager.check()
    expect(immediateRollback.ok).toBe(true)
    expect(immediateRollback.changed).toBe(true)
    expect(immediateRollback.status.activeSource).toBe('builtin')
    expect(manager.getActiveRules().version).toBe(BAIYING_RULES.version)
    expect(existsSync(join(dir, 'hotfix', 'rules', 'active.json'))).toBe(false)
  })

  it('handles manual rollback() safely (blocks while live, reverts to builtin when not live)', async () => {
    const dir = makeTempDir()
    const keys = makeTestKeyPair()
    let live = false
    const bundle = buildSignedBundle({ keys, rules: makeUpdatedRules('baiying-manual-rb'), manifestVersion: 'rules-20' })
    const { fetcher } = createMockFetcher({
      [`${BASE_URL}hotfix/rules-manifest.json`]: bundle.manifestBuf,
      [`${BASE_URL}hotfix/${bundle.artifactPath}`]: bundle.servedArtifactBuf
    })
    const onRulesApplied = vi.fn()

    const manager = createRulesHotfixManager({
      dir,
      appVersion: '0.1.0',
      builtinRules: BAIYING_RULES,
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'stable',
      isLive: () => live,
      publicKeyPem: keys.publicKeyPem,
      fetcher,
      onRulesApplied
    })

    expect((await manager.check()).changed).toBe(true)
    expect(manager.getActiveRules().version).toBe('baiying-manual-rb')

    // 直播中拒绝手动热回滚
    live = true
    const blocked = manager.rollback()
    expect(blocked.ok).toBe(false)
    expect(manager.getActiveRules().version).toBe('baiying-manual-rb')

    // 下播后手动回滚到内置规则并清理磁盘缓存
    live = false
    const rolled = manager.rollback()
    expect(rolled.ok).toBe(true)
    expect(rolled.status.activeSource).toBe('builtin')
    expect(rolled.status.activeVersion).toBe(BAIYING_RULES.version)
    expect(manager.getActiveRules().version).toBe(BAIYING_RULES.version)
    expect(existsSync(join(dir, 'hotfix', 'rules', 'active.json'))).toBe(false)
    expect(existsSync(join(dir, 'hotfix', 'rules', 'staged.json'))).toBe(false)
    expect(onRulesApplied).toHaveBeenLastCalledWith(BAIYING_RULES)
  })

  describe('读不到页面时退回（RD-0028）', () => {
    /** 一台电脑：同一个数据目录可以反复重开；publish 换掉远端的清单 */
    function machine() {
      const dir = makeTempDir()
      const keys = makeTestKeyPair()
      const routes: Record<string, Buffer> = {}
      const { fetcher, calls } = createMockFetcher(routes)
      const applied: string[] = []
      const state = { live: false }
      const publish = (version: string, rules = makeUpdatedRules(version)): void => {
        const b = buildSignedBundle({ keys, rules, manifestVersion: version })
        routes[`${BASE_URL}hotfix/rules-manifest.json`] = b.manifestBuf
        routes[`${BASE_URL}hotfix/${b.artifactPath}`] = b.servedArtifactBuf
      }
      const open = () => {
        const m = createRulesHotfixManager({
          dir,
          appVersion: '0.1.0',
          builtinRules: BAIYING_RULES,
          getSource: () => ({ url: BASE_URL }),
          getChannel: () => 'stable',
          isLive: () => state.live,
          publicKeyPem: keys.publicKeyPem,
          fetcher,
          onRulesApplied: (r) => applied.push(r.version)
        })
        m.loadInitialRules()
        return m
      }
      const breakArtifact = (): void => {
        for (const url of Object.keys(routes)) if (!url.endsWith('rules-manifest.json')) routes[url] = Buffer.from('坏的')
      }
      return { publish, breakArtifact, open, applied, calls, state }
    }

    it('退回换之前那份：重开后还是那份；坏的那版不再装；改了内容或换了版本号的能装', async () => {
      const pc = machine()
      let m = pc.open()
      expect(m.getTrial()).toBeUndefined()
      pc.publish('v1')
      await m.check()
      expect(m.getTrial()!.fallbacks.map((f) => f.to)).toEqual(['builtin'])
      pc.publish('v2')
      await m.check()
      expect(m.getTrial()!.fallbacks.map((f) => [f.to, f.rules.version])).toEqual([['previous', 'v1'], ['builtin', BAIYING_RULES.version]])

      // 换上以后还没来得及判断就重开：换之前那份还在
      m = pc.open()
      expect(m.getTrial()!.fallbacks.map((f) => f.to)).toEqual(['previous', 'builtin'])

      expect(m.reject('previous', ['商品列表', '讲解按钮'])).toBe('百应规则热更新 v2 读不到商品列表、讲解按钮，换之前的规则读得到，已自动退回规则 v1。这一版不会再自动装，请联系开发者核对。如果是这台电脑上的百应还没改版，等改版后点“检查热更新”可以再装')
      expect(m.getStatus()).toMatchObject({ activeSource: 'hotfix', activeVersion: 'v1' })
      expect(pc.applied).toEqual(['v1', 'v2', 'v1'])

      for (const manager of [m, (m = pc.open())]) {
        expect(manager.getStatus()).toMatchObject({ activeSource: 'hotfix', activeVersion: 'v1' })
        pc.calls.length = 0
        expect(await manager.check()).toMatchObject({ ok: false, changed: false, message: expect.stringContaining('不再自动装') })
        // 只看了清单，没有再下载
        expect(pc.calls).toHaveLength(1)
        expect(manager.getStatus()).toMatchObject({ activeVersion: 'v1', lastError: expect.stringContaining('v2') })
      }

      pc.publish('v2', { ...makeUpdatedRules('v2'), urlPatterns: { ...BAIYING_RULES.urlPatterns, login: ['https://buyin.jinritemai.com/login-new'] } })
      expect((await m.check()).changed).toBe(true)
      m.reject('previous', ['商品列表'])
      pc.publish('v3')
      expect((await m.check()).changed).toBe(true)
      expect(m.getStatus().activeVersion).toBe('v3')
      expect(m.getStatus().lastError).toBeUndefined()
    })

    it('退回内置：直播中也退，等着换的那份留着；重开后还是内置', async () => {
      const pc = machine()
      const m = pc.open()
      pc.publish('v1')
      await m.check()
      pc.state.live = true
      m.reject('builtin', ['讲解按钮'])
      expect(m.getStatus().activeSource).toBe('builtin')
      expect(pc.applied).toEqual(['v1', BAIYING_RULES.version])
      expect(m.getTrial()).toBeUndefined()
      expect((await m.check()).staged).toBeUndefined()
      pc.publish('v2')
      expect((await m.check()).staged).toBe(true)
      expect(pc.open().getStatus()).toMatchObject({ activeSource: 'builtin', stagedVersion: 'v2' })
    })

    it('退回过的那版：定时检查不装，运营手动点检查再装一次；还读不到就再退回、再记住', async () => {
      const pc = machine()
      const m = pc.open()
      pc.publish('v1')
      await m.check()
      m.reject('builtin', ['商品列表'])
      expect(await m.check()).toMatchObject({ ok: false, changed: false })
      expect(await m.check(true)).toMatchObject({ ok: true, changed: true, message: expect.stringContaining('之前退回过') })
      expect(m.getStatus()).toMatchObject({ activeSource: 'hotfix', activeVersion: 'v1' })
      // 重开后照样用着，不会被当成退回过的
      const again = pc.open()
      expect(again.getStatus()).toMatchObject({ activeSource: 'hotfix', activeVersion: 'v1' })
      again.reject('builtin', ['商品列表'])
      expect(await again.check()).toMatchObject({ ok: false, message: expect.stringContaining('不再自动装') })

      // 直播中手动点：只下载
      pc.state.live = true
      expect(await again.check(true)).toMatchObject({ ok: true, changed: false, staged: true, message: expect.stringMatching(/下播后自动换上.*之前退回过/) })
      expect(again.getStatus()).toMatchObject({ activeSource: 'builtin', stagedVersion: 'v1' })
    })

    it('手动点检查但没下载成：还算退回过的，定时检查不会自己装', async () => {
      const pc = machine()
      const m = pc.open()
      pc.publish('v1')
      await m.check()
      m.reject('builtin', ['商品列表'])
      pc.breakArtifact()
      expect((await m.check(true)).ok).toBe(false)
      pc.publish('v1')
      expect((await m.check()).message).toContain('不再自动装')
    })

    it('一键回退内置版以后，不再留着换之前那份', async () => {
      const pc = machine()
      const m = pc.open()
      for (const v of ['v1', 'v2']) {
        pc.publish(v)
        await m.check()
      }
      m.rollback()
      pc.publish('v3')
      await m.check()
      expect(m.getTrial()!.fallbacks.map((f) => f.to)).toEqual(['builtin'])
      expect(pc.open().getTrial()!.fallbacks.map((f) => f.to)).toEqual(['builtin'])
    })
  })

  it('rejects non-HTTPS source URLs and enforces streaming byte limits in defaultHttpsFetcher', async () => {
    const dir = makeTempDir()
    const keys = makeTestKeyPair()
    const manager = createRulesHotfixManager({
      dir,
      appVersion: '0.1.0',
      builtinRules: BAIYING_RULES,
      getSource: () => ({ url: 'http://insecure.example.com/wzk/' }),
      getChannel: () => 'stable',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem
    })
    const httpRes = await manager.check()
    expect(httpRes.ok).toBe(false)
    expect(httpRes.message).toContain('HTTPS')

    await expect(defaultHttpsFetcher('http://insecure.example.com/a.json', undefined, 1024)).rejects.toThrow('HTTPS')

    // 模拟流式分块超出 maxBytes 上限
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(600))
            controller.enqueue(new Uint8Array(600))
            controller.close()
          }
        })
        return new Response(stream, { status: 200 })
      })
    )
    await expect(defaultHttpsFetcher('https://oss.example.com/hotfix/big.json', undefined, 1000)).rejects.toThrow('体积上限')
  })
})
