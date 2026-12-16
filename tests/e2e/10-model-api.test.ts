/**
 * 链路 10：AI 模型的接口设置（运营自己填地址、模型名、密钥）。
 * - 在真实的 Electron 里保存：密钥用系统的加密存储，落盘文件里搜不到原文，界面拿不回原文。
 * - 重启以后还在；清除以后没有。
 * - 回复评论和判断主播意思各存各的模型。
 * - 不合法的地址存不进去。
 * 密钥是这里现编的假值，不是真的。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ModelApiStatus } from '../../src/shared/types'
import { launchApp, type App } from './app'
import { enabled, mockConfig, requireBuild } from './kit'

const FAKE_KEY = 'e2e-fake-key-7f3a91c2d4'
const URL = 'https://llm.example.test/v1'

describe.skipIf(!enabled)('联调：回复模型的接口设置', () => {
  let app: App
  const status = (): Promise<ModelApiStatus> => app.js('console', 'window.wzk.getModelApi()')
  const save = (input: unknown): Promise<ModelApiStatus | { error: string }> =>
    app.js('console', `window.wzk.setModelApi(${JSON.stringify(input)}).catch((e) => ({ error: String(e && e.message || e) }))`)
  const file = (): string => join(app.userData, 'model-api.json')
  /** 用户数据目录里所有小文件的内容（找密钥原文有没有落到别处） */
  const allSmallFiles = (): string => {
    const out: string[] = []
    for (const name of readdirSync(app.userData, { withFileTypes: true })) {
      if (!name.isFile() || !/\.(json|jsonl|log|txt)$/.test(name.name)) continue
      out.push(readFileSync(join(app.userData, name.name), 'utf8'))
    }
    return out.join('\n')
  }

  beforeAll(async () => {
    requireBuild()
    app = await launchApp({ config: mockConfig() })
  })
  afterAll(async () => {
    await app?.close()
  })

  it('一开始没配：没有密钥，来源是“没配”', async () => {
    const s = await status()
    expect(s.hasKey).toBe(false)
    expect(s.source).toBe('none')
    expect(JSON.stringify(s)).not.toContain('key":"')
  })

  it('不是 https 的地址存不进去', async () => {
    const r = await save({ url: 'http://llm.example.test/v1', model: 'm', key: FAKE_KEY })
    expect(r).toHaveProperty('error')
    expect(JSON.stringify(r)).not.toContain(FAKE_KEY)
    expect(existsSync(file())).toBe(false)
  })

  it('保存以后：界面拿不回密钥，落盘文件里没有原文', async () => {
    const s = (await save({ url: URL, model: 'some-flash-model', key: FAKE_KEY })) as ModelApiStatus
    expect(s.url).toBe(URL)
    expect(s.model).toBe('some-flash-model')
    expect(JSON.stringify(s)).not.toContain(FAKE_KEY)
    if (!s.canStoreKey) {
      // 这台机器不能加密：不保存密钥，也不能明文落盘
      expect(s.hasKey).toBe(false)
    } else {
      expect(s.hasKey).toBe(true)
      expect(s.source).toBe('saved')
    }
    expect(allSmallFiles()).not.toContain(FAKE_KEY)
    expect(app.output()).not.toContain(FAKE_KEY)
    expect(JSON.stringify(app.logs())).not.toContain(FAKE_KEY)
  })

  it('不传密钥 = 不改；重启以后还在', async () => {
    const before = await status()
    const s = (await save({ url: URL, model: 'another-model' })) as ModelApiStatus
    expect(s.model).toBe('another-model')
    expect(s.hasKey).toBe(before.hasKey)
    const dataRoot = app.dataRoot
    await app.close({ keepData: true })
    app = await launchApp({ config: mockConfig(), dataRoot })
    const again = await status()
    expect(again.url).toBe(URL)
    expect(again.model).toBe('another-model')
    expect(again.hasKey).toBe(before.hasKey)
    expect(allSmallFiles()).not.toContain(FAKE_KEY)
  })

  it('清除密钥以后没有了', async () => {
    const s = (await save({ url: URL, model: 'another-model', key: '' })) as ModelApiStatus
    expect(s.hasKey).toBe(false)
  })

  it('语音识别、评论回复和判断意思各存各的模型，重启以后还在', async () => {
    const speech = (): Promise<string> => app.js('console', 'window.wzk.getAppSettings().then(s => s.asrModel)')
    const s = (await save({ url: URL, model: 'reply-model', intentModel: 'intent-model' })) as ModelApiStatus
    expect(s).toMatchObject({ model: 'reply-model', intentModel: 'intent-model' })
    expect(await speech()).toBe('paraformer-realtime-v2')
    expect(await app.js('console', "window.wzk.setAppSettings({ asrModel: 'fun-asr-realtime' })")).toMatchObject({ asrModel: 'fun-asr-realtime', needsRestart: false })
    expect(await status()).toEqual(s)
    expect(await app.js('console', "window.wzk.setAppSettings({ asrModel: 'reply-model' }).then(() => false, () => true)")).toBe(true)
    // 只改回复的模型，判断意思的不动
    expect(await save({ url: URL, model: 'reply-model-2' })).toMatchObject({ model: 'reply-model-2', intentModel: 'intent-model' })
    expect(await speech()).toBe('fun-asr-realtime')
    // 不是百炼的地址，不能借语音服务密钥
    expect(await save({ url: URL, model: 'reply-model-2', useAsrKey: true })).toHaveProperty('error')
    const dataRoot = app.dataRoot
    await app.close({ keepData: true })
    app = await launchApp({ config: mockConfig(), dataRoot })
    expect(await status()).toMatchObject({ url: URL, model: 'reply-model-2', intentModel: 'intent-model', useAsrKey: false, canUseAsrKey: false, hasKey: false })
    expect(await speech()).toBe('fun-asr-realtime')
    // 没有密钥，下面两个都不会发请求
    expect(await app.js('console', "window.wzk.testModelApi('intent')")).toMatchObject({ ok: false, message: expect.stringContaining('还没填 API Key') })
    expect(await app.js('console', 'window.wzk.listModels()')).toMatchObject({ ok: false, models: [], message: expect.stringContaining('还没填 API Key') })
  })

  it('DeepSeek 思考开关和后台配对在主进程可用，默认不连接', async () => {
    expect(await app.js('console', 'window.wzk.adminPair()')).toEqual({ address: '', online: false })
    const ds = { url: 'https://api.deepseek.com', model: 'deepseek-flash' }
    expect(await save({ ...ds, thinking: 'yes' })).toHaveProperty('error')
    expect(await save({ ...ds, thinking: true })).toMatchObject({ thinking: true })
    const dataRoot = app.dataRoot
    await app.close({ keepData: true })
    app = await launchApp({ config: mockConfig(), dataRoot })
    expect((await status()).thinking).toBe(true)
    await save({ ...ds, thinking: false })
    expect((await status()).thinking).toBeFalsy()
  })
})
