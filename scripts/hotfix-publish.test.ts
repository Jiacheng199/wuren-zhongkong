import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RulesHotfixManifest, UiHotfixManifest } from '@shared/hotfix'
import {
  canonicalJson as tsCanonicalJson,
  isAppVersionCompatible,
  isSafeArtifactPath,
  isValidSha256,
  matchesChannel,
  publicKeyFingerprint,
  sha256Hex,
  verifySignedEnvelope
} from '../src/main/hotfix/crypto'
import { BAIYING_RULES_DRAFT } from '../src/main/executor'
import { createRulesHotfixManager } from '../src/main/hotfix/rulesHotfix'
import { createUiHotfixManager } from '../src/main/hotfix/uiHotfix'
import {
  buildRulesHotfix,
  buildUiHotfix,
  canonicalJson as mjsCanonicalJson,
  parseCliArgs
} from './hotfix-publish.mjs'

function createKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  return {
    publicKeyPem,
    privateKeyPem,
    fingerprint: publicKeyFingerprint(publicKeyPem)
  }
}

const tempDirs: string[] = []
function makeTempDir(prefix = 'wzk-publish-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('scripts/hotfix-publish.mjs', () => {
  it('canonicalJson 与 src/main/hotfix/crypto.ts 字节级 100% 一致', () => {
    const sample = {
      z: 1,
      a: { d: true, b: [3, { y: '中文', x: null }, undefined] },
      m: undefined,
      channels: ['canary', 'shop-2']
    }
    expect(mjsCanonicalJson(sample)).toBe(tsCanonicalJson(sample))
  })

  it('buildUiHotfix 生成的确定性包可直接通过 verifySignedEnvelope + createUiHotfixManager 全流程加载', async () => {
    const keys = createKeyPair()
    const rendererDir = makeTempDir('wzk-renderer-')
    const outDir1 = makeTempDir('wzk-out1-')
    const outDir2 = makeTempDir('wzk-out2-')
    const appDataDir = makeTempDir('wzk-appdata-')

    mkdirSync(join(rendererDir, 'console'), { recursive: true })
    mkdirSync(join(rendererDir, 'feedback'), { recursive: true })
    mkdirSync(join(rendererDir, 'assets'), { recursive: true })
    writeFileSync(join(rendererDir, 'console', 'index.html'), '<!doctype html><title>Console Hotfix</title>', 'utf8')
    writeFileSync(join(rendererDir, 'feedback', 'index.html'), '<!doctype html><title>Feedback Hotfix</title>', 'utf8')
    writeFileSync(join(rendererDir, 'assets', 'main.js'), 'export const version = "20261222.1";\n', 'utf8')

    const commonOpts = {
      version: '20261222.1',
      minAppVersion: '0.1.132',
      maxAppVersion: '0.1.150',
      channels: ['canary', 'shop-2'],
      privateKeyPem: keys.privateKeyPem,
      rendererDir,
      publishedAt: '2026-12-22T02:00:00.000Z',
      note: '修复控制台按钮文案'
    }

    const r1 = buildUiHotfix({ ...commonOpts, outDir: outDir1 })
    const r2 = buildUiHotfix({ ...commonOpts, outDir: outDir2 })

    expect(r1.artifactPath).not.toBeNull()
    expect(r2.artifactPath).not.toBeNull()

    // 确定性构建校验：同一输入两次打包的 gzip 包与签名清单字节完全一致
    const gz1 = readFileSync(r1.artifactPath!)
    const gz2 = readFileSync(r2.artifactPath!)
    expect(gz1.equals(gz2)).toBe(true)
    expect(readFileSync(r1.manifestPath, 'utf8')).toBe(readFileSync(r2.manifestPath, 'utf8'))

    // 1. 直接通过 crypto.ts verifySignedEnvelope 验签
    const manifestBuf = readFileSync(r1.manifestPath)
    const verified = verifySignedEnvelope<UiHotfixManifest>(JSON.parse(manifestBuf.toString('utf8')), 'ui', keys.publicKeyPem)
    expect(verified.ok).toBe(true)
    if (!verified.ok) return
    expect(verified.manifest.version).toBe('20261222.1')
    expect(verified.manifest.channels).toEqual(['canary', 'shop-2'])
    expect(verified.manifest.artifact?.path).toBe('ui-20261222.1.bundle.json.gz')
    expect(r1.envelope.keyFingerprint).toBe(keys.fingerprint)

    // 2. 端到端喂给 createUiHotfixManager 完成下载、解压、校验、激活与入口解析
    const baseUrl = 'https://oss.example.com/wzk/'
    const routes: Record<string, Buffer> = {
      [`${baseUrl}hotfix/ui-manifest.json`]: manifestBuf,
      [`${baseUrl}hotfix/${verified.manifest.artifact!.path}`]: gz1
    }

    const manager = createUiHotfixManager({
      dir: appDataDir,
      appVersion: '0.1.135',
      getSource: () => ({ url: baseUrl }),
      getChannel: () => 'shop-2',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher: async (url) => {
        const buf = routes[url]
        if (!buf) throw new Error(`404: ${url}`)
        return buf
      }
    })

    const checkRes = await manager.check()
    expect(checkRes.ok).toBe(true)
    expect(checkRes.action).toBe('staged')

    const bootRes = manager.activateStagedOnBoot()
    expect(bootRes.activated).toBe(true)
    expect(bootRes.version).toBe('20261222.1')

    const consoleEntry = manager.resolveEntry('console')
    expect(consoleEntry?.version).toBe('20261222.1')
    expect(readFileSync(consoleEntry!.file, 'utf8')).toContain('Console Hotfix')

    // 3. 用 buildUiHotfix({ rollback: true }) 签发回滚清单并驱动 manager 切回内置版
    const rollbackOut = makeTempDir('wzk-ui-rb-')
    const rb = buildUiHotfix({
      version: '20261222.2',
      minAppVersion: '0.1.132',
      channels: ['all'],
      rollback: true,
      privateKeyPem: keys.privateKeyPem,
      outDir: rollbackOut,
      note: '一键回滚'
    })
    expect(rb.artifactPath).toBeNull()
    const rbManifestBuf = readFileSync(rb.manifestPath)
    const rbVerified = verifySignedEnvelope<UiHotfixManifest>(JSON.parse(rbManifestBuf.toString('utf8')), 'ui', keys.publicKeyPem)
    expect(rbVerified.ok).toBe(true)
    if (rbVerified.ok) {
      expect(rbVerified.manifest.rollbackToBuiltIn).toBe(true)
    }

    routes[`${baseUrl}hotfix/ui-manifest.json`] = rbManifestBuf
    const rbCheck = await manager.check()
    expect(rbCheck.ok).toBe(true)
    expect(rbCheck.action).toBe('rollback')
    expect(manager.getStatus().activeSource).toBe('builtin')
    expect(manager.resolveEntry('console')).toBeNull()
  })

  it('buildUiHotfix 严禁打包 preload/、main/、可执行文件或符号链接', () => {
    const keys = createKeyPair()

    // 1. preload/page.js 拒绝
    const dirPreload = makeTempDir('wzk-bad-preload-')
    mkdirSync(join(dirPreload, 'console'), { recursive: true })
    mkdirSync(join(dirPreload, 'preload'), { recursive: true })
    writeFileSync(join(dirPreload, 'console', 'index.html'), '<h1>ok</h1>')
    writeFileSync(join(dirPreload, 'preload', 'page.js'), 'evil()')
    expect(() =>
      buildUiHotfix({
        version: '20261222.1',
        minAppVersion: '0.1.132',
        privateKeyPem: keys.privateKeyPem,
        rendererDir: dirPreload,
        outDir: makeTempDir()
      })
    ).toThrow(/禁止打包/)

    // 2. 符号链接拒绝
    const dirSymlink = makeTempDir('wzk-bad-sym-')
    mkdirSync(join(dirSymlink, 'console'), { recursive: true })
    writeFileSync(join(dirSymlink, 'console', 'index.html'), '<h1>ok</h1>')
    const outside = join(makeTempDir(), 'secret.js')
    writeFileSync(outside, 'secret')
    symlinkSync(outside, join(dirSymlink, 'console', 'link.js'))
    expect(() =>
      buildUiHotfix({
        version: '20261222.1',
        minAppVersion: '0.1.132',
        privateKeyPem: keys.privateKeyPem,
        rendererDir: dirSymlink,
        outDir: makeTempDir()
      })
    ).toThrow(/符号链接/)

    // 3. 可执行文件拒绝
    const dirExec = makeTempDir('wzk-bad-exec-')
    mkdirSync(join(dirExec, 'console'), { recursive: true })
    writeFileSync(join(dirExec, 'console', 'index.html'), '<h1>ok</h1>')
    writeFileSync(join(dirExec, 'console', 'run.sh'), '#!/bin/sh\necho hi')
    expect(() =>
      buildUiHotfix({
        version: '20261222.1',
        minAppVersion: '0.1.132',
        privateKeyPem: keys.privateKeyPem,
        rendererDir: dirExec,
        outDir: makeTempDir()
      })
    ).toThrow(/禁止打包/)
  })

  it('buildRulesHotfix（含正常模式与 rollback 模式）生成的产物可直接通过 createRulesHotfixManager 全流程加载与回滚', async () => {
    const keys = createKeyPair()
    const rulesDir = makeTempDir('wzk-rules-in-')
    const outDir = makeTempDir('wzk-rules-out-')
    const appDataDir = makeTempDir('wzk-rules-appdata-')
    const rulesFile = join(rulesDir, 'baiying-rules.json')

    const rulesPayload = {
      ...BAIYING_RULES_DRAFT,
      version: '20261222.1'
    }
    writeFileSync(rulesFile, JSON.stringify(rulesPayload, null, 2), 'utf8')

    const res = buildRulesHotfix({
      version: '20261222.1',
      minAppVersion: '0.1.132',
      maxAppVersion: '0.2.0',
      channels: ['canary'],
      privateKeyPem: keys.privateKeyPem,
      rulesFile,
      outDir,
      note: '适配百应按钮改版'
    })

    expect(existsSync(res.manifestPath)).toBe(true)
    expect(res.artifactPath && existsSync(res.artifactPath)).toBe(true)

    const manifestBuf = readFileSync(res.manifestPath)
    const env = JSON.parse(manifestBuf.toString('utf8'))
    const verified = verifySignedEnvelope<RulesHotfixManifest>(env, 'rules', keys.publicKeyPem)
    expect(verified.ok).toBe(true)
    if (!verified.ok) return

    const manifest = verified.manifest
    expect(isAppVersionCompatible('0.1.132', manifest.minAppVersion, manifest.maxAppVersion)).toBe(true)
    expect(matchesChannel(manifest.channels, 'canary')).toBe(true)
    expect(matchesChannel(manifest.channels, 'stable')).toBe(false)
    expect(manifest.artifact).toBeDefined()
    expect(isSafeArtifactPath(manifest.artifact!.path)).toBe(true)
    expect(isValidSha256(manifest.artifact!.sha256)).toBe(true)

    const artifactBytes = readFileSync(res.artifactPath!)
    expect(artifactBytes.byteLength).toBe(manifest.artifact!.size)
    expect(sha256Hex(artifactBytes)).toBe(manifest.artifact!.sha256)
    expect(JSON.parse(artifactBytes.toString('utf8'))).toEqual(rulesPayload)

    // 直接喂给 createRulesHotfixManager 校验拉取、验签、规则白名单与应用
    const baseUrl = 'https://oss.example.com/wzk/'
    const routes: Record<string, Buffer> = {
      [`${baseUrl}hotfix/rules-manifest.json`]: manifestBuf,
      [`${baseUrl}hotfix/${manifest.artifact!.path}`]: artifactBytes
    }
    const rulesMgr = createRulesHotfixManager({
      dir: appDataDir,
      appVersion: '0.1.135',
      builtinRules: BAIYING_RULES_DRAFT,
      getSource: () => ({ url: baseUrl }),
      getChannel: () => 'canary',
      isLive: () => false,
      publicKeyPem: keys.publicKeyPem,
      fetcher: async (url) => {
        const b = routes[url]
        if (!b) throw new Error(`404: ${url}`)
        return b
      }
    })
    rulesMgr.loadInitialRules()
    const checkRes = await rulesMgr.check()
    expect(checkRes.ok).toBe(true)
    expect(checkRes.changed).toBe(true)
    expect(rulesMgr.getStatus().activeSource).toBe('hotfix')
    expect(rulesMgr.getActiveRules().version).toBe('20261222.1')

    // Rollback 模式并喂给 rulesMgr 验证回退内置
    const rbOut = makeTempDir('wzk-rules-rb-')
    const rbRes = buildRulesHotfix({
      version: '20261222.2',
      minAppVersion: '0.1.132',
      channels: ['all'],
      rollback: true,
      privateKeyPem: keys.privateKeyPem,
      outDir: rbOut
    })
    expect(rbRes.artifactPath).toBeNull()
    const rbManifestBuf = readFileSync(rbRes.manifestPath)
    const rbVerified = verifySignedEnvelope<RulesHotfixManifest>(
      JSON.parse(rbManifestBuf.toString('utf8')),
      'rules',
      keys.publicKeyPem
    )
    expect(rbVerified.ok).toBe(true)
    if (rbVerified.ok) {
      expect(rbVerified.manifest.rollbackToBuiltIn).toBe(true)
      expect(rbVerified.manifest.artifact).toBeUndefined()
    }
    routes[`${baseUrl}hotfix/rules-manifest.json`] = rbManifestBuf
    const rbCheck = await rulesMgr.check()
    expect(rbCheck.ok).toBe(true)
    expect(rbCheck.changed).toBe(true)
    expect(rulesMgr.getStatus().activeSource).toBe('builtin')
  })

  it('CLI 命令行模式正常签发且绝不输出任何私钥内容', () => {
    const keys = createKeyPair()
    const work = makeTempDir('wzk-cli-')
    const keyFile = join(work, 'ed25519-private.pem')
    const rendererDir = join(work, 'renderer')
    const outDir = join(work, 'out')

    writeFileSync(keyFile, keys.privateKeyPem, { encoding: 'utf8', mode: 0o600 })
    mkdirSync(join(rendererDir, 'console'), { recursive: true })
    writeFileSync(join(rendererDir, 'console', 'index.html'), '<!doctype html><h1>CLI UI</h1>', 'utf8')

    const scriptPath = resolve(__dirname, 'hotfix-publish.mjs')
    const stdout = execFileSync(
      process.execPath,
      [
        scriptPath,
        '--kind',
        'ui',
        '--version',
        '20261222.99',
        '--min-app',
        '0.1.132',
        '--channels',
        'canary,shop-2',
        '--key',
        keyFile,
        '--renderer-dir',
        rendererDir,
        '--out-dir',
        outDir,
        '--note',
        'CLI 端到端测试'
      ],
      { encoding: 'utf8' }
    )

    // 严禁打印私钥内容
    const keyBodyLine = keys.privateKeyPem
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('-----'))!
    expect(stdout).not.toContain('PRIVATE KEY')
    expect(stdout).not.toContain(keyBodyLine)
    expect(stdout).toContain(keys.fingerprint)

    const manifestPath = join(outDir, 'ui-manifest.json')
    const bundlePath = join(outDir, 'ui-20261222.99.bundle.json.gz')
    expect(existsSync(manifestPath)).toBe(true)
    expect(existsSync(bundlePath)).toBe(true)

    const verified = verifySignedEnvelope<UiHotfixManifest>(
      JSON.parse(readFileSync(manifestPath, 'utf8')),
      'ui',
      keys.publicKeyPem
    )
    expect(verified.ok).toBe(true)

    // 校验 parseCliArgs 默认值
    const parsed = parseCliArgs(['--kind', 'ui', '--version', '1.0', '--min-app', '0.1.132'])
    expect(parsed.channels).toEqual(['canary'])
    expect(parsed.rendererDir).toBe('out/renderer')
    expect(parsed.rollback).toBe(false)
  })
})
