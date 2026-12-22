import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import type { SignedHotfixEnvelope, UiHotfixManifest } from '@shared/hotfix'
import { publicKeyFingerprint, sha256Hex, signManifest } from './crypto'
import { createUiHotfixManager, type UiHotfixFetcher } from './uiHotfix'

function createKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const fingerprint = publicKeyFingerprint(publicKeyPem)
  return { publicKeyPem, privateKeyPem, fingerprint }
}

interface BuildSignedUiFixtureOptions {
  version: string
  files: Record<string, string | Buffer>
  privateKeyPem: string
  fingerprint: string
  minAppVersion?: string
  maxAppVersion?: string
  channels?: string[]
  uncompressedMaxBytes?: number
  overrideBundleFiles?: Record<string, string>
  overrideManifestFiles?: Record<string, string>
  overrideArtifactPath?: string
  overrideArtifactSha256?: string
}

function buildSignedUiFixture(opts: BuildSignedUiFixtureOptions): {
  envelope: SignedHotfixEnvelope<UiHotfixManifest>
  manifestJson: Buffer
  bundleGz: Buffer
  artifactPath: string
} {
  const manifestFiles: Record<string, string> = {}
  const bundleFiles: Record<string, string> = {}
  for (const [rel, raw] of Object.entries(opts.files)) {
    const buf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw
    manifestFiles[rel] = sha256Hex(buf)
    bundleFiles[rel] = buf.toString('base64')
  }

  const finalBundleFiles = opts.overrideBundleFiles ?? bundleFiles
  const bundleJson = Buffer.from(JSON.stringify({ format: 1, files: finalBundleFiles }), 'utf8')
  const bundleGz = gzipSync(bundleJson)
  const artifactPath = opts.overrideArtifactPath ?? `ui-${opts.version}.bundle.json.gz`

  const manifest: UiHotfixManifest = {
    schema: 1,
    kind: 'ui',
    version: opts.version,
    publishedAt: '2026-12-22T00:00:00.000Z',
    minAppVersion: opts.minAppVersion ?? '0.1.132',
    ...(opts.maxAppVersion ? { maxAppVersion: opts.maxAppVersion } : {}),
    channels: opts.channels ?? ['all'],
    artifact: {
      path: artifactPath,
      sha256: opts.overrideArtifactSha256 ?? sha256Hex(bundleGz),
      size: bundleGz.byteLength,
      uncompressedMaxBytes: opts.uncompressedMaxBytes ?? bundleJson.byteLength
    },
    files: opts.overrideManifestFiles ?? manifestFiles
  }

  const envelope = signManifest(manifest, opts.privateKeyPem, opts.fingerprint)
  return {
    envelope,
    manifestJson: Buffer.from(JSON.stringify(envelope), 'utf8'),
    bundleGz,
    artifactPath
  }
}

function makeMockFetcher(routes: Record<string, Buffer>): UiHotfixFetcher {
  return async (url: string, _headers?: Record<string, string>, maxBytes?: number): Promise<Buffer> => {
    const body = routes[url]
    if (!body) throw new Error(`404 Not Found: ${url}`)
    if (maxBytes !== undefined && body.byteLength > maxBytes) {
      throw new Error(`Exceeded maxBytes: ${body.byteLength} > ${maxBytes}`)
    }
    return body
  }
}

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wzk-ui-hotfix-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('createUiHotfixManager', () => {
  const BASE_URL = 'https://updates.example.com/wzk/'

  it('正常下载、逐文件校验、启动激活并通过 resolveEntry 返回热更入口', async () => {
    const keys = createKeyPair()
    const dir = makeTempDir()
    const fixture = buildSignedUiFixture({
      version: '20261222.1',
      privateKeyPem: keys.privateKeyPem,
      fingerprint: keys.fingerprint,
      channels: ['canary'],
      files: {
        'console/index.html': '<!doctype html><h1>Hotfix Console v1</h1>',
        'feedback/index.html': '<!doctype html><h1>Hotfix Feedback v1</h1>',
        'assets/app.js': 'console.log("hotfix-ui-v1")'
      }
    })

    const fetcher = makeMockFetcher({
      [`${BASE_URL}hotfix/ui-manifest.json`]: fixture.manifestJson,
      [`${BASE_URL}hotfix/${fixture.artifactPath}`]: fixture.bundleGz
    })

    const manager = createUiHotfixManager({
      dir,
      appVersion: '0.1.132',
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'canary',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher
    })

    // 初始为内置版
    expect(manager.getStatus().activeSource).toBe('builtin')
    expect(manager.resolveEntry('console')).toBeNull()

    // check 只暂存，不直接刷新 activeVersion
    const checkRes = await manager.check()
    expect(checkRes.ok).toBe(true)
    expect(checkRes.updated).toBe(true)
    expect(checkRes.action).toBe('staged')
    expect(checkRes.status.activeSource).toBe('builtin')
    expect(checkRes.status.stagedVersion).toBe('20261222.1')
    expect(manager.resolveEntry('console')).toBeNull()

    // 持久化状态文件权限应为 0o600（Windows 不支持 POSIX 权限位）
    const statePath = join(dir, 'hotfix', 'ui-state.json')
    expect(existsSync(statePath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(statePath).mode & 0o777).toBe(0o600)
    }

    // 模拟下次启动早期激活
    const bootRes = manager.activateStagedOnBoot()
    expect(bootRes.activated).toBe(true)
    expect(bootRes.version).toBe('20261222.1')
    expect(bootRes.status.activeSource).toBe('hotfix')
    expect(bootRes.status.activeVersion).toBe('20261222.1')
    expect(bootRes.status.stagedVersion).toBeUndefined()

    const consoleEntry = manager.resolveEntry('console')
    expect(consoleEntry).not.toBeNull()
    expect(consoleEntry?.version).toBe('20261222.1')
    expect(readFileSync(consoleEntry!.file, 'utf8')).toContain('Hotfix Console v1')

    const feedbackEntry = manager.resolveEntry('feedback')
    expect(feedbackEntry?.version).toBe('20261222.1')

    // 未包含的页面与非法入口名自动回落 null
    expect(manager.resolveEntry('recap')).toBeNull()
    expect(manager.resolveEntry('preload')).toBeNull()
    expect(manager.resolveEntry('main')).toBeNull()
    expect(manager.resolveEntry('assets')).toBeNull()
    expect(manager.resolveEntry('../console')).toBeNull()

    manager.markLoadHealthy('20261222.1')
  })

  it('拒绝单文件 SHA-256 被篡改的热更包', async () => {
    const keys = createKeyPair()
    const dir = makeTempDir()
    const realHtml = '<!doctype html><h1>Legit</h1>'
    const tamperedHtml = '<!doctype html><h1>Tampered</h1>'

    const fixture = buildSignedUiFixture({
      version: '20261222.2',
      privateKeyPem: keys.privateKeyPem,
      fingerprint: keys.fingerprint,
      files: { 'console/index.html': realHtml },
      overrideBundleFiles: {
        'console/index.html': Buffer.from(tamperedHtml, 'utf8').toString('base64')
      }
    })

    const manager = createUiHotfixManager({
      dir,
      appVersion: '0.1.132',
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'canary',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher: makeMockFetcher({
        [`${BASE_URL}hotfix/ui-manifest.json`]: fixture.manifestJson,
        [`${BASE_URL}hotfix/${fixture.artifactPath}`]: fixture.bundleGz
      })
    })

    const res = await manager.check()
    expect(res.ok).toBe(false)
    expect(res.action).toBe('rejected')
    expect(res.message).toContain('SHA-256')
    expect(manager.getStatus().stagedVersion).toBeUndefined()
    expect(existsSync(join(dir, 'hotfix', 'ui', '20261222.2'))).toBe(false)
  })

  it('拒绝包内包含签名清单之外的未签名额外文件', async () => {
    const keys = createKeyPair()
    const dir = makeTempDir()
    const html = '<!doctype html><h1>Console</h1>'

    const fixture = buildSignedUiFixture({
      version: '20261222.3',
      privateKeyPem: keys.privateKeyPem,
      fingerprint: keys.fingerprint,
      files: { 'console/index.html': html },
      overrideBundleFiles: {
        'console/index.html': Buffer.from(html, 'utf8').toString('base64'),
        'assets/sneaky.js': Buffer.from('alert(1)', 'utf8').toString('base64')
      }
    })

    const manager = createUiHotfixManager({
      dir,
      appVersion: '0.1.132',
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'canary',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher: makeMockFetcher({
        [`${BASE_URL}hotfix/ui-manifest.json`]: fixture.manifestJson,
        [`${BASE_URL}hotfix/${fixture.artifactPath}`]: fixture.bundleGz
      })
    })

    const res = await manager.check()
    expect(res.ok).toBe(false)
    expect(res.action).toBe('rejected')
    expect(res.message).toContain('未签名文件')
    expect(manager.getStatus().stagedVersion).toBeUndefined()
  })

  it('拒绝 Zip-Slip、preload/page.js、main/index.js 与可执行文件路径', async () => {
    const keys = createKeyPair()
    const dangerousPaths = [
      '../escape/index.html',
      'console/../preload/page.js',
      'preload/page.js',
      'main/index.js',
      'console/evil.sh'
    ]

    for (const badPath of dangerousPaths) {
      const dir = makeTempDir()
      const fixture = buildSignedUiFixture({
        version: '20261222.4',
        privateKeyPem: keys.privateKeyPem,
        fingerprint: keys.fingerprint,
        files: {
          'console/index.html': '<h1>ok</h1>',
          [badPath]: 'evil'
        }
      })

      const manager = createUiHotfixManager({
        dir,
        appVersion: '0.1.132',
        getSource: () => ({ url: BASE_URL }),
        getChannel: () => 'canary',
        isLive: () => false,
        publicKeyPem: keys.publicKeyPem,
        fetcher: makeMockFetcher({
          [`${BASE_URL}hotfix/ui-manifest.json`]: fixture.manifestJson,
          [`${BASE_URL}hotfix/${fixture.artifactPath}`]: fixture.bundleGz
        })
      })

      const res = await manager.check()
      expect(res.ok, `应拒绝路径: ${badPath}`).toBe(false)
      expect(res.action).toBe('rejected')
      expect(manager.getStatus().stagedVersion).toBeUndefined()
    }
  })

  it('拒绝解压后超过 uncompressedMaxBytes 上限的膨胀包（防 gzip 炸弹）', async () => {
    const keys = createKeyPair()
    const dir = makeTempDir()
    const bigAsset = 'A'.repeat(256 * 1024)

    const fixture = buildSignedUiFixture({
      version: '20261222.5',
      privateKeyPem: keys.privateKeyPem,
      fingerprint: keys.fingerprint,
      uncompressedMaxBytes: 4096, // 声明上限远小于实际解压大小
      files: {
        'console/index.html': '<h1>ok</h1>',
        'assets/big.js': bigAsset
      }
    })

    const manager = createUiHotfixManager({
      dir,
      appVersion: '0.1.132',
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'canary',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher: makeMockFetcher({
        [`${BASE_URL}hotfix/ui-manifest.json`]: fixture.manifestJson,
        [`${BASE_URL}hotfix/${fixture.artifactPath}`]: fixture.bundleGz
      })
    })

    const res = await manager.check()
    expect(res.ok).toBe(false)
    expect(res.action).toBe('rejected')
    expect(res.message).toContain('解压失败')
    expect(manager.getStatus().stagedVersion).toBeUndefined()
  })

  it('白屏熔断 reportLoadFailure 立即拉黑并回落内置版，且拉黑版本不再重复安装', async () => {
    const keys = createKeyPair()
    const dir = makeTempDir()
    const fixture = buildSignedUiFixture({
      version: '20261222.6',
      privateKeyPem: keys.privateKeyPem,
      fingerprint: keys.fingerprint,
      files: { 'console/index.html': '<h1>broken white screen</h1>' }
    })

    const fetcher = makeMockFetcher({
      [`${BASE_URL}hotfix/ui-manifest.json`]: fixture.manifestJson,
      [`${BASE_URL}hotfix/${fixture.artifactPath}`]: fixture.bundleGz
    })

    const createMgr = () =>
      createUiHotfixManager({
        dir,
        appVersion: '0.1.132',
        getSource: () => ({ url: BASE_URL }),
        getChannel: () => 'canary',
        isLive: () => false,
        publicKeyPem: keys.publicKeyPem,
        fetcher
      })

    const mgr1 = createMgr()
    expect((await mgr1.check()).ok).toBe(true)
    expect(mgr1.activateStagedOnBoot().activated).toBe(true)
    expect(mgr1.resolveEntry('console')?.version).toBe('20261222.6')

    // 白屏熔断触发
    const fuse = mgr1.reportLoadFailure('20261222.6', 'did-fail-load ERR_FAILED')
    expect(fuse.blacklisted).toBe(true)
    expect(fuse.status.activeSource).toBe('builtin')
    expect(fuse.status.activeVersion).toBe('0.1.132')
    expect(fuse.status.blacklistedCount).toBe(1)

    // 立刻回落内置版
    expect(mgr1.resolveEntry('console')).toBeNull()

    // 再次检查同一个被拉黑版本，必须拒绝重复安装
    const retryCheck = await mgr1.check()
    expect(retryCheck.ok).toBe(false)
    expect(retryCheck.action).toBe('rejected')
    expect(retryCheck.message).toContain('拉黑')
    expect(mgr1.getStatus().stagedVersion).toBeUndefined()

    // 重启后持久化黑名单仍生效
    const mgr2 = createMgr()
    expect(mgr2.getStatus().activeSource).toBe('builtin')
    expect(mgr2.getStatus().blacklistedCount).toBe(1)
    expect(mgr2.resolveEntry('console')).toBeNull()
  })

  it('远端 rollbackToBuiltIn 清单在非直播立刻切回内置，直播中登记 pendingRollback 不打断', async () => {
    const keys = createKeyPair()
    const dir = makeTempDir()
    let live = false

    const v1 = buildSignedUiFixture({
      version: '20261222.7',
      privateKeyPem: keys.privateKeyPem,
      fingerprint: keys.fingerprint,
      files: { 'console/index.html': '<h1>v7</h1>' }
    })

    const rollbackManifest: UiHotfixManifest = {
      schema: 1,
      kind: 'ui',
      version: '20261222.8',
      publishedAt: '2026-12-22T01:00:00.000Z',
      minAppVersion: '0.1.132',
      channels: ['all'],
      rollbackToBuiltIn: true,
      note: '紧急回滚'
    }
    const rollbackEnv = signManifest(rollbackManifest, keys.privateKeyPem, keys.fingerprint)
    const routes: Record<string, Buffer> = {
      [`${BASE_URL}hotfix/ui-manifest.json`]: v1.manifestJson,
      [`${BASE_URL}hotfix/${v1.artifactPath}`]: v1.bundleGz
    }

    const manager = createUiHotfixManager({
      dir,
      appVersion: '0.1.132',
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'stable',
      isLive: () => live,
      publicKeyPem: keys.publicKeyPem,
      fetcher: makeMockFetcher(routes)
    })

    // 先装好并激活 v7
    await manager.check()
    expect(manager.apply().applied).toBe(true)
    expect(manager.resolveEntry('console')?.version).toBe('20261222.7')

    // 切换远端清单为 rollbackToBuiltIn，并在直播中检查
    live = true
    routes[`${BASE_URL}hotfix/ui-manifest.json`] = Buffer.from(JSON.stringify(rollbackEnv), 'utf8')
    const liveRollback = await manager.check()
    expect(liveRollback.ok).toBe(true)
    expect(liveRollback.action).toBe('pending-rollback')
    // 直播中保持当前页面不切换
    expect(manager.getStatus().activeSource).toBe('hotfix')
    expect(manager.resolveEntry('console')?.version).toBe('20261222.7')

    // 下次启动时（或非直播时）自动完成回滚
    live = false
    const bootRes = manager.activateStagedOnBoot()
    expect(bootRes.rolledBack).toBe(true)
    expect(bootRes.status.activeSource).toBe('builtin')
    expect(manager.resolveEntry('console')).toBeNull()

    // 若非直播时直接收到 rollbackToBuiltIn，立即生效
    routes[`${BASE_URL}hotfix/ui-manifest.json`] = v1.manifestJson
    await manager.check()
    expect(manager.apply().applied).toBe(true)
    expect(manager.getStatus().activeSource).toBe('hotfix')

    routes[`${BASE_URL}hotfix/ui-manifest.json`] = Buffer.from(JSON.stringify(rollbackEnv), 'utf8')
    const immediateRollback = await manager.check()
    expect(immediateRollback.ok).toBe(true)
    expect(immediateRollback.action).toBe('rollback')
    expect(manager.getStatus().activeSource).toBe('builtin')
    expect(manager.resolveEntry('console')).toBeNull()
  })

  it('直播中拒绝 apply，下播后可正常 apply；直播中手动 rollback 标记 deferred 不中断', async () => {
    const keys = createKeyPair()
    const dir = makeTempDir()
    let live = true

    const v1 = buildSignedUiFixture({
      version: '20261222.9',
      privateKeyPem: keys.privateKeyPem,
      fingerprint: keys.fingerprint,
      files: { 'console/index.html': '<h1>v9</h1>' }
    })

    const manager = createUiHotfixManager({
      dir,
      appVersion: '0.1.132',
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'canary',
      isLive: () => live,
      publicKeyPem: keys.publicKeyPem,
      fetcher: makeMockFetcher({
        [`${BASE_URL}hotfix/ui-manifest.json`]: v1.manifestJson,
        [`${BASE_URL}hotfix/${v1.artifactPath}`]: v1.bundleGz
      })
    })

    // 直播中允许后台暂存，但不刷新
    const checkRes = await manager.check()
    expect(checkRes.ok).toBe(true)
    expect(checkRes.action).toBe('staged')
    expect(manager.getStatus().activeSource).toBe('builtin')

    // 直播中拒绝 apply
    const denied = manager.apply()
    expect(denied.ok).toBe(false)
    expect(denied.applied).toBe(false)
    expect(denied.message).toContain('直播进行中')
    expect(manager.getStatus().activeSource).toBe('builtin')

    // 下播后 apply 成功
    live = false
    const applied = manager.apply()
    expect(applied.ok).toBe(true)
    expect(applied.applied).toBe(true)
    expect(applied.version).toBe('20261222.9')
    expect(manager.resolveEntry('console')?.version).toBe('20261222.9')

    // 再次开播后调用 rollback：写磁盘清除状态，返回 deferred=true 提示下播/重启生效
    live = true
    const rb = manager.rollback()
    expect(rb.ok).toBe(true)
    expect(rb.deferred).toBe(true)
    expect(manager.getStatus().activeSource).toBe('builtin')
  })

  it('启动复验可拦截磁盘被篡改或被注入符号链接的暂存版本', async () => {
    const keys = createKeyPair()
    const dir = makeTempDir()
    const v1 = buildSignedUiFixture({
      version: '20261222.10',
      privateKeyPem: keys.privateKeyPem,
      fingerprint: keys.fingerprint,
      files: { 'console/index.html': '<h1>clean</h1>' }
    })

    const manager = createUiHotfixManager({
      dir,
      appVersion: '0.1.132',
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'all',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher: makeMockFetcher({
        [`${BASE_URL}hotfix/ui-manifest.json`]: v1.manifestJson,
        [`${BASE_URL}hotfix/${v1.artifactPath}`]: v1.bundleGz
      })
    })

    expect((await manager.check()).ok).toBe(true)

    // 模拟磁盘落盘后被注入符号链接
    const outsideFile = join(dir, 'secret.txt')
    writeFileSync(outsideFile, 'top-secret', 'utf8')
    const stagedDir = join(dir, 'hotfix', 'ui', '20261222.10')
    mkdirSync(join(stagedDir, 'assets'), { recursive: true })
    symlinkSync(outsideFile, join(stagedDir, 'assets', 'leak.js'))

    const bootRes = manager.activateStagedOnBoot()
    expect(bootRes.activated).toBe(false)
    expect(bootRes.reason).toContain('符号链接')
    expect(manager.getStatus().activeSource).toBe('builtin')
    expect(manager.resolveEntry('console')).toBeNull()
  })

  it('未命中灰度分组、客户端版本不兼容或升级超限时不会错误加载热更', async () => {
    const keys = createKeyPair()
    const dir = makeTempDir()
    const fixture = buildSignedUiFixture({
      version: '20261222.11',
      privateKeyPem: keys.privateKeyPem,
      fingerprint: keys.fingerprint,
      minAppVersion: '0.1.132',
      maxAppVersion: '0.1.135',
      channels: ['canary'],
      files: { 'console/index.html': '<h1>v11</h1>' }
    })

    const fetcher = makeMockFetcher({
      [`${BASE_URL}hotfix/ui-manifest.json`]: fixture.manifestJson,
      [`${BASE_URL}hotfix/${fixture.artifactPath}`]: fixture.bundleGz
    })

    // 分组不匹配 -> noop
    const wrongChannelMgr = createUiHotfixManager({
      dir,
      appVersion: '0.1.132',
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'stable',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher
    })
    const chRes = await wrongChannelMgr.check()
    expect(chRes.ok).toBe(true)
    expect(chRes.action).toBe('noop')
    expect(wrongChannelMgr.getStatus().stagedVersion).toBeUndefined()

    // 命中分组并激活
    const okMgr = createUiHotfixManager({
      dir,
      appVersion: '0.1.135',
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'canary',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher
    })
    expect((await okMgr.check()).action).toBe('staged')
    expect(okMgr.activateStagedOnBoot().activated).toBe(true)
    expect(okMgr.resolveEntry('console')?.version).toBe('20261222.11')

    // 客户端升级到 0.1.140（超过 maxAppVersion=0.1.135），重启自检应自动回落内置版
    const upgradedMgr = createUiHotfixManager({
      dir,
      appVersion: '0.1.140',
      getSource: () => ({ url: BASE_URL }),
      getChannel: () => 'canary',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher
    })
    const bootAfterUpgrade = upgradedMgr.activateStagedOnBoot()
    expect(bootAfterUpgrade.activated).toBe(false)
    expect(bootAfterUpgrade.status.activeSource).toBe('builtin')
    expect(bootAfterUpgrade.status.activeVersion).toBe('0.1.140')
    expect(upgradedMgr.resolveEntry('console')).toBeNull()
  })

  it('默认拉取器拒绝非 HTTPS 明文热更新地址', async () => {
    const dir = makeTempDir()
    const manager = createUiHotfixManager({
      dir,
      appVersion: '0.1.132',
      getSource: () => ({ url: 'http://insecure.example.com/wzk/' }),
      getChannel: () => 'canary',
      isLive: () => false
    })
    const res = await manager.check()
    expect(res.ok).toBe(false)
    expect(res.action).toBe('rejected')
    expect(res.message).toContain('HTTPS')
  })
})
