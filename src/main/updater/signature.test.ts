import { createHash, generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { signLatestYml, verifyLanUpdateManifest, verifyLatestYmlSignature } from './signature'

function makeKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const fingerprint = createHash('sha256').update(pubPem.trim()).digest('hex').slice(0, 16)
  return { pubPem, privPem, fingerprint }
}

const VALID_SHA512 = createHash('sha512').update('fake-exe-bytes').digest('base64')
const SAMPLE_YML = [
  'version: 0.1.139',
  'files:',
  '  - url: wuren-zhongkong-Setup-0.1.139.exe',
  `    sha512: ${VALID_SHA512}`,
  '    size: 113811235',
  'path: wuren-zhongkong-Setup-0.1.139.exe',
  `sha512: ${VALID_SHA512}`,
  "releaseDate: '2026-12-26T03:00:00.000Z'",
  ''
].join('\n')

describe('RD-0071：局域网 latest.yml Ed25519 签名与校验', () => {
  it('合法签名的 latest.yml 验签通过并解析出 version/file/sha512', () => {
    const { pubPem, privPem, fingerprint } = makeKeyPair()
    const sig = signLatestYml(SAMPLE_YML, privPem, fingerprint)
    const res = verifyLatestYmlSignature(SAMPLE_YML, sig, pubPem)
    expect(res).toEqual({
      ok: true,
      manifest: {
        version: '0.1.139',
        file: 'wuren-zhongkong-Setup-0.1.139.exe',
        sha512: VALID_SHA512
      }
    })
  })

  it('篡改 latest.yml 任意字符、使用其他私钥或指纹不匹配均被拒绝', () => {
    const k1 = makeKeyPair()
    const k2 = makeKeyPair()
    const sig = signLatestYml(SAMPLE_YML, k1.privPem, k1.fingerprint)

    // 篡改安装包路径或版本
    const tampered = SAMPLE_YML.replace('0.1.139', '0.1.999')
    expect(verifyLatestYmlSignature(tampered, sig, k1.pubPem).ok).toBe(false)

    // 替换公钥（其他私钥签名）
    const forged = signLatestYml(SAMPLE_YML, k2.privPem, k1.fingerprint)
    expect(verifyLatestYmlSignature(SAMPLE_YML, forged, k1.pubPem).ok).toBe(false)

    // 指纹不匹配
    expect(verifyLatestYmlSignature(SAMPLE_YML, { ...sig, keyFingerprint: '0000000000000000' }, k1.pubPem).ok).toBe(false)

    // 缺少签名文件
    expect(verifyLatestYmlSignature(SAMPLE_YML, null, k1.pubPem).ok).toBe(false)
  })

  it('verifyLanUpdateManifest 在签名合法时返回清单，签名损坏时抛出 ERR_UPDATER_INVALID_SIGNATURE', async () => {
    const { pubPem, privPem, fingerprint } = makeKeyPair()
    const sig = signLatestYml(SAMPLE_YML, privPem, fingerprint)

    const okManifest = await verifyLanUpdateManifest({
      sourceUrl: 'http://192.168.31.64:18740/',
      publicKeyPem: pubPem,
      fetchText: async (url) => {
        if (url.endsWith('latest.yml')) return SAMPLE_YML
        if (url.endsWith('latest.yml.sig')) return JSON.stringify(sig)
        throw new Error(`unexpected ${url}`)
      }
    })
    expect(okManifest.version).toBe('0.1.139')
    expect(okManifest.sha512).toBe(VALID_SHA512)

    await expect(
      verifyLanUpdateManifest({
        sourceUrl: 'http://192.168.31.64:18740/',
        publicKeyPem: pubPem,
        fetchText: async (url) => (url.endsWith('latest.yml') ? SAMPLE_YML : '{not-json')
      })
    ).rejects.toMatchObject({ code: 'ERR_UPDATER_INVALID_SIGNATURE' })
  })
})
