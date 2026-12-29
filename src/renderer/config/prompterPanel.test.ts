// @vitest-environment jsdom
/** “提词屏”一页：开关发出的改动、选 OBS 来源、旧版主程序没有接口时不崩 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PRODUCT_CARD } from '@shared/productCard'
import { DEFAULT_PROMPTER_PRESETS, PROMPTER_MESSAGE_MAX, PROMPTER_PRESETS_MAX, type PrompterPreset } from '@shared/prompterMessage'
import { DEFAULT_PROMPTER_SCREEN, type ObsSourceList, type PrompterScreenConfig } from '@shared/prompterScreen'
import type { SessionConfig } from '@shared/types'
import { defaultConfig } from '../../main/config/sanitize'
import { hasPrompterScreenApi, obsFpsOptions, obsSourceOptions } from './logic'
import { PrompterPanel } from './PrompterPanel'

const LIST: ObsSourceList = { ok: true, scenes: ['主场景', '素材'], inputs: ['小动画'] }
const DOWN: ObsSourceList = { ok: false, message: '没连上 OBS', scenes: [], inputs: [] }
const listObsSources = vi.fn(async (): Promise<ObsSourceList> => LIST)
const openWindow = vi.fn(async () => undefined)
const onPatch = vi.fn<(p: Partial<SessionConfig>) => void>()
const onGo = vi.fn()
let mediaStatus: (s: unknown) => void

let host: HTMLDivElement
let root: Root
const configWith = (patch: Partial<PrompterScreenConfig> = {}, rest: Partial<SessionConfig> = {}): SessionConfig => ({ ...defaultConfig(), prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, ...patch }, ...rest })
const source = (patch: Partial<PrompterScreenConfig['obs']> = {}): SessionConfig => configWith({ obs: { enabled: true, mode: 'source', source: '', fps: 10, ...patch } })
const panel = (config: SessionConfig) => h(PrompterPanel, { config, onPatch, onGo })
const render = (config: SessionConfig) => act(async () => root.render(panel(config)))
const toggle = (label: string): HTMLInputElement => [...host.querySelectorAll('label')].find((l) => l.querySelector('b')?.textContent === label)!.querySelector('input')!
const button = (text: string): HTMLButtonElement => [...host.querySelectorAll('button')].find((b) => b.textContent === text)!
const select = (): HTMLSelectElement => host.querySelector('select[aria-label^="看 OBS"]')!
const click = (el: HTMLElement) => act(async () => el.click())

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('wzk', { openWindow })
  vi.stubGlobal('wzkPrompter', { listObsSources, messages: {}, productCard: {} })
  vi.stubGlobal('wzkMedia', {
    onStatus: (l: (s: unknown) => void) => {
      mediaStatus = l
      return () => undefined
    }
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  listObsSources.mockImplementation(async () => LIST)
})

describe('评论和下单提示', () => {
  it('打开提词屏；三个开关各发各的改动，别的设置不动', async () => {
    await render(configWith())
    await click(button('打开提词屏'))
    expect(openWindow).toHaveBeenCalledWith('prompter')
    await click(toggle('实时评论'))
    expect(onPatch).toHaveBeenLastCalledWith({ prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, liveComments: { enabled: false, showUser: true } } })
    await click(toggle('评论前面显示昵称'))
    expect(onPatch).toHaveBeenLastCalledWith({ prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, liveComments: { enabled: true, showUser: false } } })
    await click(toggle('下单提示'))
    expect(onPatch).toHaveBeenLastCalledWith({ prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, orderAlert: { enabled: false } } })
  })
  it('实时评论关着时，昵称开关置灰', async () => {
    await render(configWith({ liveComments: { enabled: false, showUser: true } }))
    expect(toggle('评论前面显示昵称').disabled).toBe(true)
  })
  it('软件不会自己连大屏时，下单提示下面说明', () => {
    const note = '要你自己打开直播大屏'
    const rank = defaultConfig().prompterProductRank!
    expect(renderToStaticMarkup(panel(configWith()))).not.toContain(note)
    expect(renderToStaticMarkup(panel(configWith({}, { prompterProductRank: { ...rank, autoConnect: false } })))).toContain(note)
    expect(renderToStaticMarkup(panel(configWith({}, { prompterProductRank: { ...rank, enabled: false } })))).not.toContain(note)
    expect(renderToStaticMarkup(panel(configWith({ orderAlert: { enabled: false } }, { prompterProductRank: { ...rank, enabled: false } })))).not.toContain(note)
  })
})

describe('弹商品信息', () => {
  const seconds = (): HTMLInputElement => host.querySelector('input[aria-label="商品信息显示几秒"]')!
  const enterSeconds = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(seconds(), value)
      seconds().dispatchEvent(new Event('input', { bubbles: true }))
      seconds().dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    })
  it('默认 5 秒、不自动弹；改哪个发哪个，别的设置不动', async () => {
    await render(configWith())
    expect(seconds().value).toBe('5')
    expect(toggle('换商品时自动弹一次').checked).toBe(false)
    await click(toggle('换商品时自动弹一次'))
    expect(onPatch).toHaveBeenLastCalledWith({ prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, productCard: { seconds: 5, autoOnSwitch: true } } })
    await enterSeconds('12')
    expect(onPatch).toHaveBeenLastCalledWith({ prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, productCard: { seconds: 12, autoOnSwitch: false } } })
    expect(DEFAULT_PRODUCT_CARD).toEqual({ seconds: 5, autoOnSwitch: false })
  })
  it('超出 3–30 的标出来；清空不算改', async () => {
    await render(configWith({ productCard: { seconds: 99, autoOnSwitch: false } }))
    expect(seconds().getAttribute('aria-invalid')).toBe('true')
    expect(host.textContent).toContain('超出能填的范围，保存时会自动改到范围内')
    await enterSeconds('')
    expect(onPatch).not.toHaveBeenCalled()
  })
  it('旧版主程序没有这个功能：说要升级，不给改', () => {
    vi.stubGlobal('wzkPrompter', { listObsSources, messages: {} })
    const html = renderToStaticMarkup(panel(configWith()))
    expect(html).toContain('现在装的这一版还不能弹商品信息')
    expect(html).not.toContain('商品信息显示几秒')
  })
})

describe('中控发给主播的话', () => {
  const input = (label: string): HTMLInputElement => host.querySelector(`input[aria-label="${label}"]`)!
  const byLabel = (label: string): HTMLElement => host.querySelector(`[aria-label="${label}"]`)!
  const texts = () => [...host.querySelectorAll<HTMLInputElement>('input[aria-label^="第"]')].map((i) => i.value)
  /** 像真的打字一样：改掉框里的内容，光标停在最后 */
  const type = (el: HTMLInputElement, value: string, isComposing = false) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
      el.setSelectionRange(value.length, value.length)
      el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing }))
    })
  const leave = (el: HTMLInputElement) => act(async () => void el.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
  const enter = (el: HTMLInputElement, init: KeyboardEventInit = {}) => act(async () => void el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...init })))
  const own = (list: PrompterPreset[]) => configWith({ messages: { presets: list } })
  const A: PrompterPreset = { id: 'a', text: '慢一点', level: 'normal' }
  const B: PrompterPreset = { id: 'b', text: '先别讲', level: 'urgent' }
  const sent = () => onPatch.mock.lastCall![0].prompterScreen!

  it('没改过就列出自带的 8 条，不能点恢复；改一条就存成自己的一份，别的设置不动，自带的那份不被改', async () => {
    const before = structuredClone(DEFAULT_PROMPTER_PRESETS)
    await render(configWith())
    expect(texts()).toEqual(before.map((p) => p.text))
    expect(button('恢复自带的 8 条').disabled).toBe(true)
    await type(input('第 1 条'), '再慢一点')
    expect(onPatch).not.toHaveBeenCalled()
    await leave(input('第 1 条'))
    expect(sent()).toEqual({ ...DEFAULT_PROMPTER_SCREEN, messages: { presets: [{ ...before[0], text: '再慢一点' }, ...before.slice(1)] } })
    expect(DEFAULT_PROMPTER_PRESETS).toEqual(before)
  })
  it('上移、下移、删除、普通和紧急；第一条不能上移，最后一条不能下移', async () => {
    await render(own([A, B]))
    expect((byLabel('第 1 条上移') as HTMLButtonElement).disabled).toBe(true)
    expect((byLabel('第 2 条下移') as HTMLButtonElement).disabled).toBe(true)
    await click(byLabel('第 2 条上移'))
    expect(sent().messages!.presets).toEqual([B, A])
    await click(byLabel('第 1 条下移'))
    expect(sent().messages!.presets).toEqual([B, A])
    await click(byLabel('删除第 1 条'))
    expect(sent().messages!.presets).toEqual([B])
    const level = byLabel('第 1 条普通还是紧急') as HTMLSelectElement
    await act(async () => {
      level.value = 'urgent'
      level.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(sent().messages!.presets).toEqual([{ ...A, level: 'urgent' }, B])
  })
  it('文字清空等于删掉；没改、只多了空格都不算改动', async () => {
    await render(own([A, B]))
    await leave(input('第 1 条'))
    await type(input('第 1 条'), ' 慢一点 ')
    await leave(input('第 1 条'))
    expect(onPatch).not.toHaveBeenCalled()
    expect(input('第 1 条').value).toBe('慢一点')
    await type(input('第 1 条'), '  ')
    await leave(input('第 1 条'))
    expect(sent().messages).toEqual({ presets: [B] })
  })
  it('删光了：存的是空的，不会变回自带的；可以恢复，恢复后就是没改过', async () => {
    const confirm = vi.fn(() => false)
    vi.stubGlobal('confirm', confirm)
    await render(own([A]))
    await click(byLabel('删除第 1 条'))
    expect(sent().messages).toEqual({ presets: [] })
    await click(button('恢复自带的 8 条'))
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(onPatch).toHaveBeenCalledTimes(1)

    await render(own([]))
    expect(texts()).toEqual([])
    expect(host.textContent).toContain('一条都没有了')
    await click(button('恢复自带的 8 条'))
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(sent().messages).toBeUndefined()
  })
  it('加一句：回车或离开都加到最后，框清空；空的不加；拼音没上屏的回车不算', async () => {
    await render(own([A]))
    const add = input('加一句')
    await enter(add)
    await leave(add)
    await type(add, 'zaimanyidian', true)
    await enter(add, { isComposing: true })
    expect(onPatch).not.toHaveBeenCalled()
    await type(add, ' 声音大点 ')
    await enter(add)
    expect(sent().messages!.presets).toEqual([A, { id: expect.stringMatching(/^msg-/), text: '声音大点', level: 'normal' }])
    expect(add.value).toBe('')
    await leave(add)
    expect(onPatch).toHaveBeenCalledTimes(1)
    await type(add, '看一下镜头')
    await leave(add)
    expect(onPatch).toHaveBeenCalledTimes(2)
  })
  const point = (type: string, el: Element, init: PointerEventInit = {}) => act(async () => void el.dispatchEvent(new PointerEvent(type, { bubbles: true, ...init })))
  it('按着鼠标离开：松开才增删行，不然下面的内容一移动就点不中；赶在 click 之前交上去', async () => {
    const order: string[] = []
    onPatch.mockImplementation(() => void order.push('交上去'))
    await render(own([A, B]))
    const target = toggle('在提词屏上显示 OBS 的画面')
    target.addEventListener('click', () => order.push('click'))
    const add = input('加一句')
    await type(add, '看镜头')
    await point('pointerdown', target)
    await leave(add)
    expect(order).toEqual([])
    await point('pointerup', target)
    await click(target)
    expect(order.slice(0, 2)).toEqual(['交上去', 'click'])
    expect(onPatch.mock.calls[0]![0].prompterScreen!.messages!.presets.map((p) => p.text)).toEqual(['慢一点', '先别讲', '看镜头'])

    onPatch.mockReset()
    await type(input('第 1 条'), '')
    await point('pointerdown', byLabel('删除第 2 条'))
    await leave(input('第 1 条'))
    expect(onPatch).not.toHaveBeenCalled()
    await point('pointercancel', byLabel('删除第 2 条'))
    expect(sent().messages).toEqual({ presets: [B] })
    await point('pointerup', document.body)
    expect(onPatch).toHaveBeenCalledTimes(1)
  })
  it('按的是下拉框或右键：不等松开，马上交', async () => {
    await render(own([A, B]))
    await type(input('第 1 条'), '')
    await point('pointerdown', byLabel('第 2 条普通还是紧急'))
    await leave(input('第 1 条'))
    expect(onPatch).toHaveBeenCalledTimes(1)
    await type(input('加一句'), '看镜头')
    await point('pointerdown', document.body, { button: 2 })
    await leave(input('加一句'))
    expect(onPatch).toHaveBeenCalledTimes(2)
  })
  it('切到别的软件（光标还在框里）：不增删行，回来接着写；改到一半的照交', async () => {
    await render(own([A, B]))
    const add = input('加一句')
    add.focus()
    await type(add, '先讲')
    await leave(add)
    expect(onPatch).not.toHaveBeenCalled()
    expect(add.value).toBe('先讲')
    await type(add, '先讲价格')
    await act(async () => add.blur())
    expect(sent().messages!.presets.map((p) => p.text)).toEqual(['慢一点', '先别讲', '先讲价格'])

    onPatch.mockClear()
    const second = input('第 2 条')
    second.focus()
    await type(second, '')
    await leave(second)
    expect(onPatch).not.toHaveBeenCalled()
    await type(second, '价格先别报')
    await leave(second)
    expect(sent().messages!.presets).toEqual([A, { ...B, text: '价格先别报' }])
  })
  it('满了就没有“加一句”，说明上限', async () => {
    await render(own(Array.from({ length: PROMPTER_PRESETS_MAX }, (_, i) => ({ ...A, id: `m${i}` }))))
    expect(input('加一句')).toBeNull()
    expect(host.textContent).toContain(`最多 ${PROMPTER_PRESETS_MAX} 条`)
  })
  it('打字就拦在 40 个字，表情算一个字；拼音没上屏时不拦，上屏了再拦', async () => {
    const max = '😀'.repeat(PROMPTER_MESSAGE_MAX)
    await render(own([A]))
    const el = input('第 1 条')
    await type(el, max)
    expect(el.value).toBe(max)
    expect(host.textContent).not.toContain('多出来的没加进去')
    await type(el, `${max}字`)
    expect(el.value).toBe(max)
    expect(host.textContent).toContain(`最多 ${PROMPTER_MESSAGE_MAX} 个字，多出来的没加进去`)

    const pinyin = `${'字'.repeat(38)}shengyin`
    await type(el, pinyin, true)
    expect(el.value).toBe(pinyin)
    await type(el, `${'字'.repeat(38)}声音大`, true)
    await act(async () => void el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })))
    expect(el.value).toBe(`${'字'.repeat(38)}声音`)
    await leave(el)
    expect(sent().messages!.presets[0]!.text).toBe(`${'字'.repeat(38)}声音`)
  })
  it('字数的提醒离开就收；文字被换掉（放弃修改、恢复自带）也收', async () => {
    const note = '多出来的没加进去'
    const long = '字'.repeat(PROMPTER_MESSAGE_MAX + 1)
    await render(own([A]))
    await type(input('第 1 条'), long)
    expect(host.textContent).toContain(note)
    await leave(input('第 1 条'))
    expect(host.textContent).not.toContain(note)
    await type(input('第 1 条'), long)
    await render(own([{ ...A, text: '快一点' }]))
    expect(input('第 1 条').value).toBe('快一点')
    expect(host.textContent).not.toContain(note)
  })
  it('这一版主程序还不能发：提示升级，不给改（改了也存不住）', async () => {
    vi.stubGlobal('wzkPrompter', { listObsSources })
    await render(configWith())
    expect(host.textContent).toContain('现在装的这一版还不能给主播发消息，升级软件后才能用')
    expect(texts()).toEqual([])
    expect(input('加一句')).toBeNull()
  })
})

describe('OBS 画面', () => {
  it('关着时只有开关；整个直播画面要提醒启动虚拟摄像机，不去读来源', async () => {
    await render(configWith())
    expect(host.querySelector('input[name="obsPictureMode"]')).toBeNull()
    await click(toggle('在提词屏上显示 OBS 的画面'))
    expect(onPatch).toHaveBeenLastCalledWith({ prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, obs: { ...DEFAULT_PROMPTER_SCREEN.obs, enabled: true } } })
    await render(source({ mode: 'camera' }))
    expect(host.textContent).toContain('启动虚拟摄像机')
    expect(select()).toBeNull()
    expect(listObsSources).not.toHaveBeenCalled()
    await click(toggle('OBS 里的某个场景或来源'))
    expect(onPatch.mock.lastCall![0].prompterScreen!.obs.mode).toBe('source')
  })
  it('来源分场景、来源两组，第一项是跟着现在的场景；选了就发出改动', async () => {
    await render(source())
    expect(select().options[0]!.textContent).toBe('跟着 OBS 现在的场景')
    expect([...select().querySelectorAll('optgroup')].map((g) => [g.label, [...g.children].map((o) => o.textContent)])).toEqual([
      ['场景', ['主场景', '素材']],
      ['来源', ['小动画']]
    ])
    await act(async () => {
      select().value = '小动画'
      select().dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(onPatch.mock.lastCall![0].prompterScreen!.obs).toEqual({ enabled: true, mode: 'source', source: '小动画', fps: 10 })
    await click(button('重新读取'))
    expect(listObsSources).toHaveBeenCalledTimes(2)
  })
  it('保存过的名字 OBS 里没有：照样选中它，标明没找到', async () => {
    await render(source({ source: '旧动画' }))
    expect(select().value).toBe('旧动画')
    expect(select().selectedOptions[0]!.textContent).toBe('旧动画（OBS 里没找到）')
    expect(host.textContent).toContain('提词屏上不会有画面')
  })
  it('没连上：写原因，给去“播素材”页的按钮；这时不说“没找到”。连上以后自己重读', async () => {
    listObsSources.mockImplementation(async () => DOWN)
    await render(source({ source: '小动画' }))
    expect(host.textContent).toContain('没连上 OBS')
    expect(select().selectedOptions[0]!.textContent).toBe('小动画')
    await click(button('去“播素材”页看 OBS 连接'))
    expect(onGo).toHaveBeenCalledWith('media')

    listObsSources.mockImplementation(async () => LIST)
    await act(async () => mediaStatus({ obs: { state: 'connected' } }))
    expect(host.textContent).not.toContain('没连上 OBS')
    expect(select().querySelectorAll('optgroup')).toHaveLength(2)
    const times = listObsSources.mock.calls.length
    await act(async () => mediaStatus({ obs: { state: 'connected' } }))
    expect(listObsSources).toHaveBeenCalledTimes(times)
  })
  it('没连上的原因变了（没打开 → 密码没填 → 密码不对），这里跟着变；没变就不重读', async () => {
    let message = '没打开'
    const push = (obs: { state: string; message?: string }) => act(async () => mediaStatus({ obs }))
    listObsSources.mockImplementation(async () => ({ ...DOWN, message }))
    await render(source())
    await push({ state: 'off' })
    message = 'OBS 设了密码，软件里还没填'
    await push({ state: 'connecting' })
    await push({ state: 'authFailed', message })
    expect(host.textContent).toContain('软件里还没填')
    message = 'OBS 的密码不对'
    await push({ state: 'authFailed', message })
    expect(host.textContent).toContain('OBS 的密码不对')
    const times = listObsSources.mock.calls.length
    await push({ state: 'authFailed', message })
    expect(listObsSources).toHaveBeenCalledTimes(times)
  })
  it('OBS 连接没打开：写明在“播素材”页的哪里打开、要保存；打开了没连上的不这么说', async () => {
    listObsSources.mockImplementation(async () => DOWN)
    await render(source())
    await act(async () => mediaStatus({ obs: { state: 'off' } }))
    expect(host.textContent).toContain('在“播素材”页的“画面怎么进直播间”里选“用 OBS”，再点“保存”')
    expect(host.textContent).not.toContain('没连上 OBS')
    await click(button('去“播素材”页打开 OBS 连接'))
    expect(onGo).toHaveBeenCalledWith('media')
    await act(async () => mediaStatus({ obs: { state: 'reconnecting', message: '没连上 OBS' } }))
    expect(host.textContent).toContain('没连上 OBS')
    expect(host.textContent).not.toContain('画面怎么进直播间')
  })
  it('读取时报错也只是显示原因', async () => {
    listObsSources.mockImplementation(async () => Promise.reject(new Error("Error invoking remote method 'x': Error: 读不到")))
    await render(source())
    expect(host.querySelector('.warn')!.textContent).toMatch(/^读不到去“播素材”页/)
    expect(button('重新读取').disabled).toBe(false)
  })
  it('帧数选中保存的那个；不是 5 / 10 / 15 时照实列出来', async () => {
    const fps = () => [...host.querySelectorAll('[aria-label="OBS 画面每秒几帧"] button')].map((b) => [b.textContent, b.getAttribute('aria-checked')])
    await render(source())
    expect(fps()).toEqual([['5 帧', 'false'], ['10 帧', 'true'], ['15 帧', 'false']])
    await render(source({ fps: 8 }))
    expect(fps()).toEqual([['5 帧', 'false'], ['8 帧', 'true'], ['10 帧', 'false'], ['15 帧', 'false']])
    expect(onPatch).not.toHaveBeenCalled()
    await click(button('15 帧'))
    expect(onPatch.mock.lastCall![0].prompterScreen!.obs.fps).toBe(15)
  })
})

it('旧版主程序没有 window.wzkPrompter：不崩，新的几项置灰并说明，商品榜照常能改', () => {
  vi.stubGlobal('wzkPrompter', undefined)
  vi.stubGlobal('wzkMedia', undefined)
  const { prompterScreen: _, ...old } = source()
  for (const config of [source(), old]) {
    const html = renderToStaticMarkup(panel(config))
    expect(html).toContain('升级软件后才能用')
    expect(html.match(/is-disabled/g)).toHaveLength(4)
    expect(html).toContain('在提词屏显示近 5 分钟商品榜')
    expect(html).not.toContain('<select')
  }
})

describe('选来源的纯逻辑', () => {
  it('还没读到列表：保存过的名字单独列出来，不说没找到', () => {
    expect(obsSourceOptions(null, '动画')).toEqual({ unlisted: true, missing: false, groups: [] })
    expect(obsSourceOptions(DOWN, '动画')).toEqual({ unlisted: true, missing: false, groups: [] })
    expect(obsSourceOptions({ ok: true, scenes: [], inputs: [] }, '动画')).toEqual({ unlisted: true, missing: true, groups: [] })
  })
  it('跟着现在的场景、名字在列表里：不用单独列', () => {
    expect(obsSourceOptions(LIST, '')).toMatchObject({ unlisted: false, missing: false })
    expect(obsSourceOptions(LIST, '素材')).toMatchObject({ unlisted: false, missing: false })
    expect(obsSourceOptions({ ...LIST, inputs: [] }, '').groups).toEqual([{ label: '场景', names: ['主场景', '素材'] }])
  })
  it('帧数去重、从小到大；有没有接口', () => {
    expect(obsFpsOptions(10)).toEqual([5, 10, 15])
    expect(obsFpsOptions(20)).toEqual([5, 10, 15, 20])
    expect(hasPrompterScreenApi({})).toBe(false)
    expect(hasPrompterScreenApi({ wzkPrompter: { listObsSources } })).toBe(true)
  })
})
