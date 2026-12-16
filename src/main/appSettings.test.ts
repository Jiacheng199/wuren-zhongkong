import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAppSettingsStore, type SafeStorageLike } from './appSettings'

const KEY = 'sk-unit-test-fake-0123456789'
const fakeSafe = (available = true): SafeStorageLike => ({
  isEncryptionAvailable: () => available,
  encryptString: (s) => Buffer.from([...s].reverse().join('') + '#enc', 'utf8'),
  decryptString: (b) => {
    const t = b.toString('utf8')
    if (!t.endsWith('#enc')) throw new Error('bad')
    return [...t.slice(0, -4)].reverse().join('')
  }
})

describe('这台电脑上的软件设置', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wzk-app-settings-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const file = (): string => join(dir, 'app-settings.json')

  it('默认：不允许在页面上操作，没有密钥，不落盘', () => {
    const s = createAppSettingsStore({ dir, safeStorage: fakeSafe() })
    expect(s.getStatus()).toEqual({ allowPageActions: false, pageActionsActive: false, hasAsrKey: false, asrKeySource: 'none', asrModel: 'paraformer-realtime-v2', canStoreKey: true, needsRestart: false, pageWindow: false, pageWindowActive: false })
    expect(existsSync(file())).toBe(false)
  })

  it('语音模型覆盖环境变量，重开仍生效，不改密钥和开关，清空密钥仍保留模型', () => {
    const options = { dir, safeStorage: fakeSafe(), envAsrModel: 'custom-realtime' }
    const s = createAppSettingsStore(options)
    expect(s.getStatus().asrModel).toBe('custom-realtime')
    s.set({ asrKey: KEY, pageWindow: true })
    s.markStarted({ pageActions: false, asrKey: 'saved', pageWindow: true })
    const before = s.getStatus()
    expect(s.set({ asrModel: 'fun-asr-realtime' })).toEqual({ ...before, asrModel: 'fun-asr-realtime', needsRestart: false })
    expect(createAppSettingsStore(options).getAsrKey()).toBe(KEY)
    s.set({ asrKey: '', pageWindow: false })
    expect(createAppSettingsStore(options).getStatus().asrModel).toBe('fun-asr-realtime')
  })

  it('不支持的模型或写盘失败，保留上次成功保存的模型', () => {
    const s = createAppSettingsStore({ dir, safeStorage: fakeSafe() })
    s.set({ asrModel: 'fun-asr-realtime' })
    expect(() => s.set({ asrModel: 'qwen-flash' })).toThrow('语音识别模型')
    mkdirSync(file() + '.tmp')
    expect(() => s.set({ asrModel: 'paraformer-realtime-v2' })).toThrow()
    expect(s.getStatus().asrModel).toBe('fun-asr-realtime')
  })

  it('打开开关：存下来，但这次启动没生效，提示要重开', () => {
    const s = createAppSettingsStore({ dir, safeStorage: fakeSafe() })
    s.markStarted({ pageActions: false, asrKey: 'none' })
    const st = s.set({ allowPageActions: true })
    expect(st.allowPageActions).toBe(true)
    expect(st.pageActionsActive).toBe(false)
    expect(st.needsRestart).toBe(true)
    // 重开以后
    const again = createAppSettingsStore({ dir, safeStorage: fakeSafe() })
    expect(again.getStatus().allowPageActions).toBe(true)
    again.markStarted({ pageActions: true, asrKey: 'none' })
    expect(again.getStatus()).toMatchObject({ pageActionsActive: true, needsRestart: false })
  })

  it('密钥只写不读：状态和落盘文件里都没有原文，主进程能取回', () => {
    const s = createAppSettingsStore({ dir, safeStorage: fakeSafe() })
    const st = s.set({ asrKey: `  ${KEY}  ` })
    expect(st.hasAsrKey).toBe(true)
    expect(st.asrKeySource).toBe('saved')
    expect(JSON.stringify(st)).not.toContain(KEY)
    expect(readFileSync(file(), 'utf8')).not.toContain(KEY)
    expect(s.getAsrKey()).toBe(KEY)
    expect(createAppSettingsStore({ dir, safeStorage: fakeSafe() }).getAsrKey()).toBe(KEY)
  })

  it('不传密钥 = 不改；空字符串 = 清除；都清空就删文件', () => {
    const s = createAppSettingsStore({ dir, safeStorage: fakeSafe() })
    s.set({ asrKey: KEY })
    expect(s.set({ allowPageActions: true }).hasAsrKey).toBe(true)
    expect(s.set({ asrKey: '' }).hasAsrKey).toBe(false)
    expect(existsSync(file())).toBe(true)
    s.set({ allowPageActions: false })
    expect(existsSync(file())).toBe(false)
  })

  it('不能加密时不保存密钥，报错里没有密钥；开关照常能存', () => {
    const s = createAppSettingsStore({ dir, safeStorage: fakeSafe(false) })
    let message = ''
    try {
      s.set({ asrKey: KEY })
    } catch (e) {
      message = String((e as Error).message)
    }
    expect(message).toContain('不能加密')
    expect(message).not.toContain(KEY)
    expect(existsSync(file())).toBe(false)
    expect(s.set({ allowPageActions: true })).toMatchObject({ allowPageActions: true, canStoreKey: false, hasAsrKey: false })
  })

  it('密钥里有空白、太长：拒绝，报错里没有密钥', () => {
    const s = createAppSettingsStore({ dir, safeStorage: fakeSafe() })
    expect(() => s.set({ asrKey: 'sk-abc def' })).toThrow('不能有空格')
    expect(() => s.set({ asrKey: 'k'.repeat(501) })).toThrow('太长')
    expect(s.getStatus().hasAsrKey).toBe(false)
  })

  it('解不开（换了电脑）、文件坏了：当作没设置，不报错', () => {
    writeFileSync(file(), JSON.stringify({ allowPageActions: true, asrKey: Buffer.from('garbage').toString('base64') }))
    const s = createAppSettingsStore({ dir, safeStorage: fakeSafe() })
    expect(s.getStatus()).toMatchObject({ allowPageActions: true, hasAsrKey: false })
    writeFileSync(file(), '{ not json')
    expect(createAppSettingsStore({ dir, safeStorage: fakeSafe() }).getStatus()).toMatchObject({ allowPageActions: false, hasAsrKey: false })
  })

  it('没保存密钥但环境变量里有（开发用）：来源是环境变量', () => {
    const s = createAppSettingsStore({ dir, safeStorage: fakeSafe(), envHasAsrKey: true })
    expect(s.getStatus().asrKeySource).toBe('env')
    s.markStarted({ pageActions: false, asrKey: 'env' })
    expect(s.set({ asrKey: KEY })).toMatchObject({ asrKeySource: 'saved', needsRestart: true })
  })

  it('换了另一份密钥：提示要重开；换回启动时那一份就不用', () => {
    const s = createAppSettingsStore({ dir, safeStorage: fakeSafe() })
    s.set({ asrKey: KEY })
    s.markStarted({ pageActions: false, asrKey: 'saved' })
    expect(s.getStatus().needsRestart).toBe(false)
    expect(s.set({ asrKey: `${KEY}-2` })).toMatchObject({ asrKeySource: 'saved', needsRestart: true })
    expect(s.set({ asrKey: KEY }).needsRestart).toBe(false)
  })

  it('开发开关或假页面让软件能操作页面时：不算“要重开”', () => {
    const s = createAppSettingsStore({ dir, safeStorage: fakeSafe() })
    s.markStarted({ pageActions: true, asrKey: 'none' })
    expect(s.getStatus()).toMatchObject({ allowPageActions: false, pageActionsActive: true, needsRestart: false })
    expect(s.set({ allowPageActions: true }).needsRestart).toBe(true)
  })

  it('独立窗口开关：默认关；打开后存下来、提示要重开；重开后生效；关掉后文件清掉', () => {
    const s = createAppSettingsStore({ dir, safeStorage: fakeSafe() })
    s.markStarted({ pageActions: false, asrKey: 'none', pageWindow: false })
    const on = s.set({ pageWindow: true })
    expect(on).toMatchObject({ pageWindow: true, pageWindowActive: false, needsRestart: true })
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ pageWindow: true })

    const again = createAppSettingsStore({ dir, safeStorage: fakeSafe() })
    again.markStarted({ pageActions: false, asrKey: 'none', pageWindow: true })
    expect(again.getStatus()).toMatchObject({ pageWindow: true, pageWindowActive: true, needsRestart: false })
    expect(again.set({ pageWindow: false })).toMatchObject({ pageWindow: false, needsRestart: true })
    expect(existsSync(file())).toBe(false)
  })

  it('开发开关让独立窗口生效、但没保存：不提示要重开', () => {
    const s = createAppSettingsStore({ dir, safeStorage: fakeSafe() })
    s.markStarted({ pageActions: true, asrKey: 'none', pageWindow: true })
    expect(s.getStatus()).toMatchObject({ pageWindow: false, pageWindowActive: true, needsRestart: false })
  })
})
