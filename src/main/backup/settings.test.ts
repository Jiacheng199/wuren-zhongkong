import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readSettingsInput } from './ipc'
import { createBackupSettingsStore, normalizePrefix, sanitizeDeviceName } from './settings'
import { isSecretName, scrubText, stripSecretFields } from './scrub'
import { TEST_KEY_ID, TEST_SECRET, fakeSafeStorage } from './testkit'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wzk-backup-settings-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const make = (extra: Partial<Parameters<typeof createBackupSettingsStore>[0]> = {}) => createBackupSettingsStore({ dir, safeStorage: fakeSafeStorage(), hostName: () => 'DESKTOP-TEST', ...extra })
const full = { endpoint: 'cn-test', bucket: 'test-bucket', accessKeyId: TEST_KEY_ID, accessKeySecret: TEST_SECRET }

describe('云端备份的设置', () => {
  it('默认：关着，什么都没填，设备名用电脑名', () => {
    expect(make().getStatus()).toEqual({
      enabled: false,
      region: '',
      endpoint: '',
      bucket: '',
      prefix: 'wzk-backup',
      deviceName: 'DESKTOP-TEST',
      deviceNameCustom: false,
      hasAccessKeyId: false,
      hasAccessKeySecret: false,
      canStoreKey: true,
      configured: false
    })
    expect(make().getCredentials()).toBeUndefined()
    expect(existsSync(join(dir, 'backup-settings.json'))).toBe(false)
  })

  it('密钥加密后存盘，文件里和返回给界面的东西里都没有原文', () => {
    const store = make()
    const status = store.set(full)
    expect(status).toMatchObject({ region: 'cn-test', endpoint: 'oss-cn-test.aliyuncs.com', bucket: 'test-bucket', hasAccessKeyId: true, hasAccessKeySecret: true, configured: true, enabled: false })
    const file = readFileSync(join(dir, 'backup-settings.json'), 'utf8')
    expect(file).not.toContain(TEST_SECRET)
    expect(file).not.toContain(TEST_KEY_ID)
    expect(JSON.stringify(status)).not.toContain(TEST_SECRET)
    expect(JSON.stringify(status)).not.toContain(TEST_KEY_ID)
    // 重开软件后还在，主进程里能拿到原文去签名
    const again = make()
    expect(again.getCredentials()).toEqual({ region: 'cn-test', endpoint: 'oss-cn-test.aliyuncs.com', bucket: 'test-bucket', accessKeyId: TEST_KEY_ID, accessKeySecret: TEST_SECRET })
    expect(again.getSecrets()).toEqual([TEST_KEY_ID, TEST_SECRET])
  })

  it('没填全不能打开；填全了才行', () => {
    const store = make()
    expect(() => store.set({ enabled: true })).toThrow(/先把地域、桶名/)
    store.set({ endpoint: 'cn-test', bucket: 'test-bucket' })
    expect(() => store.set({ enabled: true })).toThrow(/先把地域、桶名/)
    store.set({ accessKeyId: TEST_KEY_ID, accessKeySecret: TEST_SECRET })
    expect(store.set({ enabled: true }).enabled).toBe(true)
  })

  it('开着的时候清掉密钥，开关跟着关', () => {
    const store = make()
    store.set({ ...full, enabled: true })
    const status = store.set({ accessKeySecret: '' })
    expect(status).toMatchObject({ enabled: false, hasAccessKeySecret: false, configured: false })
  })

  it('不传的项不改；空字符串是清除', () => {
    const store = make()
    store.set(full)
    store.set({ prefix: '我的备份/直播' })
    expect(store.getStatus()).toMatchObject({ bucket: 'test-bucket', prefix: '我的备份/直播', hasAccessKeySecret: true })
    store.set({ bucket: '' })
    expect(store.getStatus()).toMatchObject({ bucket: '', configured: false })
  })

  it('填错的拒绝，报错的话里不带密钥', () => {
    const store = make()
    expect(() => store.set({ endpoint: 'example.com' })).toThrow(/aliyuncs\.com/)
    expect(() => store.set({ bucket: 'My_Bucket' })).toThrow(/桶名不对/)
    expect(() => store.set({ bucket: 'my-bucket.oss-cn-test.aliyuncs.com' })).toThrow(/桶名不对/)
    expect(() => store.set({ prefix: '../上一层' })).toThrow(/不能有/)
    try {
      store.set({ accessKeySecret: `${TEST_SECRET} 多了空格` })
      expect.unreachable()
    } catch (e) {
      expect(String(e)).toMatch(/不能有空格/)
      expect(String(e)).not.toContain(TEST_SECRET)
    }
  })

  it('这台电脑不能加密保存：不保存密钥，并说明', () => {
    const store = make({ safeStorage: fakeSafeStorage(false) })
    expect(store.getStatus().canStoreKey).toBe(false)
    expect(() => store.set({ accessKeySecret: TEST_SECRET })).toThrow(/不能加密保存/)
    expect(existsSync(join(dir, 'backup-settings.json'))).toBe(false)
  })

  it('换了电脑解不开：当作没填', () => {
    make().set({ ...full, enabled: true })
    const broken = make({ safeStorage: { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: () => {
      throw new Error('解不开')
    } } })
    expect(broken.getStatus()).toMatchObject({ hasAccessKeyId: false, hasAccessKeySecret: false, configured: false })
    expect(broken.getCredentials()).toBeUndefined()
  })

  it('不能填放升级包的那个公开的桶', () => {
    const store = make({ publicUrls: () => ['https://public-updates.oss-cn-test.aliyuncs.com/abc123/'] })
    expect(() => store.set({ endpoint: 'cn-test', bucket: 'public-updates' })).toThrow(/放升级包的/)
    expect(store.getStatus().bucket).toBe('')
    expect(store.set({ endpoint: 'cn-test', bucket: 'private-backup' }).bucket).toBe('private-backup')
  })

  it('设备名可以自己填，只留能当目录名的字符', () => {
    const store = make()
    expect(store.set({ deviceName: ' 1 号/直播间 电脑 ' })).toMatchObject({ deviceName: '1-号-直播间-电脑', deviceNameCustom: true })
    expect(store.set({ deviceName: '' })).toMatchObject({ deviceName: 'DESKTOP-TEST', deviceNameCustom: false })
    expect(sanitizeDeviceName('///')).toBe('未命名电脑')
  })

  it('目录前缀：去掉首尾斜杠，空的用默认', () => {
    expect(normalizePrefix('/a/b/')).toBe('a/b')
    expect(normalizePrefix('  ')).toBe('wzk-backup')
    expect(normalizePrefix('a\\b')).toBe('a/b')
  })

  it('设置文件坏了：当作没设置过', () => {
    make().set(full)
    writeFileSync(join(dir, 'backup-settings.json'), '{坏了')
    expect(make().getStatus().configured).toBe(false)
  })
})

describe('界面传来的设置只认已知的几项', () => {
  it('别的字段、类型不对的一概不收', () => {
    expect(readSettingsInput({ enabled: 'yes', bucket: 'b', accessKeySecret: 123, evil: 'x', prefix: 'p' })).toEqual({ bucket: 'b', prefix: 'p' })
    expect(readSettingsInput(null)).toEqual({})
  })
})

describe('抹密钥', () => {
  it('配置快照里像密钥的字段整个去掉，别的原样留着', () => {
    const cleaned = stripSecretFields({
      products: [{ id: 'p1', title: '小白鞋', aliases: ['白鞋'] }],
      comments: { answers: [{ id: 'a1', answer: '48 小时内发货', keywords: ['发货'] }] },
      modelApi: { url: 'https://example.invalid/v1', model: 'm', key: 'should-not-leak', apiKey: 'x', maxTokens: 100 },
      asrKey: 'x',
      accessKeySecret: 'x',
      cookie: 'x',
      nested: { password: 'x', Authorization: 'x', token: 'x', ok: 1 }
    })
    expect(cleaned).toEqual({
      products: [{ id: 'p1', title: '小白鞋', aliases: ['白鞋'] }],
      comments: { answers: [{ id: 'a1', answer: '48 小时内发货', keywords: ['发货'] }] },
      modelApi: { url: 'https://example.invalid/v1', model: 'm', maxTokens: 100 },
      nested: { ok: 1 }
    })
    expect(isSecretName('keywords')).toBe(false)
    expect(isSecretName('explainDedupeSec')).toBe(false)
  })

  it('循环引用、函数不会让它出错', () => {
    const a: Record<string, unknown> = { n: 1, f: () => 1 }
    a['self'] = a
    expect(() => stripSecretFields(a)).not.toThrow()
  })

  it('已知的密钥原文整串换掉；长得像密钥的也换掉', () => {
    // 样子像密钥的假字符串在这里拼出来，免得代码扫描把测试数据当成真密钥
    const fakeId = ['LTAI', '5tAbCdEfGhIjKlMn'].join('')
    const fakeSk = ['sk', 'abcdefghijklmnopqrstuvwx'].join('-')
    const text = `请求失败 Authorization: Bearer abcdefghijklmnop key=${TEST_SECRET} id=${fakeId} ${fakeSk}`
    const out = scrubText(text, [TEST_SECRET])
    expect(out).not.toContain(TEST_SECRET)
    expect(out).not.toContain('abcdefghijklmnop')
    expect(out).not.toContain(fakeId)
    expect(out).toContain('请求失败')
  })

  it('话术、评论只换已知的密钥原文，不按样子误伤', () => {
    const line = '观众说：cookie: 曲奇饼干多少钱一盒啊主播\n'
    expect(scrubText(line, [TEST_SECRET], false)).toBe(line)
    expect(scrubText(`a ${TEST_SECRET} b`, [TEST_SECRET], false)).toBe('a *** b')
  })
})
