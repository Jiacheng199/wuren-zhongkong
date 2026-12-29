import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '@shared/ipc'
import type { ModelListResult, ModelPurpose } from '@shared/types'
import { checkModelApiUrl, createModelApiStore, isBailianUrl, registerModelApiIpc, type SafeStorageLike } from './modelApi'

const KEY = 'sk-test-0123456789abcdef'
const ASR_KEY = 'asr-fake-9876543210'
const BAILIAN = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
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

const make = (opts: { available?: boolean; env?: Record<string, string>; isPackaged?: boolean; getAsrKey?: () => string | undefined } = {}) =>
  createModelApiStore({ dir, getAsrKey: opts.getAsrKey, safeStorage: fakeSafeStorage(opts.available ?? true), env: opts.env ?? {}, isPackaged: opts.isPackaged ?? false })

describe('createModelApiStore', () => {
  it('没填也没有环境变量：source none，取不到生效的设置', () => {
    const s = make()
    expect(s.getStatus()).toEqual({ url: '', model: '', useAsrKey: false, canUseAsrKey: false, hasKey: false, canStoreKey: true, source: 'none' })
    expect(s.getEffective()).toBeUndefined()
  })

  it('保存后：地址和模型名明文、密钥加密；返回值和落盘文件里都搜不到密钥原文', () => {
    const s = make()
    const status = s.set({ url: '  https://llm.example.com/v1  ', model: ' flash-1 ', key: `  ${KEY}  ` })
    expect(status).toEqual({ url: 'https://llm.example.com/v1', model: 'flash-1', useAsrKey: false, canUseAsrKey: false, hasKey: true, canStoreKey: true, source: 'saved' })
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
    expect(status).toEqual({ url: 'https://a.example.com/v1', model: 'm1', useAsrKey: false, canUseAsrKey: false, hasKey: false, canStoreKey: false, source: 'saved' })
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

  it('界面没填时退回环境变量（开发用）；地址是百炼的，密钥再退回 DASHSCOPE_API_KEY', () => {
    const env = { WZK_LLM_URL: 'https://env.example.com/v1', WZK_LLM_MODEL: 'env-model', WZK_LLM_KEY: 'env-key' }
    expect(make({ env }).getStatus()).toEqual({ url: 'https://env.example.com/v1', model: 'env-model', useAsrKey: false, canUseAsrKey: false, hasKey: true, canStoreKey: true, source: 'env' })
    expect(make({ env }).getEffective()).toEqual({ url: 'https://env.example.com/v1', model: 'env-model', key: 'env-key' })
    const env2 = { WZK_LLM_URL: BAILIAN, WZK_LLM_MODEL: 'env-model', DASHSCOPE_API_KEY: 'ds-key' }
    expect(make({ env: env2 }).getEffective()?.key).toBe('ds-key')
    // 别家的地址：语音密钥不发过去
    const env3 = { ...env2, WZK_LLM_URL: 'https://env.example.com/v1' }
    expect(make({ env: env3 }).getEffective()).toBeUndefined()
    expect(make({ env: env3 }).getStatus()).toMatchObject({ source: 'env', hasKey: false })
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
      ['https://x.example.com', 'm'.repeat(101), '模型名太长']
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

describe('按用途选模型', () => {
  const URL = 'https://a.example.com/v1'

  it('各用各的模型名，地址和密钥共用；重启后还在', () => {
    const s = make()
    expect(s.set({ url: URL, model: 'reply-m', intentModel: ' intent-m ', key: KEY })).toMatchObject({ model: 'reply-m', intentModel: 'intent-m', hasKey: true })
    for (const store of [s, make()]) {
      expect(store.getEffective()).toEqual({ url: URL, model: 'reply-m', key: KEY })
      expect(store.getEffective('reply')?.model).toBe('reply-m')
      expect(store.getEffective('intent')).toEqual({ url: URL, model: 'intent-m', key: KEY })
    }
  })

  it('intentModel 不传 = 不改；空字符串 = 清除，改用回复的模型', () => {
    const s = make()
    s.set({ url: URL, model: 'r', intentModel: 'i', key: KEY })
    expect(s.set({ url: URL, model: 'r2' }).intentModel).toBe('i')
    expect(s.set({ url: URL, model: 'r2', intentModel: '' })).not.toHaveProperty('intentModel')
    expect(s.getEffective('intent')?.model).toBe('r2')
  })

  it('只填了判断意思的模型：reply 没有，intent 能用', () => {
    const s = make()
    s.set({ url: URL, model: '', intentModel: 'i', key: KEY })
    expect(s.getEffective('reply')).toBeUndefined()
    expect(s.getEffective('intent')?.model).toBe('i')
    expect(make().getStatus()).toMatchObject({ source: 'saved', model: '', intentModel: 'i' })
  })

  it('可以先只存地址和密钥（要先存了才能读模型列表）', () => {
    const s = make()
    expect(s.set({ url: URL, model: '', key: KEY })).toMatchObject({ source: 'saved', model: '', hasKey: true })
    expect(s.getEffective('reply')).toBeUndefined()
    expect(s.getEffective('intent')).toBeUndefined()
    expect(make().getConnection()).toEqual({ url: URL, key: KEY })
  })

  it('旧文件没有新的两项：和以前一样用，两个用途都是原来的模型，不借用语音密钥', () => {
    const key = fakeSafeStorage().encryptString(KEY).toString('base64')
    writeFileSync(join(dir, 'model-api.json'), JSON.stringify({ url: BAILIAN, model: 'old-m', key }))
    const s = make({ getAsrKey: () => ASR_KEY })
    expect(s.getStatus()).toEqual({ url: BAILIAN, model: 'old-m', useAsrKey: false, canUseAsrKey: true, hasKey: true, canStoreKey: true, source: 'saved' })
    expect(s.getEffective('reply')).toEqual({ url: BAILIAN, model: 'old-m', key: KEY })
    expect(s.getEffective('intent')).toEqual({ url: BAILIAN, model: 'old-m', key: KEY })
    // 旧界面的保存方式（不带新字段）也不受影响
    s.set({ url: BAILIAN, model: 'old-m2' })
    expect(JSON.parse(allFiles())).toEqual({ url: BAILIAN, model: 'old-m2', key })
  })
})

describe('借用语音服务密钥', () => {
  /** 不是百炼的地址，包括长得像的 */
  const NOT_BAILIAN = [
    'https://dashscope.aliyuncs.com.evil.com/v1',
    'https://x-dashscope.aliyuncs.com/v1',
    'https://x.dashscope.aliyuncs.com/v1',
    'https://aliyuncs.com/v1',
    'https://evil.com/dashscope.aliyuncs.com',
    'https://evil.com/?h=dashscope.aliyuncs.com',
    'https://evil.com/#dashscope.aliyuncs.com',
    'https://dashscope.aliyuncs.com./v1',
    'https://dashscope-aliyuncs.com/v1',
    'https://dashscope-intl.aliyuncs.com.cn/v1'
  ]

  it('只认百炼的两个主机名，而且要 https', () => {
    expect(isBailianUrl(BAILIAN)).toBe(true)
    expect(isBailianUrl('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toBe(true)
    expect(isBailianUrl(' https://DashScope.aliyuncs.com ')).toBe(true)
    for (const url of [...NOT_BAILIAN, 'http://dashscope.aliyuncs.com/v1', 'https://dashscope.aliyuncs.com@evil.com/v1', 'dashscope.aliyuncs.com', '']) {
      expect(isBailianUrl(url), url).toBe(false)
    }
  })

  it('百炼的地址：用语音密钥，落盘文件和状态里都没有它', () => {
    const s = make({ getAsrKey: () => ASR_KEY })
    const status = s.set({ url: BAILIAN, model: 'm', useAsrKey: true })
    expect(status).toMatchObject({ useAsrKey: true, canUseAsrKey: true, hasKey: true })
    expect(s.getEffective('reply')?.key).toBe(ASR_KEY)
    expect(s.getEffective('intent')?.key).toBe(ASR_KEY)
    expect(JSON.stringify(status) + allFiles()).not.toContain(ASR_KEY)
    // 不传 = 不改；传 false = 不再借
    expect(s.set({ url: BAILIAN, model: 'm2' }).useAsrKey).toBe(true)
    expect(s.set({ url: BAILIAN, model: 'm2', useAsrKey: false })).toMatchObject({ useAsrKey: false, canUseAsrKey: true, hasKey: false })
    expect(s.getEffective()).toBeUndefined()
  })

  it('别的地址：明确要借就报错、不存；手改文件也借不到', () => {
    for (const url of NOT_BAILIAN) {
      const s = make({ getAsrKey: () => ASR_KEY })
      expect(() => s.set({ url, model: 'm', useAsrKey: true }), url).toThrow('不是阿里云百炼')
      expect(readdirSync(dir)).toEqual([])
      writeFileSync(join(dir, 'model-api.json'), JSON.stringify({ url, model: 'm', useAsrKey: true }))
      const edited = make({ getAsrKey: () => ASR_KEY })
      expect(edited.getStatus(), url).toMatchObject({ useAsrKey: false, canUseAsrKey: false, hasKey: false })
      expect(edited.getEffective('reply'), url).toBeUndefined()
      expect(edited.getEffective('intent'), url).toBeUndefined()
      expect(edited.getConnection(), url).toBeUndefined()
      rmSync(join(dir, 'model-api.json'))
    }
  })

  it('地址改成别家：自动不再借，改回来也要重新选；自己填过的密钥还在', () => {
    const s = make({ getAsrKey: () => ASR_KEY })
    s.set({ url: BAILIAN, model: 'm', key: KEY, useAsrKey: true })
    expect(s.getEffective()?.key).toBe(ASR_KEY)
    expect(s.set({ url: 'https://b.example.com/v1', model: 'm' })).toMatchObject({ useAsrKey: false, canUseAsrKey: false, hasKey: true })
    expect(s.getEffective()?.key).toBe(KEY)
    expect(s.set({ url: BAILIAN, model: 'm' })).toMatchObject({ useAsrKey: false, canUseAsrKey: true })
    expect(s.getEffective()?.key).toBe(KEY)
  })

  it('语音密钥每次现取：没填、后来清掉、取的时候出错，都如实反映，不悄悄换成自己填的那份', () => {
    let asr: string | undefined = undefined
    const s = make({ getAsrKey: () => asr })
    expect(s.set({ url: BAILIAN, model: 'm', key: KEY, useAsrKey: true })).toMatchObject({ useAsrKey: true, canUseAsrKey: false, hasKey: false })
    expect(s.getEffective()).toBeUndefined()
    asr = ASR_KEY
    expect(s.getStatus()).toMatchObject({ canUseAsrKey: true, hasKey: true })
    expect(s.getEffective()?.key).toBe(ASR_KEY)
    asr = '  '
    expect(s.getStatus()).toMatchObject({ canUseAsrKey: false, hasKey: false })
    const broken = make({
      getAsrKey: () => {
        throw new Error('解不开')
      }
    })
    expect(broken.getStatus()).toMatchObject({ hasKey: false })
  })

  it('getSecrets：只配了 intent、借用语音密钥、还没填模型名时，都拿得到要抹掉的密钥', () => {
    const s = make({ getAsrKey: () => ASR_KEY })
    s.set({ url: 'https://a.example.com/v1', model: '', intentModel: 'i', key: KEY })
    expect(s.getSecrets()).toEqual(expect.arrayContaining([KEY, ASR_KEY]))
    s.set({ url: BAILIAN, model: '', useAsrKey: true })
    expect(s.getSecrets()).toEqual(expect.arrayContaining([KEY, ASR_KEY]))
    s.set({ url: '', model: '', key: '' })
    expect(make().getSecrets()).toEqual([])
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
  function setup(
    test: (purpose: ModelPurpose) => Promise<{ ok: boolean; message: string; ms?: number }>,
    list: () => Promise<ModelListResult> = async () => ({ ok: true, models: ['m'] })
  ) {
    const handlers = new Map<string, (e: unknown, ...a: unknown[]) => unknown>()
    const store = make({ getAsrKey: () => ASR_KEY })
    registerModelApiIpc({ ipcMain: { handle: (ch, fn) => void handlers.set(ch, fn) }, store, test, list })
    const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!({}, ...a)
    return { store, call, handlers }
  }

  it('五个通道：读状态、保存、测试、读模型列表、最近答得怎么样；返回给界面的东西里没有密钥', async () => {
    const { call, handlers } = setup(async () => ({ ok: true, message: '通了', ms: 320 }))
    expect([...handlers.keys()].sort()).toEqual([IPC.getModelApi, IPC.setModelApi, IPC.testModelApi, IPC.listModels, IPC.getModelHealth].sort())
    const saved = call(IPC.setModelApi, { url: 'https://a.example.com/v1', model: 'm', key: KEY })
    expect(JSON.stringify(saved)).not.toContain(KEY)
    expect(JSON.stringify(call(IPC.getModelApi))).not.toContain(KEY)
    expect(await call(IPC.testModelApi)).toEqual({ ok: true, message: '通了', ms: 320 })
    expect(call(IPC.getModelHealth)).toEqual({})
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

  it('新的两项存得进去，类型不对就抛错', () => {
    const { call, store } = setup(async () => ({ ok: true, message: '' }))
    expect(call(IPC.setModelApi, { url: BAILIAN, model: '', intentModel: 'i', useAsrKey: true })).toMatchObject({ intentModel: 'i', useAsrKey: true })
    expect(() => call(IPC.setModelApi, { url: BAILIAN, model: '', intentModel: 3 })).toThrow('模型名格式不对')
    expect(() => call(IPC.setModelApi, { url: BAILIAN, model: '', useAsrKey: 'yes' })).toThrow('格式不对')
    expect(store.getEffective('intent')?.model).toBe('i')
  })

  it('按用途测试：intent 传过去，其他都当 reply', async () => {
    const test = vi.fn(async (_p: ModelPurpose) => ({ ok: true, message: '' }))
    const { call } = setup(test)
    await call(IPC.testModelApi, 'intent')
    await call(IPC.testModelApi)
    await call(IPC.testModelApi, { x: 1 })
    expect(test.mock.calls.map((c) => c[0])).toEqual(['intent', 'reply', 'reply'])
  })

  it('自己填的和借用的密钥都会被抹掉，只配了 intent 也一样', async () => {
    const echo = `${KEY} 和 ${ASR_KEY}`
    const { call } = setup(
      async () => ({ ok: false, message: echo }),
      async () => ({ ok: false, models: [`x-${ASR_KEY}`], message: echo })
    )
    call(IPC.setModelApi, { url: BAILIAN, model: '', intentModel: 'i', key: KEY, useAsrKey: true })
    expect(await call(IPC.testModelApi, 'intent')).toEqual({ ok: false, message: '*** 和 ***' })
    expect(await call(IPC.listModels)).toEqual({ ok: false, models: ['x-***'], message: '*** 和 ***' })
  })

  it('请求途中密钥被清掉，旧密钥照样抹掉；读列表抛错也变成一句话', async () => {
    const ctx: ReturnType<typeof setup> = setup(
      async () => ({ ok: true, message: '' }),
      async () => {
        ctx.call(IPC.setModelApi, { url: 'https://a.example.com/v1', model: 'm', key: '' })
        throw new Error(`Bearer ${KEY}`)
      }
    )
    ctx.call(IPC.setModelApi, { url: 'https://a.example.com/v1', model: 'm', key: KEY })
    expect(await ctx.call(IPC.listModels)).toEqual({ ok: false, models: [], message: '没读到模型列表：Bearer ***' })
  })
})
