import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '@shared/ipc'
import { checkModelApiUrl, createModelApiStore, registerModelApiIpc, type SafeStorageLike } from './modelApi'

const KEY = 'sk-test-0123456789abcdef'
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wzk-modelapi-'))
})

/** 假的加密：前面加个标记再倒过来，原文不会出现在结果里 */
function fakeSafeStorage(available = true): SafeStorageLike & { calls: number } {
  const s = {
    calls: 0,
    isEncryptionAvailable: () => available,
    encryptString(plain: string) {
      s.calls++
      return Buffer.from('ENC:' + [...plain].reverse().join(''), 'utf8')
    },
    decryptString(buf: Buffer) {
      const t = buf.toString('utf8')
      if (!t.startsWith('ENC:')) throw new Error('解不开')
      return [...t.slice(4)].reverse().join('')
    }
  }
  return s
}

/** 目录里所有文件的内容拼起来 */
const allFiles = (): string =>
  readdirSync(dir)
    .map((f) => readFileSync(join(dir, f), 'utf8'))
    .join('\n')

const make = (opts: { available?: boolean; env?: Record<string, string>; isPackaged?: boolean } = {}) =>
  createModelApiStore({ dir, safeStorage: fakeSafeStorage(opts.available ?? true), env: opts.env ?? {}, isPackaged: opts.isPackaged ?? false })

describe('createModelApiStore', () => {
  it('没填也没有环境变量：source none，取不到生效的设置', () => {
    const s = make()
    expect(s.getStatus()).toEqual({ url: '', model: '', hasKey: false, canStoreKey: true, source: 'none' })
    expect(s.getEffective()).toBeUndefined()
  })

  it('保存后：地址和模型名明文、密钥加密；返回值和落盘文件里都搜不到密钥原文', () => {
    const s = make()
    const status = s.set({ url: '  https://llm.example.com/v1  ', model: ' flash-1 ', key: `  ${KEY}  ` })
    expect(status).toEqual({ url: 'https://llm.example.com/v1', model: 'flash-1', hasKey: true, canStoreKey: true, source: 'saved' })
    expect(JSON.stringify(status)).not.toContain(KEY)
    expect(JSON.stringify(s.getStatus())).not.toContain(KEY)
    const files = allFiles()
    expect(files).toContain('https://llm.example.com/v1')
    expect(files).not.toContain(KEY)
    expect(readdirSync(dir)).toEqual(['model-api.json'])
    // 只有主进程里的模型客户端能拿到
    expect(s.getEffective()).toEqual({ url: 'https://llm.example.com/v1', model: 'flash-1', key: KEY })
    // 重启后照样能解开
    expect(make().getEffective()?.key).toBe(KEY)
  })

  it('密钥不传 = 不改；空字符串 = 清除', () => {
    const s = make()
    s.set({ url: 'https://a.example.com/v1', model: 'm1', key: KEY })
    expect(s.set({ url: 'https://b.example.com/v1', model: 'm2' })).toMatchObject({ url: 'https://b.example.com/v1', model: 'm2', hasKey: true })
    expect(s.getEffective()?.key).toBe(KEY)
    expect(s.set({ url: 'https://b.example.com/v1', model: 'm2', key: '' }).hasKey).toBe(false)
    expect(s.getEffective()).toBeUndefined()
    expect(allFiles()).not.toContain('ENC:')
  })

  it('地址、模型名、密钥都清空：清除界面里的设置，删掉文件', () => {
    const s = make()
    s.set({ url: 'https://a.example.com/v1', model: 'm1', key: KEY })
    expect(s.set({ url: '', model: '', key: '' }).source).toBe('none')
    expect(existsSync(join(dir, 'model-api.json'))).toBe(false)
  })

  it('这台电脑不能加密：不保存密钥，canStoreKey false，地址和模型名照常存', () => {
    const safe = fakeSafeStorage(false)
    const s = createModelApiStore({ dir, safeStorage: safe, env: {} })
    const status = s.set({ url: 'https://a.example.com/v1', model: 'm1', key: KEY })
    expect(status).toEqual({ url: 'https://a.example.com/v1', model: 'm1', hasKey: false, canStoreKey: false, source: 'saved' })
    expect(safe.calls).toBe(0)
    expect(allFiles()).not.toContain(KEY)
    expect(s.getEffective()).toBeUndefined()
  })

  it('密钥解不开（换了电脑或系统账号）：当作没填，不报错', () => {
    writeFileSync(join(dir, 'model-api.json'), JSON.stringify({ url: 'https://a.example.com/v1', model: 'm1', key: Buffer.from('别的机器加密的').toString('base64') }))
    const s = make()
    expect(s.getStatus()).toMatchObject({ source: 'saved', hasKey: false })
    expect(s.getEffective()).toBeUndefined()
  })

  it('文件坏了：当作没填，不让软件起不来', () => {
    writeFileSync(join(dir, 'model-api.json'), '{ 坏的')
    expect(make().getStatus().source).toBe('none')
  })

  it('界面没填时退回环境变量（开发用）；密钥再退回 DASHSCOPE_API_KEY', () => {
    const env = { WZK_LLM_URL: 'https://env.example.com/v1', WZK_LLM_MODEL: 'env-model', WZK_LLM_KEY: 'env-key' }
    expect(make({ env }).getStatus()).toEqual({ url: 'https://env.example.com/v1', model: 'env-model', hasKey: true, canStoreKey: true, source: 'env' })
    expect(make({ env }).getEffective()).toEqual({ url: 'https://env.example.com/v1', model: 'env-model', key: 'env-key' })
    const env2 = { WZK_LLM_URL: 'https://env.example.com/v1', WZK_LLM_MODEL: 'env-model', DASHSCOPE_API_KEY: 'ds-key' }
    expect(make({ env: env2 }).getEffective()?.key).toBe('ds-key')
    // 界面里填了就用界面的
    const s = make({ env })
    s.set({ url: 'https://saved.example.com/v1', model: 'saved', key: KEY })
    expect(s.getStatus().source).toBe('saved')
    expect(s.getEffective()?.url).toBe('https://saved.example.com/v1')
  })

  it('安装版不认环境变量', () => {
    const env = { WZK_LLM_URL: 'https://env.example.com/v1', WZK_LLM_MODEL: 'env-model', WZK_LLM_KEY: 'env-key', DASHSCOPE_API_KEY: 'ds' }
    const s = make({ env, isPackaged: true })
    expect(s.getStatus().source).toBe('none')
    expect(s.getEffective()).toBeUndefined()
  })

  it('不合法的输入抛出给运营看的话，不存盘，错误里没有密钥', () => {
    const s = make()
    const bad: [string, string, string][] = [
      ['http://llm.example.com/v1', 'm', '要以 https:// 开头'],
      ['ftp://x', 'm', '要以 https:// 开头'],
      ['不是地址', 'm', '格式不对'],
      ['https://user:pass@x.example.com', 'm', '不要带用户名和密码'],
      ['', 'm', '没填接口地址'],
      ['https://x.example.com', '   ', '没填模型名']
    ]
    for (const [url, model, msg] of bad) {
      expect(() => s.set({ url, model, key: KEY })).toThrow(msg)
      try {
        s.set({ url, model, key: KEY })
      } catch (e) {
        expect(String(e)).not.toContain(KEY)
      }
    }
    expect(readdirSync(dir)).toEqual([])
  })

  it('通知订阅者（不带密钥）', () => {
    const s = make()
    const seen: unknown[] = []
    const off = s.subscribe((st) => seen.push(st))
    s.set({ url: 'https://a.example.com/v1', model: 'm', key: KEY })
    off()
    s.set({ url: 'https://a.example.com/v1', model: 'm2' })
    expect(seen).toHaveLength(1)
    expect(JSON.stringify(seen)).not.toContain(KEY)
  })
})

describe('checkModelApiUrl', () => {
  it('https 都行；http 只在开发版、只认 localhost 和 127.0.0.1', () => {
    expect(checkModelApiUrl('https://x.example.com/v1/chat/completions', true)).toBeUndefined()
    expect(checkModelApiUrl('http://localhost:11434/v1', false)).toBeUndefined()
    expect(checkModelApiUrl('http://127.0.0.1:8000/v1', false)).toBeUndefined()
    expect(checkModelApiUrl('http://localhost:11434/v1', true)).toContain('https://')
    expect(checkModelApiUrl('http://192.168.1.2/v1', false)).toContain('https://')
  })
})

describe('registerModelApiIpc', () => {
  function setup(test: () => Promise<{ ok: boolean; message: string; ms?: number }>) {
    const handlers = new Map<string, (e: unknown, ...a: unknown[]) => unknown>()
    const store = make()
    registerModelApiIpc({ ipcMain: { handle: (ch, fn) => void handlers.set(ch, fn) }, store, test })
    const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!({}, ...a)
    return { store, call, handlers }
  }

  it('四个通道：读状态、保存、测试、读模型列表；返回给界面的东西里没有密钥', async () => {
    const { call, handlers } = setup(async () => ({ ok: true, message: '通了', ms: 320 }))
    expect([...handlers.keys()].sort()).toEqual([IPC.getModelApi, IPC.setModelApi, IPC.testModelApi, IPC.listModels].sort())
    const saved = call(IPC.setModelApi, { url: 'https://a.example.com/v1', model: 'm', key: KEY })
    expect(JSON.stringify(saved)).not.toContain(KEY)
    expect(JSON.stringify(call(IPC.getModelApi))).not.toContain(KEY)
    expect(await call(IPC.testModelApi)).toEqual({ ok: true, message: '通了', ms: 320 })
  })

  it('保存时格式不对抛错；测试出错时变成一句话，里面的密钥换成 ***', async () => {
    const { call } = setup(async () => {
      throw new Error(`401 Unauthorized: Bearer ${KEY}`)
    })
    expect(() => call(IPC.setModelApi, 'x')).toThrow('格式不对')
    expect(() => call(IPC.setModelApi, { url: 'https://a.example.com', model: 'm', key: 3 })).toThrow('API Key 格式不对')
    call(IPC.setModelApi, { url: 'https://a.example.com/v1', model: 'm', key: KEY })
    const r = (await call(IPC.testModelApi)) as { ok: boolean; message: string }
    expect(r.ok).toBe(false)
    expect(r.message).toContain('测试没做成')
    expect(r.message).not.toContain(KEY)
    expect(r.message).toContain('***')
  })

  it('测试返回的说明里带了密钥也换掉', async () => {
    const test = vi.fn(async () => ({ ok: false, message: `密钥 ${KEY} 不对` }))
    const { call } = setup(test)
    call(IPC.setModelApi, { url: 'https://a.example.com/v1', model: 'm', key: KEY })
    expect(((await call(IPC.testModelApi)) as { message: string }).message).toBe('密钥 *** 不对')
  })
})
