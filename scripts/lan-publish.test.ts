/**
 * 局域网发热更新：命令行生成、签名、落盘 → 升级服务发文件 → 客户端下载、验签、生效。
 * 密钥现场生成，目录都是临时的；不碰本机真的密钥和更新仓库。
 */
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createUpdateServer } from '../admin/updateServer.mjs'
import { BAIYING_RULES } from '../src/preload/page/defaultRules'
import { createHotfixController } from '../src/main/hotfix'

let work: string
let publicKeyPem: string
let base: string
let close: () => Promise<void>
const at = (...parts: string[]): string => join(work, ...parts)

beforeEach(async () => {
  work = mkdtempSync(join(tmpdir(), 'wzk-lan-publish-'))
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  writeFileSync(at('key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o600 })
  const { server } = createUpdateServer({ dir: at('updates') })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  close = () => new Promise((r) => server.close(() => r()))
})
afterEach(async () => {
  await close()
  rmSync(work, { recursive: true, force: true })
})

/** 真的跑一遍命令行；密钥和目录每次都写明，绝不用默认位置 */
const publish = (sub: string, ...args: string[]): string =>
  execFileSync(process.execPath, [resolve(__dirname, 'lan-publish.mjs'), sub, '--key', at('key.pem'), '--updates-dir', at('updates'), ...args], { encoding: 'utf8', stdio: 'pipe' })

const client = (appVersion: string) => {
  const c = createHotfixController({
    dir: at(`pc-${appVersion}`),
    appVersion,
    isPackaged: false,
    builtinRules: BAIYING_RULES,
    isLive: () => false,
    publicKeyPem,
    env: { WZK_HOTFIX_URL: base },
    checkIntervalMs: 0
  })
  c.init()
  return c
}

describe('scripts/lan-publish.mjs 发热更新', () => {
  it('rules：命令行发布后，客户端下载、验签、生效；只管到现在最新的安装包，新版用自带的规则', async () => {
    writeFileSync(at('updates', 'latest.yml'), 'version: 0.1.146\npath: a.exe\nsha512: x\n')
    writeFileSync(at('rules.json'), JSON.stringify({ ...BAIYING_RULES, version: 'baiying-5' }))
    const out = publish('rules', '--version', '20261229.1', '--rules-file', at('rules.json'), '--notes', '百应改了标题')
    expect(out).toContain('管到软件 0.1.146 为止')
    expect(out).not.toContain('PRIVATE KEY')

    const pc = client('0.1.146')
    expect(await pc.check()).toMatchObject({ ok: true })
    expect(pc.getStatus().rules).toMatchObject({ activeSource: 'hotfix', activeVersion: '20261229.1' })
    expect(pc.getActiveRules().version).toBe('baiying-5')

    const upgraded = client('0.1.147')
    await upgraded.check()
    expect(upgraded.getStatus().rules.activeSource).toBe('builtin')
    pc.dispose()
    upgraded.dispose()
  })

  it('rules：没写规则文件、不知道该管到哪一版，都报错并且什么都不发', () => {
    writeFileSync(at('rules.json'), JSON.stringify(BAIYING_RULES))
    expect(() => publish('rules', '--version', '1', '--rules-file', at('rules.json'))).toThrow('--max-app')
    expect(() => publish('rules', '--version', '1', '--max-app', '0.1.146')).toThrow('--rules-file')
    expect(existsSync(at('updates', 'hotfix'))).toBe(false)
    publish('rules', '--version', '1', '--rules-file', at('rules.json'), '--max-app', '0.1.146')
    expect(existsSync(at('updates', 'hotfix', 'rules-1.json'))).toBe(true)
  })

  it('ui：命令行发布后，客户端下载、验签、换上', async () => {
    mkdirSync(at('renderer', 'console'), { recursive: true })
    writeFileSync(at('renderer', 'console', 'index.html'), '<!doctype html><h1>新界面</h1>')
    publish('ui', '--version', '20261229.1', '--renderer-dir', at('renderer'))
    const pc = client('0.1.146')
    expect(await pc.check()).toMatchObject({ ok: true })
    expect(pc.apply('ui').ok).toBe(true)
    expect(readFileSync(pc.resolveUiEntry('console')!.file, 'utf8')).toContain('新界面')
    pc.dispose()
  })
})
