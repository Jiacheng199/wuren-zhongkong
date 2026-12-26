import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createUpdateServer } from '../../../admin/updateServer.mjs'
import { publishLanInstaller } from '../../../scripts/lan-publish.mjs'
import { verifyLanUpdateManifest } from './signature'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('RD-0071：Mac mini 局域网只读升级服务与签名发布集成测试', () => {
  it('publishLanInstaller 签名发布后，updateServer 支持 health、Range 断点下载、安全路径隔离与 Ed25519 验签', async () => {
    const work = mkdtempSync(join(tmpdir(), 'wzk-lan-srv-'))
    tempDirs.push(work)
    const distDir = join(work, 'dist')
    const updatesDir = join(work, 'updates')
    const keysDir = join(work, 'keys')
    const secretFile = join(work, 'secret.yml')
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

    // 准备临时目录与伪造 Windows PE 安装包
    const exeBytes = Buffer.concat([Buffer.from('MZ'), Buffer.from('0123456789abcdef'.repeat(4))])
    const sha512 = createHash('sha512').update(exeBytes).digest('base64')
    const exeName = 'wuren-zhongkong-Setup-0.1.139.exe'
    const latestYml = [
      'version: 0.1.139',
      'files:',
      `  - url: ${exeName}`,
      `    sha512: ${sha512}`,
      `    size: ${exeBytes.byteLength}`,
      `path: ${exeName}`,
      `sha512: ${sha512}`,
      "releaseDate: '2026-12-26T03:00:00.000Z'",
      ''
    ].join('\n')

    const { mkdirSync } = await import('node:fs')
    mkdirSync(distDir, { recursive: true })
    mkdirSync(keysDir, { recursive: true })
    writeFileSync(join(keysDir, 'priv.pem'), privPem, 'utf8')
    writeFileSync(join(keysDir, 'pub.pem'), pubPem, 'utf8')
    writeFileSync(join(distDir, exeName), exeBytes)
    writeFileSync(join(distDir, `${exeName}.blockmap`), Buffer.from('blockmap-data'))
    writeFileSync(join(distDir, 'latest.yml'), latestYml, 'utf8')
    writeFileSync(secretFile, 'top-secret: true\n', 'utf8')

    // 1. 执行局域网签名发布
    const pubRes = publishLanInstaller({
      distDir,
      updatesDir,
      privateKeyPath: join(keysDir, 'priv.pem'),
      publicKeyPath: join(keysDir, 'pub.pem')
    })
    expect(pubRes.version).toBe('0.1.139')
    expect(pubRes.hasBlockmap).toBe(true)
    expect(pubRes.sha512).toBe(sha512)

    // 放入不允许的后缀与符号链接用于安全边界验证（Windows 非管理员环境不支持 symlinkSync 时跳过该项）
    writeFileSync(join(updatesDir, 'leak.pem'), 'SECRET', 'utf8')
    let symlinkCreated = false
    try {
      symlinkSync(secretFile, join(updatesDir, 'escape.yml'))
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }

    // 2. 启动局域网只读静态服务
    const { server } = createUpdateServer({ dir: updatesDir })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = (server.address() as AddressInfo).port
      const base = `http://127.0.0.1:${port}/`

      // /health
      const health = await fetch(`${base}health`)
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({ ok: true, latestVersion: '0.1.139', hasSignature: true })

      // 端到端 Ed25519 验签
      const verified = await verifyLanUpdateManifest({
        sourceUrl: base,
        publicKeyPem: pubPem,
        fetchText: async (u) => {
          const r = await fetch(u)
          if (!r.ok) throw new Error(`HTTP ${r.status}`)
          return r.text()
        }
      })
      expect(verified).toEqual({ version: '0.1.139', file: exeName, sha512 })

      // HTTP Range 206（electron-updater 差分下载依赖）
      const rangeRes = await fetch(`${base}${exeName}`, { headers: { Range: 'bytes=0-5' } })
      expect(rangeRes.status).toBe(206)
      expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-5/${exeBytes.byteLength}`)
      expect(Buffer.from(await rangeRes.arrayBuffer()).toString()).toBe('MZ0123')

      // HEAD 请求
      const headRes = await fetch(`${base}${exeName}.blockmap`, { method: 'HEAD' })
      expect(headRes.status).toBe(200)
      expect(headRes.headers.get('content-length')).toBe('13')

      // 安全边界：POST 拒绝、后缀白名单、路径穿越、符号链接逃逸全部拦截
      expect((await fetch(`${base}latest.yml`, { method: 'POST' })).status).toBe(405)
      expect((await fetch(`${base}leak.pem`)).status).toBe(403)
      expect((await fetch(`${base}..%2Fsecret.yml`)).status).toBe(403)
      if (symlinkCreated) {
        expect((await fetch(`${base}escape.yml`)).status).toBe(403)
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
