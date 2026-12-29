import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageRules } from '@shared/adapter'
import type { RulesHotfixManifest, UiHotfixManifest } from '@shared/hotfix'
import { BAIYING_RULES_DRAFT } from '../executor'
import { publicKeyFingerprint, sha256Hex, signManifest } from './crypto'
import { createHotfixController } from './index'

function makeKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  return { publicKeyPem, privateKeyPem, fingerprint: publicKeyFingerprint(publicKeyPem) }
}

const tempDirs: string[] = []
function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'wzk-hotfix-ctrl-'))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function buildSignedRules(keys: ReturnType<typeof makeKeys>, version: string, channels: string[] = ['all']) {
  const rules: PageRules = {
    ...BAIYING_RULES_DRAFT,
    version
  }
  const artifactBuf = Buffer.from(JSON.stringify(rules, null, 2), 'utf8')
  const manifest: RulesHotfixManifest = {
    schema: 1,
    kind: 'rules',
    version,
    publishedAt: '2026-12-22T03:00:00.000Z',
    minAppVersion: '0.1.130',
    channels,
    artifact: {
      path: `rules-${version}.json`,
      sha256: sha256Hex(artifactBuf),
      size: artifactBuf.byteLength
    }
  }
  const env = signManifest(manifest, keys.privateKeyPem, keys.fingerprint)
  return {
    manifestBuf: Buffer.from(JSON.stringify(env), 'utf8'),
    artifactPath: manifest.artifact!.path,
    artifactBuf
  }
}

function buildSignedUi(keys: ReturnType<typeof makeKeys>, version: string, channels: string[] = ['all']) {
  const htmlBuf = Buffer.from(`<!doctype html><div data-v="${version}">UI ${version}</div>`, 'utf8')
  const bundleJson = JSON.stringify({
    format: 1,
    files: { 'console/index.html': htmlBuf.toString('base64') }
  })
  const bundleGz = gzipSync(Buffer.from(bundleJson, 'utf8'))
  const manifest: UiHotfixManifest = {
    schema: 1,
    kind: 'ui',
    version,
    publishedAt: '2026-12-22T03:00:00.000Z',
    minAppVersion: '0.1.130',
    channels,
    artifact: {
      path: `ui-${version}.bundle.json.gz`,
      sha256: sha256Hex(bundleGz),
      size: bundleGz.byteLength,
      uncompressedMaxBytes: 1024 * 1024
    },
    files: {
      'console/index.html': sha256Hex(htmlBuf)
    }
  }
  const env = signManifest(manifest, keys.privateKeyPem, keys.fingerprint)
  return {
    manifestBuf: Buffer.from(JSON.stringify(env), 'utf8'),
    artifactPath: manifest.artifact!.path,
    artifactBuf: bundleGz
  }
}

describe('hotfix controller (src/main/hotfix/index.ts)', () => {
  it('安装版严格忽略开发期 WZK_HOTFIX_URL 与 WZK_HOTFIX_PUBLIC_KEY 环境变量', async () => {
    const dir = makeTempDir()
    const fakeKeys = makeKeys()
    const ctrl = createHotfixController({
      dir,
      appVersion: '0.1.133',
      isPackaged: true,
      builtinRules: BAIYING_RULES_DRAFT,
      isLive: () => false,
      env: {
        WZK_HOTFIX_URL: 'http://127.0.0.1:9999/',
        WZK_HOTFIX_PUBLIC_KEY: fakeKeys.publicKeyPem,
        WZK_UPDATE_URL: 'https://evil.example.com/'
      },
      readUpdateConfigFile: () => null,
      readBakedUpdateConfig: () => null,
      checkIntervalMs: 0
    })
    ctrl.init()

    const status = ctrl.getStatus()
    expect(status.sourceConfigured).toBe(false)
    const res = await ctrl.check()
    expect(res.ok).toBe(false)
    expect(res.message).toContain('尚未配置')

    // 即使有合法 HTTPS baked 源，使用伪造公钥签名的清单在安装版也必须被内置公钥验签拒绝
    const baseUrl = 'https://oss.example.com/wzk/'
    const signedRules = buildSignedRules(fakeKeys, '20261222.fake')
    const ctrl2 = createHotfixController({
      dir,
      appVersion: '0.1.133',
      isPackaged: true,
      builtinRules: BAIYING_RULES_DRAFT,
      isLive: () => false,
      env: { WZK_HOTFIX_PUBLIC_KEY: fakeKeys.publicKeyPem },
      readUpdateConfigFile: () => null,
      readBakedUpdateConfig: () => `url: ${baseUrl}\n`,
      fetcher: async (url) => {
        if (url.endsWith('rules-manifest.json')) return signedRules.manifestBuf
        throw new Error('热更新下载失败（HTTP 404）')
      },
      checkIntervalMs: 0
    })
    ctrl2.init()
    const res2 = await ctrl2.check()
    expect(res2.ok).toBe(false)
    expect(res2.message).toContain('公钥指纹不匹配')
    ctrl.dispose()
    ctrl2.dispose()
  })

  it('灰度分组以 0600 原子持久化，并拒绝非法分组名', () => {
    const dir = makeTempDir()
    const ctrl = createHotfixController({
      dir,
      appVersion: '0.1.133',
      isPackaged: false,
      builtinRules: BAIYING_RULES_DRAFT,
      isLive: () => false,
      env: {},
      checkIntervalMs: 0
    })
    ctrl.init()
    expect(ctrl.getStatus().channel).toBe('stable')

    const bad = ctrl.setChannel('../bad channel!')
    expect(bad.ok).toBe(false)
    expect(ctrl.getStatus().channel).toBe('stable')

    const ok = ctrl.setChannel('canary')
    expect(ok.ok).toBe(true)
    expect(ctrl.getStatus().channel).toBe('canary')
    const chFile = join(dir, 'hotfix', 'channel.json')
    expect(existsSync(chFile)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(chFile).mode & 0o777).toBe(0o600)
    }

    // 重建控制器读取持久化分组
    const ctrl2 = createHotfixController({
      dir,
      appVersion: '0.1.133',
      isPackaged: false,
      builtinRules: BAIYING_RULES_DRAFT,
      isLive: () => false,
      env: {},
      checkIntervalMs: 0
    })
    ctrl2.init()
    expect(ctrl2.getStatus().channel).toBe('canary')
    ctrl.dispose()
    ctrl2.dispose()
  })

  it('仅发布规则清单（UI 返回 404）时 check 视为成功并应用规则；完整规则+UI 走 check -> apply -> rollback 闭环', async () => {
    const dir = makeTempDir()
    const keys = makeKeys()
    const baseUrl = 'https://oss.example.com/wzk/'
    const rulesV1 = buildSignedRules(keys, '20261222.1', ['canary'])
    const uiV1 = buildSignedUi(keys, '20261222.1', ['canary'])

    const routes: Record<string, Buffer> = {
      [`${baseUrl}hotfix/rules-manifest.json`]: rulesV1.manifestBuf,
      [`${baseUrl}hotfix/${rulesV1.artifactPath}`]: rulesV1.artifactBuf
    }
    const onRulesApplied = vi.fn()
    const onUiReloadNeeded = vi.fn()
    let live = false

    const ctrl = createHotfixController({
      dir,
      appVersion: '0.1.133',
      isPackaged: false,
      builtinRules: BAIYING_RULES_DRAFT,
      isLive: () => live,
      publicKeyPem: keys.publicKeyPem,
      env: { WZK_HOTFIX_URL: baseUrl },
      fetcher: async (url) => {
        const b = routes[url]
        if (!b) throw new Error('热更新下载失败（HTTP 404）')
        return b
      },
      onRulesApplied,
      onUiReloadNeeded,
      checkIntervalMs: 0
    })
    ctrl.init()
    ctrl.setChannel('canary')

    // 1. 仅发布规则、UI 404
    const checkRulesOnly = await ctrl.check()
    expect(checkRulesOnly.ok).toBe(true)
    expect(ctrl.getStatus().rules.activeSource).toBe('hotfix')
    expect(ctrl.getStatus().rules.activeVersion).toBe('20261222.1')
    expect(ctrl.getStatus().ui.activeSource).toBe('builtin')
    expect(onRulesApplied).toHaveBeenCalledTimes(1)

    // 2. 上架 UI 清单 -> check 暂存 -> apply('all') 激活并触发 UI 重载
    routes[`${baseUrl}hotfix/ui-manifest.json`] = uiV1.manifestBuf
    routes[`${baseUrl}hotfix/${uiV1.artifactPath}`] = uiV1.artifactBuf

    const checkBoth = await ctrl.check()
    expect(checkBoth.ok).toBe(true)
    expect(ctrl.getStatus().ui.stagedVersion).toBe('20261222.1')
    expect(onUiReloadNeeded).toHaveBeenCalledTimes(0)

    // 直播中禁止 apply
    live = true
    const blockedApply = ctrl.apply('all')
    expect(blockedApply.ok).toBe(false)
    expect(onUiReloadNeeded).toHaveBeenCalledTimes(0)

    // 直播中 rollback('all') 绝不触发 UI 刷新
    const liveRb = ctrl.rollback('all')
    expect(liveRb.ok).toBe(false)
    expect(onUiReloadNeeded).toHaveBeenCalledTimes(0)

    // 重新下播检查并应用
    live = false
    await ctrl.check()
    const applied = ctrl.apply('all')
    expect(applied.ok).toBe(true)
    expect(ctrl.getStatus().ui.activeSource).toBe('hotfix')
    expect(ctrl.getStatus().ui.activeVersion).toBe('20261222.1')
    expect(onUiReloadNeeded).toHaveBeenCalledTimes(1)
    const entry = ctrl.resolveUiEntry('console')
    expect(entry?.version).toBe('20261222.1')
    expect(readFileSync(entry!.file, 'utf8')).toContain('UI 20261222.1')

    // 下播回滚
    const rb = ctrl.rollback('all')
    expect(rb.ok).toBe(true)
    expect(ctrl.getStatus().rules.activeSource).toBe('builtin')
    expect(ctrl.getStatus().ui.activeSource).toBe('builtin')
    expect(onUiReloadNeeded).toHaveBeenCalledTimes(2)
    ctrl.dispose()
  })

  /** 一台电脑：publish 换掉远端的清单，open 用同一个数据目录（重）开软件 */
  function rulesMachine() {
    const keys = makeKeys()
    const dir = makeTempDir()
    const built = [buildSignedRules(keys, '20261229.1'), buildSignedRules(keys, '20261229.2')]
    const state = { live: false, busy: false, online: true }
    let manifest = built[0]!.manifestBuf
    const notes: string[] = []
    const alerts: string[] = []
    const onRulesApplied = vi.fn()
    const open = () => {
      const ctrl = createHotfixController({
        dir,
        appVersion: '0.1.133',
        isPackaged: false,
        builtinRules: BAIYING_RULES_DRAFT,
        isLive: () => state.live,
        isBusy: () => state.busy,
        publicKeyPem: keys.publicKeyPem,
        env: { WZK_HOTFIX_URL: 'https://oss.example.com/wzk/' },
        fetcher: async (url) => {
          if (!state.online) throw new Error('连不上')
          if (url.endsWith('rules-manifest.json')) return manifest
          for (const v of built) if (url.endsWith(v.artifactPath)) return v.artifactBuf
          throw new Error('热更新下载失败（HTTP 404）')
        },
        onRulesApplied,
        onRulesNote: (m) => notes.push(m),
        onAlert: (m) => alerts.push(m),
        checkIntervalMs: 0
      })
      ctrl.init()
      return ctrl
    }
    return { state, notes, alerts, onRulesApplied, open, publishSecond: () => (manifest = built[1]!.manifestBuf) }
  }

  it('下播后自动换上直播中下载好的规则：有动作在处理时等一等，没直播过不动，记一条日志', async () => {
    const pc = rulesMachine()
    const ctrl = pc.open()
    pc.state.live = true
    ctrl.noteState()
    await ctrl.check()
    expect(ctrl.getStatus().rules).toMatchObject({ activeSource: 'builtin', stagedVersion: '20261229.1' })
    expect(pc.notes).toEqual([])

    pc.state.live = false
    pc.state.busy = true
    ctrl.noteState()
    expect(ctrl.getStatus().rules.activeSource).toBe('builtin')
    pc.state.busy = false
    ctrl.noteState()
    expect(ctrl.getStatus().rules).toMatchObject({ activeSource: 'hotfix', activeVersion: '20261229.1' })
    expect(pc.onRulesApplied).toHaveBeenCalledTimes(1)
    expect(pc.notes).toEqual(['下播后自动换百应规则：规则热更新 20261229.1 已生效'])

    // 又下载好一份，但引擎没说过直播：状态变来变去也不动它（留给检查更新、手动应用）
    pc.state.live = true
    pc.publishSecond()
    await ctrl.check()
    pc.state.live = false
    for (let i = 0; i < 3; i++) ctrl.noteState()
    expect(ctrl.getStatus().rules).toMatchObject({ activeVersion: '20261229.1', stagedVersion: '20261229.2' })

    // 读不到页面：退回并告警
    expect(ctrl.getRulesTrial()?.rules.version).toBe('20261229.1')
    ctrl.rejectRules('builtin', ['直播状态'])
    expect(ctrl.getStatus().rules.activeSource).toBe('builtin')
    expect(pc.alerts).toEqual([expect.stringContaining('20261229.1 读不到直播状态')])
    ctrl.dispose()
  })

  describe('下播后没来得及换就关了软件', () => {
    beforeEach(() => void vi.useFakeTimers())
    afterEach(() => void vi.useRealTimers())

    /** 直播中下载好、关掉、再打开；升级服务也关了 */
    async function reopened() {
      const pc = rulesMachine()
      const first = pc.open()
      pc.state.live = true
      first.noteState()
      await first.check()
      first.dispose()
      pc.state.live = false
      pc.state.online = false
      const ctrl = pc.open()
      expect(ctrl.getStatus().rules).toMatchObject({ activeSource: 'builtin', stagedVersion: '20261229.1' })
      return { ...pc, ctrl }
    }

    it('重开后页面连续 30 秒都是没在直播的中控台：不联网也换上，记日志', async () => {
      const { ctrl, notes } = await reopened()
      ctrl.noteState()
      ctrl.notePage(true)
      vi.advanceTimersByTime(29_000)
      ctrl.notePage(true)
      ctrl.noteState()
      expect(ctrl.getStatus().rules.activeSource).toBe('builtin')
      vi.advanceTimersByTime(1_000)
      expect(ctrl.getStatus().rules).toMatchObject({ activeSource: 'hotfix', activeVersion: '20261229.1' })
      expect(notes).toEqual(['重开后自动换百应规则：规则热更新 20261229.1 已生效'])
      ctrl.dispose()
    })

    it('页面刚打开时没读到“直播中”、后来读到了：不换，等下播再换', async () => {
      const { ctrl, state, notes } = await reopened()
      ctrl.notePage(true)
      vi.advanceTimersByTime(20_000)
      state.live = true
      ctrl.noteState()
      ctrl.notePage(false)
      vi.advanceTimersByTime(60_000)
      expect(ctrl.getStatus().rules.activeSource).toBe('builtin')
      state.live = false
      ctrl.noteState()
      expect(notes).toEqual(['下播后自动换百应规则：规则热更新 20261229.1 已生效'])
      ctrl.dispose()
    })

    it('页面在登录页、别处：不算没在直播；到点时有卡片在处理就等它处理完', async () => {
      const { ctrl, state } = await reopened()
      ctrl.notePage(false)
      vi.advanceTimersByTime(60_000)
      expect(ctrl.getStatus().rules.activeSource).toBe('builtin')
      ctrl.notePage(true)
      state.busy = true
      vi.advanceTimersByTime(30_000)
      expect(ctrl.getStatus().rules.activeSource).toBe('builtin')
      state.busy = false
      ctrl.noteState()
      expect(ctrl.getStatus().rules.activeSource).toBe('hotfix')
      ctrl.dispose()
    })
  })

  it('reportUiLoadFailure 触发拉黑回退内置并上报运营告警', async () => {
    const dir = makeTempDir()
    const keys = makeKeys()
    const baseUrl = 'https://oss.example.com/wzk/'
    const uiV1 = buildSignedUi(keys, '20261222.bad', ['all'])
    const onAlert = vi.fn()

    const ctrl = createHotfixController({
      dir,
      appVersion: '0.1.133',
      isPackaged: false,
      builtinRules: BAIYING_RULES_DRAFT,
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      env: { WZK_HOTFIX_URL: baseUrl },
      fetcher: async (url) => {
        if (url.endsWith('ui-manifest.json')) return uiV1.manifestBuf
        if (url.endsWith(uiV1.artifactPath)) return uiV1.artifactBuf
        throw new Error('热更新下载失败（HTTP 404）')
      },
      onAlert,
      checkIntervalMs: 0
    })
    ctrl.init()
    await ctrl.check()
    expect(ctrl.apply('ui').ok).toBe(true)
    expect(ctrl.getStatus().ui.activeSource).toBe('hotfix')

    const tripped = ctrl.reportUiLoadFailure('20261222.bad', 'console: 白屏超时')
    expect(tripped.blacklisted).toBe(true)
    expect(ctrl.getStatus().ui.activeSource).toBe('builtin')
    expect(ctrl.getStatus().ui.blacklistedCount).toBe(1)
    expect(ctrl.resolveUiEntry('console')).toBeNull()
    expect(onAlert).toHaveBeenCalledTimes(1)
    expect(onAlert.mock.calls[0]?.[0]).toContain('20261222.bad')
    ctrl.dispose()
  })
})
