import { generateKeyPairSync } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  HOTFIX_PUBLIC_KEY_FINGERPRINT,
  HOTFIX_PUBLIC_KEY_PEM,
  type RulesHotfixManifest,
  type UiHotfixManifest
} from '@shared/hotfix'
import {
  canonicalJson,
  compareSemver,
  isAppVersionCompatible,
  isSafeArtifactPath,
  isSafeUiRelativePath,
  isValidSha256,
  matchesChannel,
  publicKeyFingerprint,
  safeGunzip,
  sanitizeChannel,
  sha256Hex,
  signManifest,
  verifySignedEnvelope
} from './crypto'

function makeTestKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const fingerprint = publicKeyFingerprint(publicKeyPem)
  return { publicKeyPem, privateKeyPem, fingerprint }
}

function makeRulesManifest(overrides: Partial<RulesHotfixManifest> = {}): RulesHotfixManifest {
  return {
    schema: 1,
    kind: 'rules',
    version: 'rules-20261221-1',
    publishedAt: '2026-12-21T16:00:00Z',
    minAppVersion: '0.1.0',
    maxAppVersion: '0.9.9',
    channels: ['all'],
    artifact: {
      path: 'rules/baiying-5.json',
      sha256: 'a'.repeat(64),
      size: 1024
    },
    ...overrides
  }
}

describe('hotfix crypto primitives', () => {
  it('canonicalJson produces deterministic sorted output regardless of key order', () => {
    const a = { z: 1, a: { d: 4, c: [3, { y: 2, x: 1 }], u: undefined }, b: 'ok' }
    const b = { b: 'ok', a: { c: [3, { x: 1, y: 2 }], d: 4 }, z: 1 }
    expect(canonicalJson(a)).toBe(canonicalJson(b))
    expect(canonicalJson(a)).toBe('{"a":{"c":[3,{"x":1,"y":2}],"d":4},"b":"ok","z":1}')
    expect(canonicalJson(null)).toBe('null')
  })

  it('computes sha256Hex and matches built-in public key fingerprint', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(publicKeyFingerprint(HOTFIX_PUBLIC_KEY_PEM)).toBe(HOTFIX_PUBLIC_KEY_FINGERPRINT)
    expect(publicKeyFingerprint(`\n  ${HOTFIX_PUBLIC_KEY_PEM}  \n`)).toBe(HOTFIX_PUBLIC_KEY_FINGERPRINT)
  })

  it('signs and verifies valid rules and ui manifests', () => {
    const keys = makeTestKeyPair()
    const rulesManifest = makeRulesManifest()
    const rulesEnv = signManifest(rulesManifest, keys.privateKeyPem, keys.fingerprint)
    const verifiedRules = verifySignedEnvelope<RulesHotfixManifest>(rulesEnv, 'rules', keys.publicKeyPem)
    expect(verifiedRules.ok).toBe(true)
    if (verifiedRules.ok) {
      expect(verifiedRules.manifest.version).toBe(rulesManifest.version)
    }

    const uiManifest: UiHotfixManifest = {
      schema: 1,
      kind: 'ui',
      version: 'ui-20261221-1',
      publishedAt: '2026-12-21T16:00:00Z',
      minAppVersion: '0.1.0',
      channels: ['canary'],
      artifact: { path: 'ui/ui-1.tar.gz', sha256: 'b'.repeat(64), size: 2048 },
      files: { 'console/index.html': 'c'.repeat(64) }
    }
    const uiEnv = signManifest(uiManifest, keys.privateKeyPem, keys.fingerprint)
    const verifiedUi = verifySignedEnvelope<UiHotfixManifest>(uiEnv, 'ui', keys.publicKeyPem)
    expect(verifiedUi.ok).toBe(true)
  })

  it('rejects tampered fields, wrong public key, wrong signature length, and wrong kind', () => {
    const keys = makeTestKeyPair()
    const otherKeys = makeTestKeyPair()
    const manifest = makeRulesManifest()
    const env = signManifest(manifest, keys.privateKeyPem, keys.fingerprint)

    // 1. 篡改任意字段
    const tampered = {
      ...env,
      manifest: { ...env.manifest, channels: ['canary'] }
    }
    const rTampered = verifySignedEnvelope<RulesHotfixManifest>(tampered, 'rules', keys.publicKeyPem)
    expect(rTampered.ok).toBe(false)

    // 2. 换另一把公钥验签（指纹不匹配）
    const rWrongKey = verifySignedEnvelope<RulesHotfixManifest>(env, 'rules', otherKeys.publicKeyPem)
    expect(rWrongKey.ok).toBe(false)

    // 3. 伪造指纹匹配另一把公钥，但签名仍属于原私钥
    const forgedFp = { ...env, keyFingerprint: otherKeys.fingerprint }
    const rForgedFp = verifySignedEnvelope<RulesHotfixManifest>(forgedFp, 'rules', otherKeys.publicKeyPem)
    expect(rForgedFp.ok).toBe(false)

    // 4. 错误签名长度
    const shortSig = { ...env, signature: Buffer.alloc(32, 1).toString('base64') }
    const rShortSig = verifySignedEnvelope<RulesHotfixManifest>(shortSig, 'rules', keys.publicKeyPem)
    expect(rShortSig.ok).toBe(false)
    if (!rShortSig.ok) expect(rShortSig.reason).toContain('长度')

    // 5. 错误 kind
    const rWrongKind = verifySignedEnvelope<UiHotfixManifest>(env, 'ui', keys.publicKeyPem)
    expect(rWrongKind.ok).toBe(false)

    // 6. 非法信封或非法字段
    expect(verifySignedEnvelope(null, 'rules', keys.publicKeyPem).ok).toBe(false)
    expect(verifySignedEnvelope([], 'rules', keys.publicKeyPem).ok).toBe(false)
    expect(
      verifySignedEnvelope(
        signManifest(makeRulesManifest({ channels: [] }), keys.privateKeyPem, keys.fingerprint),
        'rules',
        keys.publicKeyPem
      ).ok
    ).toBe(false)
    expect(
      verifySignedEnvelope(
        signManifest(makeRulesManifest({ version: '../bad' }), keys.privateKeyPem, keys.fingerprint),
        'rules',
        keys.publicKeyPem
      ).ok
    ).toBe(false)
  })

  it('compares semver and checks app version compatibility ranges', () => {
    expect(compareSemver('0.1.0', '0.1.0')).toBe(0)
    expect(compareSemver('0.10.0', '0.2.0')).toBeGreaterThan(0)
    expect(compareSemver('0.1.9', '0.2.0')).toBeLessThan(0)
    expect(Number.isNaN(compareSemver('0.1', '0.1.0'))).toBe(true)

    expect(isAppVersionCompatible('0.1.0', '0.1.0', '0.2.0')).toBe(true)
    expect(isAppVersionCompatible('0.2.0', '0.1.0', '0.2.0')).toBe(true)
    expect(isAppVersionCompatible('0.0.9', '0.1.0', '0.2.0')).toBe(false)
    expect(isAppVersionCompatible('0.2.1', '0.1.0', '0.2.0')).toBe(false)
    expect(isAppVersionCompatible('1.5.0', '0.1.0')).toBe(true)
    expect(isAppVersionCompatible('bad-ver', '0.1.0')).toBe(false)
  })

  it('sanitizes channels and matches canary/all rules', () => {
    expect(sanitizeChannel('  canary  ')).toBe('canary')
    expect(sanitizeChannel('shop-2_vip')).toBe('shop-2_vip')
    expect(sanitizeChannel('')).toBe('stable')
    expect(sanitizeChannel('../evil')).toBe('stable')
    expect(sanitizeChannel('a'.repeat(33))).toBe('stable')
    expect(sanitizeChannel(123)).toBe('stable')

    expect(matchesChannel(['all'], 'stable')).toBe(true)
    expect(matchesChannel(['all'], 'shop-99')).toBe(true)
    expect(matchesChannel(['canary', 'shop-2'], 'shop-2')).toBe(true)
    expect(matchesChannel(['canary', 'shop-2'], 'stable')).toBe(false)
  })

  it('validates sha256 strings and safe artifact paths', () => {
    expect(isValidSha256('0123456789abcdef'.repeat(4))).toBe(true)
    expect(isValidSha256('0123456789ABCDEF'.repeat(4))).toBe(true)
    expect(isValidSha256('012345')).toBe(false)
    expect(isValidSha256('g'.repeat(64))).toBe(false)
    expect(isValidSha256(null)).toBe(false)

    expect(isSafeArtifactPath('rules/baiying-5.json')).toBe(true)
    expect(isSafeArtifactPath('ui/v1.2.3/bundle.tar.gz')).toBe(true)
    expect(isSafeArtifactPath('/etc/passwd')).toBe(false)
    expect(isSafeArtifactPath('rules/../secret.json')).toBe(false)
    expect(isSafeArtifactPath('rules\\baiying.json')).toBe(false)
    expect(isSafeArtifactPath('rules/a.json?token=1')).toBe(false)
    expect(isSafeArtifactPath('rules/a.json#frag')).toBe(false)
    expect(isSafeArtifactPath('https://evil.com/a.json')).toBe(false)
    expect(isSafeArtifactPath('')).toBe(false)
  })

  it('enforces UI relative path whitelist and blocks preload/main/traversal/executables', () => {
    expect(isSafeUiRelativePath('console/index.html')).toBe(true)
    expect(isSafeUiRelativePath('assets/main-abc123.js')).toBe(true)
    expect(isSafeUiRelativePath('assets/style.css')).toBe(true)
    expect(isSafeUiRelativePath('webTabs/index.html')).toBe(true)
    expect(isSafeUiRelativePath('media-config/icon.svg')).toBe(true)
    expect(isSafeUiRelativePath('assets/font.woff2')).toBe(true)

    expect(isSafeUiRelativePath('preload/page.js')).toBe(false)
    expect(isSafeUiRelativePath('main/index.js')).toBe(false)
    expect(isSafeUiRelativePath('../console/index.html')).toBe(false)
    expect(isSafeUiRelativePath('console/../preload/page.js')).toBe(false)
    expect(isSafeUiRelativePath('console/malware.exe')).toBe(false)
    expect(isSafeUiRelativePath('assets/payload.dll')).toBe(false)
    expect(isSafeUiRelativePath('index.html')).toBe(false)
    expect(isSafeUiRelativePath('/console/index.html')).toBe(false)
    expect(isSafeUiRelativePath('console\\index.html')).toBe(false)
  })

  it('decompresses normal gzip buffers and blocks decompression bombs', () => {
    const payload = Buffer.from('hello hotfix world', 'utf8')
    const gz = gzipSync(payload)
    expect(safeGunzip(gz, 1024).toString('utf8')).toBe('hello hotfix world')

    // 高度可压缩的 2MB 全零负载，压缩后仅数 KB，但超出 64KB 解压上限必须被拦截
    const bomb = gzipSync(Buffer.alloc(2 * 1024 * 1024, 0))
    expect(bomb.byteLength).toBeLessThan(16 * 1024)
    expect(() => safeGunzip(bomb, 64 * 1024)).toThrow()
  })
})
