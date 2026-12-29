// @vitest-environment jsdom
/** “AI 模型”页在真实 DOM 里渲染：没保存时先存再试、密钥只写不读、两个开关各自确认 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelApiInput, ModelApiStatus, ModelApiTestResult, ModelHealth, ModelListResult, SessionConfig } from '@shared/types'
import { defaultConfig } from '../../main/config/sanitize'
import { AiPanel } from './AiPanel'
import { BAILIAN_URL, MEDIA_INTENT_CONFIRM } from './aiLogic'
import { INTENT_MODEL_CONFIRM } from './logic'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NONE: ModelApiStatus = { url: '', model: '', hasKey: false, canStoreKey: true, source: 'none' }
const SAVED: ModelApiStatus = { url: 'https://llm.example.test/v1', model: 'm1', hasKey: true, canStoreKey: true, source: 'saved' }

let host: HTMLDivElement
let root: Root
let calls: string[]
let sent: ModelApiInput[]
let onIntent: ReturnType<typeof vi.fn<(next: NonNullable<SessionConfig['voiceIntentModel']>) => void>>

async function open(status: ModelApiStatus, o: { hasAsrKey?: boolean; test?: ModelApiTestResult; list?: ModelListResult; saveError?: string; intent?: SessionConfig['voiceIntentModel'] } = {}) {
  ;(window as { wzk?: unknown }).wzk = {
    getModelApi: async () => status,
    setModelApi: async (input: ModelApiInput) => {
      calls.push('save')
      sent.push(input)
      if (o.saveError) throw new Error(`Error invoking remote method 'modelApi:set': Error: ${o.saveError}`)
      return { ...SAVED, url: input.url, model: input.model, intentModel: input.intentModel || undefined, useAsrKey: input.useAsrKey, thinking: input.thinking }
    },
    testModelApi: async (purpose: string) => {
      calls.push(`test:${purpose}`)
      return o.test ?? { ok: true, message: '通了', ms: 300 }
    },
    listModels: async () => {
      calls.push('list')
      return o.list ?? { ok: true, models: ['m1', 'm2'] }
    },
    getAppSettings: async () => ({ hasAsrKey: o.hasAsrKey === true, asrModel: 'paraformer-realtime-v2' }),
    setAppSettings: vi.fn(async (input) => ({ hasAsrKey: o.hasAsrKey === true, ...input }))
  }
  await act(async () => root.render(h(AiPanel, { config: { ...defaultConfig(), voiceIntentModel: o.intent ?? { enabled: false } }, onIntent })))
  await act(async () => undefined)
}
const button = (text: string, nth = 0): HTMLButtonElement => [...host.querySelectorAll('button')].filter((b) => b.textContent === text)[nth]!
const click = (el: HTMLElement): Promise<void> => act(async () => el.click())
const type = (el: HTMLInputElement, value: string): Promise<void> =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  calls = []
  sent = []
  onIntent = vi.fn()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  delete (window as { wzk?: unknown }).wzk
  vi.restoreAllMocks()
})

describe('接口和模型', () => {
  const speech = () => host.querySelector<HTMLSelectElement>('select[aria-label="语音识别用的模型"]')!
  const selectSpeech = (value: string) => act(async () => {
    speech().value = value
    speech().dispatchEvent(new Event('change', { bubbles: true }))
  })

  it('语音和评论分别显示当前模型，改一项只保存一项，取消不改变已保存的值', async () => {
    await open({ ...SAVED, intentModel: 'judge' }, { hasAsrKey: true })
    expect(speech().value).toBe('paraformer-realtime-v2')
    expect(host.textContent).toContain('当前模型：m1')
    await selectSpeech('fun-asr-realtime')
    expect(host.textContent).toContain('当前模型：paraformer-realtime-v2')
    await click(button('保存接口和模型'))
    expect(window.wzk.setAppSettings).toHaveBeenCalledWith({ asrModel: 'fun-asr-realtime' })
    expect(sent).toEqual([])
    expect(host.textContent).toContain('当前模型：fun-asr-realtime')
    await type(host.querySelector('input[aria-label="回复评论用的模型"]')!, 'm2')
    await click(button('保存接口和模型'))
    expect(sent).toEqual([{ url: SAVED.url, model: 'm2', intentModel: 'judge', useAsrKey: false }])
    expect(host.textContent).toContain('当前模型：m2')
    expect(speech().value).toBe('fun-asr-realtime')
    await selectSpeech('paraformer-realtime-v2')
    await click(button('取消修改'))
    expect(speech().value).toBe('fun-asr-realtime')
    expect(window.wzk.setAppSettings).toHaveBeenCalledTimes(1)
  })

  it.each([NONE, { ...SAVED, source: 'env' as const }])('只存语音不能覆盖 $source 的评论配置', async (status) => {
    await open(status)
    await selectSpeech('fun-asr-realtime')
    await click(button('保存接口和模型'))
    expect(sent).toEqual([])
    expect(window.wzk.setAppSettings).toHaveBeenCalledWith({ asrModel: 'fun-asr-realtime' })
    expect(host.textContent).toContain('当前模型：fun-asr-realtime')
  })

  it('两项一起保存时语音写入失败，显示实际结果，重试时只保存语音', async () => {
    await open(SAVED)
    vi.mocked(window.wzk.setAppSettings).mockRejectedValueOnce(new Error('写入失败'))
    await selectSpeech('fun-asr-realtime')
    await type(host.querySelector('input[aria-label="回复评论用的模型"]')!, 'm2')
    await click(button('保存接口和模型'))
    expect(host.textContent).toContain('当前模型：m2')
    expect(host.textContent).toContain('当前模型：paraformer-realtime-v2')
    expect(host.textContent).toContain('语音识别模型没保存')
    await click(button('保存接口和模型'))
    expect(host.textContent).toContain('当前模型：fun-asr-realtime')
    expect(sent).toHaveLength(1)
  })

  it('第一次用、语音密钥填过：不用填东西，点一下先存再试', async () => {
    await open(NONE, { hasAsrKey: true })
    await click(button('保存并试一下'))
    expect(calls).toEqual(['save', 'test:reply'])
    expect(sent[0]).toEqual({ url: BAILIAN_URL, model: 'qwen-flash', intentModel: '', useAsrKey: true })
    expect(host.textContent).toMatch(/通了（用了 300 毫秒）/)
    expect(button('试一下')).toBeTruthy()
  })
  it('没填密钥：试不了，说清原因，语音密钥那项选不了', async () => {
    await open(NONE)
    expect(button('保存并试一下').disabled).toBe(true)
    expect(host.textContent).toMatch(/还没填密钥，模型用不了/)
    expect(host.textContent).toMatch(/先到“这台电脑”页填/)
    expect(host.querySelector<HTMLInputElement>('input[name="ai-key-source"]')!.disabled).toBe(true)
  })
  it('已保存：直接试，不再存；没通的说明显示出来', async () => {
    await open(SAVED, { test: { ok: false, message: '密钥不对', ms: 80 } })
    await click(button('试一下', 1))
    expect(calls).toEqual(['test:intent'])
    expect(host.textContent).toMatch(/密钥不对/)
  })
  it('没存成就不试', async () => {
    await open(SAVED, { saveError: '接口地址格式不对' })
    await type(host.querySelector('input[aria-label="接口地址"]')!, 'https://llm.example.test/v2')
    await click(button('保存并试一下'))
    expect(calls).toEqual(['save'])
    expect(host.textContent).toMatch(/没保存：接口地址格式不对/)
  })
  it('更换密钥：存完回到“已填”，页面上没有原文', async () => {
    await open(SAVED)
    await click(button('更换'))
    await type(host.querySelector('input[type="password"]')!, 'fake-key-for-test')
    await click(button('保存接口和模型'))
    expect(sent[0]!.key).toBe('fake-key-for-test')
    expect(host.querySelector('input[type="password"]')).toBeNull()
    expect(host.innerHTML).not.toContain('fake-key-for-test')
    expect(host.textContent).toMatch(/已填/)
  })
  it('评论模型列表不混入语音识别模型，选中的文字模型填入回复框', async () => {
    await open(SAVED, { list: { ok: true, models: ['m1', 'fun-asr-realtime', 'paraformer-realtime-v2', 'm2'] } })
    await click(button('读取可选模型'))
    await click(button('▾'))
    const options = [...host.querySelectorAll<HTMLElement>('[role="option"]')]
    expect(options.map((x) => x.textContent)).toEqual(['m1', 'm2'])
    await click(options[1]!)
    expect(host.querySelector<HTMLInputElement>('input[aria-label="回复评论用的模型"]')!.value).toBe('m2')
    expect(host.textContent).toMatch(/有没保存的修改/)
  })
  it('模型名空着也能存、能读列表；试不了，提示还没选模型', async () => {
    await open(SAVED)
    await type(host.querySelector('input[aria-label="回复评论用的模型"]')!, '')
    expect(host.textContent).toMatch(/还没选模型，评论回复用不了模型起草/)
    expect(button('保存并试一下').disabled).toBe(true)
    await click(button('保存并读取可选模型'))
    expect(calls).toEqual(['save', 'list'])
    expect(sent[0]!.model).toBe('')
  })
  it('选了借用、语音密钥后来没了：说去“这台电脑”页填', async () => {
    await open({ ...SAVED, url: BAILIAN_URL, useAsrKey: true, canUseAsrKey: false, hasKey: false })
    expect(host.textContent).toMatch(/语音服务的密钥还没填。先到“这台电脑”页填/)
    expect(button('试一下').disabled).toBe(true)
  })
  it('读不到列表：说原因', async () => {
    await open(SAVED, { list: { ok: false, models: [], message: '这家不提供列表' } })
    await click(button('读取可选模型'))
    expect(host.textContent).toMatch(/这家不提供列表。可以直接手填/)
  })
})

describe('一直挂着、切走再切回来', () => {
  let dirty: boolean[]
  let live: { status: ModelApiStatus; hasAsrKey: boolean }
  const key = (): HTMLInputElement | null => host.querySelector('input[type="password"]')
  const show = (active: boolean): Promise<void> =>
    act(async () => root.render(h(AiPanel, { config: defaultConfig(), onIntent, active, onDirtyChange: (d: boolean) => void dirty.push(d) })))
  /** 先打开一次；之后 live 里的值就是主进程现在的状态 */
  const start = async (status: ModelApiStatus, hasAsrKey = false): Promise<void> => {
    await open(status, { hasAsrKey })
    act(() => root.unmount())
    root = createRoot(host)
    live = { status, hasAsrKey }
    const wzk = (window as unknown as { wzk: Record<string, unknown> }).wzk
    wzk['getModelApi'] = vi.fn(async () => ({ ...live.status }))
    wzk['getAppSettings'] = vi.fn(async () => ({ hasAsrKey: live.hasAsrKey }))
    dirty = []
    await show(true)
  }

  it('没改过：切回来按新状态显示，不报成有修改', async () => {
    await start(NONE)
    await show(false)
    live.hasAsrKey = true
    await show(true)
    const own = host.querySelectorAll<HTMLInputElement>('input[name="ai-key-source"]')
    expect(own[0]!.checked).toBe(true)
    expect(own[0]!.disabled).toBe(false)
    expect(dirty).toEqual([])
  })
  it('有没保存的修改：草稿和填了一半的密钥都留着，状态照样更新', async () => {
    await start(NONE)
    await type(key()!, 'fake-key-draft')
    expect(dirty).toEqual([true])
    await show(false)
    live.hasAsrKey = true
    await show(true)
    expect(key()!.value).toBe('fake-key-draft')
    expect(host.querySelector<HTMLInputElement>('input[name="ai-key-source"]')!.disabled).toBe(false)
    expect(dirty).toEqual([true])
  })
  it('只在重新看见时读，隐藏时不读', async () => {
    await start(SAVED)
    const wzk = (window as unknown as { wzk: Record<string, ReturnType<typeof vi.fn>> }).wzk
    await show(false)
    expect([wzk['getModelApi']!.mock.calls.length, wzk['getAppSettings']!.mock.calls.length]).toEqual([1, 1])
    await show(true)
    expect([wzk['getModelApi']!.mock.calls.length, wzk['getAppSettings']!.mock.calls.length]).toEqual([2, 2])
  })
  it('保存成功后清空密钥、回调 false；点“取消修改”也一样', async () => {
    await start(SAVED)
    await click(button('更换'))
    await type(key()!, 'fake-key-1')
    await click(button('保存接口和模型'))
    expect(key()).toBeNull()
    expect(dirty).toEqual([true, false])
    await click(button('更换'))
    await type(key()!, 'fake-key-2')
    await click(button('取消修改'))
    expect(key()).toBeNull()
    expect(sent).toHaveLength(1)
    expect(dirty).toEqual([true, false, true, false])
    await click(button('更换'))
    expect(key()!.value).toBe('')
  })
  it('没存成：密钥和修改都留着', async () => {
    await start(SAVED)
    ;(window as unknown as { wzk: Record<string, unknown> }).wzk['setModelApi'] = async () => {
      throw new Error('存不了')
    }
    await click(button('更换'))
    await type(key()!, 'fake-key-1')
    await click(button('保存接口和模型'))
    expect(key()!.value).toBe('fake-key-1')
    expect(dirty).toEqual([true])
  })
  it('卸载时回调 false', async () => {
    await start(SAVED)
    await type(host.querySelector('input[aria-label="回复评论用的模型"]')!, 'm9')
    act(() => root.unmount())
    root = createRoot(host)
    expect(dirty).toEqual([true, false])
  })
})

describe('判断口令用的模型：找得到、看得出通没通', () => {
  const row = (): HTMLElement => [...host.querySelectorAll<HTMLElement>('.ai-model')].find((r) => r.textContent!.includes('判断口令和播素材'))!
  let health: ModelHealth
  const show = async (focus = 0): Promise<void> => {
    ;(window as unknown as { wzk: Record<string, unknown> }).wzk['getModelHealth'] = async () => health
    await act(async () => root.render(h(AiPanel, { config: defaultConfig(), onIntent, focus })))
    await act(async () => undefined)
  }

  it('这一格写着现在用哪个、最近为什么没答上来，旁边就有“试一下”；看着的时候跟着更新', async () => {
    vi.useFakeTimers()
    try {
      health = { explain: { model: 'm1', host: 'llm.example.test', since: 0, ok: 0, failed: 4, failStreak: 4, oftenSlow: false, lastFail: { at: 0, why: '没按时答，等了 1.5 秒还没答完（上限 1.5 秒）', fix: '多半是这个模型太慢，换个快的' } } }
      await open(SAVED)
      act(() => root.unmount())
      root = createRoot(host)
      await show()
      expect(row().textContent).toContain('当前模型：m1')
      expect(row().textContent).toMatch(/讲解口令：.*没答上来，已经连着 4 次。原因：没按时答.*换个快的/)
      expect([...row().querySelectorAll('button')].map((b) => b.textContent)).toContain('试一下')
      health = { explain: { model: 'm1', host: 'llm.example.test', since: 0, ok: 1, failed: 4, failStreak: 0, oftenSlow: false, lastOk: { at: 1, ms: 700 } } }
      await act(async () => vi.advanceTimersByTimeAsync(3000))
      expect(row().textContent).toMatch(/答上来了，用了 0\.7 秒/)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([['reply', 0], ['intent', 1]] as const)('点“试一下”通过了：“已经连着几次没答上来”当场就没了，不和“通了”一起挂着（%s）', async (_purpose, nth) => {
    const bad = { model: 'm1', host: 'llm.example.test', since: 0, ok: 0, failed: 5, failStreak: 5, oftenSlow: false, lastFail: { at: 0, why: '密钥没有权限用这个模型（HTTP 403）', fix: '换个模型' } }
    health = { reply: bad, explain: bad }
    await open(SAVED)
    act(() => root.unmount())
    root = createRoot(host)
    await show()
    const cell = (): string => host.querySelectorAll('.ai-model')[nth + 1]!.textContent!
    expect(cell()).toContain('已经连着 5 次')
    ;(window as unknown as { wzk: Record<string, unknown> }).wzk['testModelApi'] = async () => {
      health = { reply: { ...bad, failStreak: 0 }, explain: { ...bad, failStreak: 0 } }
      return { ok: true, message: '通了', ms: 300 }
    }
    await click(button('试一下', nth))
    expect(cell()).toContain('通了')
    expect(cell()).not.toContain('已经连着')
  })

  it('从告警过来：滚到这一格、亮几秒；再点一次还会亮；自己翻到这一页不亮', async () => {
    vi.useFakeTimers()
    const scrolled = vi.fn()
    ;(HTMLElement.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView = function (this: HTMLElement) {
      scrolled(this.textContent!.includes('判断口令和播素材'))
    }
    try {
      health = {}
      await open(SAVED)
      await show(0)
      expect(row().classList.contains('lit')).toBe(false)
      for (const n of [1, 2]) {
        await show(n)
        expect(row().classList.contains('lit')).toBe(true)
        expect(scrolled).toHaveBeenCalledTimes(n)
        await act(async () => vi.advanceTimersByTimeAsync(6000))
        expect(row().classList.contains('lit')).toBe(false)
      }
      expect(scrolled).toHaveBeenLastCalledWith(true)
    } finally {
      vi.useRealTimers()
      delete (HTMLElement.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView
    }
  })

  it('和评论回复分开选、还没选：占位字的叫法和上面那一格的名字一样', async () => {
    await open(SAVED)
    await click(row().querySelector<HTMLElement>('.ai-same input')!)
    expect(row().querySelector<HTMLInputElement>('input[aria-label="判断主播意思用的模型"]')!.placeholder).toBe('没选就用评论回复的那个')
  })

  it('旧版主程序没有这个：照常显示，不出错', async () => {
    await open(SAVED)
    expect(row().textContent).toContain('当前模型：m1')
    expect(row().querySelector('.ai-health')).toBeNull()
  })
})

describe('两个开关', () => {
  const switches = (): HTMLInputElement[] => [...host.querySelectorAll<HTMLInputElement>('input[role="switch"]')]
  it('打开各自确认，另一个开关的值保留', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await open(SAVED, { intent: { enabled: true } })
    await click(switches()[1]!)
    expect(confirm).toHaveBeenLastCalledWith(MEDIA_INTENT_CONFIRM)
    expect(onIntent).toHaveBeenLastCalledWith({ enabled: true, media: true })
    await open(SAVED, { intent: { enabled: false, media: true } })
    await click(switches()[0]!)
    expect(confirm).toHaveBeenLastCalledWith(INTENT_MODEL_CONFIRM)
    expect(onIntent).toHaveBeenLastCalledWith({ enabled: true, media: true })
  })
  it('确认框点了取消就不改；关掉不用确认', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await open(SAVED, { intent: { enabled: true, media: false } })
    await click(switches()[1]!)
    expect(onIntent).not.toHaveBeenCalled()
    await click(switches()[0]!)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(onIntent).toHaveBeenLastCalledWith({ enabled: false })
  })
  it('接口没配好：两个开关旁都提示不会生效', async () => {
    await open(NONE, { intent: { enabled: true } })
    expect(host.textContent).toMatch(/接口或模型还没配好，现在不会生效/)
    expect(host.textContent).toMatch(/接口或模型还没配好，打开了也不会生效/)
  })
})

it('DeepSeek 开着深度思考，试一下太慢：说先关掉它；没开着的、判断口令的照旧说换模型', async () => {
  const deepseek = { ...SAVED, url: 'https://api.deepseek.com', model: 'deepseek-flash' }
  const said = async (thinking: boolean, nth: number): Promise<string> => {
    await open({ ...deepseek, thinking }, { test: { ok: true, message: '通了', ms: 6000 } })
    await click(button('试一下', nth))
    const text = host.querySelectorAll('.ai-model')[nth + 1]!.querySelector('.ai-result')!.textContent!
    act(() => root.unmount())
    root = createRoot(host)
    return text
  }
  expect(await said(true, 0)).toContain('先关掉上面的“深度思考”再试')
  expect(await said(true, 1)).toContain('建议换个更快的模型')
  expect(await said(false, 0)).toContain('建议换个更快的模型')
})

it('DeepSeek 开关默认关闭，手动切换保存生效', async () => {
  await open({ ...SAVED, url: 'https://api.deepseek.com', model: 'deepseek-flash' })
  const toggle = [...host.querySelectorAll('label')].find(l => l.textContent?.includes('深度思考'))!.querySelector('input')!
  expect(toggle.checked).toBe(false)
  await click(toggle)
  await click(button('保存接口和模型'))
  expect(sent[0]).toMatchObject({ thinking: true })
  expect(toggle.checked).toBe(true)
  await click(toggle)
  await click(button('保存接口和模型'))
  expect(sent[1]).toMatchObject({ thinking: false })
})
