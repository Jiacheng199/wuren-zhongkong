// @vitest-environment jsdom
/** 给主播发消息那一行：点预设、打字、失败、提词屏没开、旧版主程序；以及接到真实数据来源后，暂停中 / 只读 / 没开播都能发 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProductCard, ProductCardResult, ProductCardState } from '@shared/productCard'
import { DEFAULT_PROMPTER_PRESETS, type PrompterMessageInput, type PrompterMessagesState, type PrompterPreset, type PrompterSendResult } from '@shared/prompterMessage'
import type { EngineState } from '@shared/types'
import { createPrompterMessages } from '../../main/prompter/messages'
import { ConsoleApp } from './App'
import { createDemo } from './demo'
import { PrompterMessageBar } from './PrompterMessageBar'
import { useLiveSource } from './source'

let host: HTMLDivElement
let root: Root
const OPEN: PrompterMessagesState = { screenOpen: true, messages: [] }
const send = vi.fn(async (_input: PrompterMessageInput): Promise<PrompterSendResult> => ({ ok: true, id: 'x' }))
const withdraw = vi.fn(async (_id: string): Promise<void> => undefined)
const onOpenPrompter = vi.fn()
const onEditPresets = vi.fn()

const render = (state: PrompterMessagesState | null, now = 1000, presets: readonly PrompterPreset[] = DEFAULT_PROMPTER_PRESETS) =>
  act(async () => root.render(h(PrompterMessageBar, { api: { send, withdraw }, state, presets, now, onOpenPrompter, onEditPresets })))
const button = (text: string): HTMLButtonElement | undefined => [...host.querySelectorAll('button')].find((b) => b.textContent === text)
const click = (text: string) => act(async () => button(text)!.click())
const input = (): HTMLInputElement | null => host.querySelector('.pmsg input')
const type = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), value)
    input()!.dispatchEvent(new Event('input', { bubbles: true }))
  })
const key = (name: string, init: KeyboardEventInit = {}) => act(async () => void input()!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, ...init })))

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('发', () => {
  it('点预设就发，带着这条预设的级别和编号', async () => {
    await render(OPEN)
    await click('这个品先别讲')
    expect(send.mock.calls).toEqual([[{ text: '这个品先别讲', level: 'urgent', presetId: 'p8' }]])
  })

  it('打字：点开就能打，回车发普通、Ctrl+回车发紧急，两个按钮也一样；发成功才清空', async () => {
    await render(OPEN)
    await click('打字')
    expect(document.activeElement).toBe(input())
    await type(' 先别讲 ')
    await key('Enter')
    expect(send).toHaveBeenLastCalledWith({ text: '先别讲', level: 'normal' })
    expect(input()!.value).toBe('')
    await type('停')
    await key('Enter', { ctrlKey: true })
    expect(send).toHaveBeenLastCalledWith({ text: '停', level: 'urgent' })
    await type('慢点')
    await click('紧急')
    expect(send).toHaveBeenLastCalledWith({ text: '慢点', level: 'urgent' })
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('拼音还没选完字时的回车不发，Esc 不收起', async () => {
    await render(OPEN)
    await click('打字')
    await type('xian bie')
    await key('Enter', { isComposing: true })
    await key('Enter', { keyCode: 229 })
    await key('Enter', { isComposing: true, ctrlKey: true })
    await key('Escape', { isComposing: true })
    expect(send).not.toHaveBeenCalled()
    expect(input()!.value).toBe('xian bie')
  })

  it('空的、超过 40 字的发不出去；太长时说现在几个字', async () => {
    await render(OPEN)
    await click('打字')
    await key('Enter')
    expect(button('发送')!.disabled).toBe(true)
    await type('字'.repeat(41))
    await key('Enter')
    expect(button('紧急')!.disabled).toBe(true)
    expect(host.textContent).toContain('最多 40 个字，现在 41 个')
    expect(send).not.toHaveBeenCalled()
  })

  it('没发成：说原因，字留着，过一会儿原因自己消失；再发成功就清空', async () => {
    await render(OPEN)
    await click('打字')
    await type('先别讲')
    send.mockResolvedValueOnce({ ok: false, reason: 'closed', message: '提词屏没开，主播看不到。先打开提词屏再发' })
    await key('Enter')
    expect(host.querySelector('[role=alert]')?.textContent).toBe('提词屏没开，主播看不到。先打开提词屏再发')
    expect(input()!.value).toBe('先别讲')
    send.mockRejectedValueOnce(new Error('通道断了'))
    await key('Enter')
    expect(host.querySelector('[role=alert]')?.textContent).toBe('没发出去，再试一次')
    expect(input()!.value).toBe('先别讲')
    await render(OPEN, 20_000)
    expect(host.querySelector('[role=alert]')).toBeNull()
    await key('Enter')
    expect(input()!.value).toBe('')
  })

  it('展开时不管点哪个按钮，光标都回到输入框：接着打的字、Esc 都有用', async () => {
    await render({ screenOpen: true, messages: [{ id: 'm1', text: '提醒点关注', level: 'normal', at: 0, until: 20_000 }] })
    await click('打字')
    for (const name of ['发送', '紧急', '再讲一遍尺码', '撤回']) {
      await type('先停一下')
      // 真的用鼠标点时，焦点先到按钮上
      button(name)!.focus()
      await click(name)
      expect(document.activeElement, name).toBe(input())
    }
    await key('Escape')
    expect(input()).toBeNull()
  })

  it('没展开时点预设没发成，也看得到原因', async () => {
    await render(OPEN)
    send.mockRejectedValueOnce(new Error('通道断了'))
    await click('提醒点关注')
    expect(host.querySelector('[role=alert]')?.textContent).toBe('没发出去，再试一次')
    expect(input()).toBeNull()
  })
})

it('Esc 和“收起”都能收起，打了一半的字下次还在', async () => {
  await render(OPEN)
  await click('打字')
  await type('先别')
  await key('Escape')
  expect(input()).toBeNull()
  await click('打字')
  expect(input()!.value).toBe('先别')
  await click('收起')
  expect(input()).toBeNull()
})

it('没展开时放不下、换到第二行的预设，Tab 走不到；变宽能放下了就能走到', async () => {
  let perRow = 2
  const top = vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
    return Math.floor([...this.parentElement!.children].indexOf(this) / perRow) * 31
  })
  const reachable = () => [...host.querySelectorAll<HTMLElement>('.pmsg-line .pmsg-chip')].filter((b) => b.tabIndex >= 0).map((b) => b.textContent)
  try {
    await render(OPEN)
    expect(reachable()).toEqual(['语速放慢一点', '回答一下评论'])
    perRow = 3
    await render(OPEN, 1200)
    expect(reachable()).toEqual(['语速放慢一点', '回答一下评论', '提醒点关注'])
    await click('打字')
    expect([...host.querySelectorAll<HTMLElement>('.pmsg-chip')].every((b) => b.tabIndex === 0)).toBe(true)
  } finally {
    top.mockRestore()
  }
})

it('撤回以后这一行原地留一会儿、没有按钮，双击的第二下点不到底下的“讲解”', async () => {
  const m = { id: 'm1', text: '提醒点关注', level: 'normal' as const, at: 0, until: 20_000, shownAt: 300 }
  await render({ screenOpen: true, messages: [m] })
  await render(OPEN, 1200)
  expect(host.querySelector('.pmsg-sent')?.textContent).toBe('提醒点关注已撤回')
  await render(OPEN, 2600)
  expect(host.querySelector('.pmsg-sent')).not.toBeNull()
  await render(OPEN, 2800)
  expect(host.querySelector('.pmsg-sent')).toBeNull()
})

it('撤回；撤回没成功也说一声', async () => {
  await render({ screenOpen: true, messages: [{ id: 'm1', text: '提醒点关注', level: 'normal', at: 0, until: 20_000, shownAt: 300 }] })
  expect(host.querySelector('.pmsg-sent')?.textContent).toBe('提醒点关注剩 19 秒撤回')
  await click('撤回')
  expect(withdraw).toHaveBeenCalledWith('m1')
  withdraw.mockRejectedValueOnce(new Error('通道断了'))
  await click('撤回')
  expect(host.querySelector('[role=alert]')?.textContent).toBe('没撤回，再点一次')
})

it('提词屏没开：不给预设，只给“打开提词屏”；打了一半时关掉，重新打开后字还在', async () => {
  await render(OPEN)
  await click('打字')
  await type('先别')
  await render({ screenOpen: false, messages: [] })
  expect(host.textContent).toContain('提词屏没开，主播看不到')
  expect(input()).toBeNull()
  expect(button('语速放慢一点')).toBeUndefined()
  await click('打开提词屏')
  expect(onOpenPrompter).toHaveBeenCalledOnce()
  await render(OPEN)
  expect(input()!.value).toBe('先别')
})

it('预设删光了：说明一声，照样能打字，也能去加', async () => {
  await render(OPEN, 1000, [])
  expect(host.textContent).toContain('没有预设，点“打字”直接写')
  await click('打字')
  await type('停')
  await key('Enter')
  expect(send).toHaveBeenLastCalledWith({ text: '停', level: 'normal' })
  await click('加几句预设')
  expect(onEditPresets).toHaveBeenCalledOnce()
})

describe('弹商品信息', () => {
  const show = vi.fn(async (): Promise<ProductCardResult> => ({ ok: true }))
  const hide = vi.fn(async (): Promise<void> => undefined)
  const CARD: ProductCard = { id: 'c1', cartIndex: 3, name: '小白鞋', key: [], more: [], at: 1000, until: 6000 }
  const withCard = (card: ProductCard | null, now = 1000, state: PrompterMessagesState = OPEN, missed?: ProductCardState['missed']) => {
    const cardState: ProductCardState = { screenOpen: state.screenOpen, card, ...(missed ? { missed } : {}) }
    return act(async () => root.render(h(PrompterMessageBar, { api: { send, withdraw }, state, presets: DEFAULT_PROMPTER_PRESETS, card: { api: { show, hide }, state: cardState }, now, onOpenPrompter, onEditPresets })))
  }
  const line = () => host.querySelector('.pmsg-popped')?.textContent

  it('一直有按钮，一点就弹：平时、打字时、提词屏没开时都在；旧版主程序没有这个接口就没有按钮', async () => {
    await withCard(null)
    await click('弹商品信息')
    await click('打字')
    await click('弹商品信息')
    expect(document.activeElement).toBe(input())
    show.mockResolvedValueOnce({ ok: false, message: '提词屏没开，主播看不到，没弹' })
    await withCard(null, 1000, { screenOpen: false, messages: [] })
    await click('弹商品信息')
    expect(show).toHaveBeenCalledTimes(3)
    expect(host.querySelector('[role=alert]')?.textContent).toBe('提词屏没开，主播看不到，没弹')
    await render(OPEN)
    expect(button('弹商品信息')).toBeUndefined()
  })

  it('没弹成就地说原因，出错也说一声；再弹成功原因就没了', async () => {
    await withCard(null)
    show.mockResolvedValueOnce({ ok: false, message: '产品信息表里没有 3 号这一款，没弹' })
    await click('弹商品信息')
    expect(host.querySelector('[role=alert]')?.textContent).toBe('产品信息表里没有 3 号这一款，没弹')
    show.mockRejectedValueOnce(new Error('通道断了'))
    await click('弹商品信息')
    expect(host.querySelector('[role=alert]')?.textContent).toBe('没弹出去，再点一次')
    await click('弹商品信息')
    expect(host.querySelector('[role=alert]')).toBeNull()
  })

  it('打字时按钮排在最后（地方小只露出最后一行）；弹着时那一条里也能再弹一次', async () => {
    await withCard(null)
    await click('打字')
    expect(host.querySelector('.pmsg-all .pmsg-chips')!.lastElementChild!.textContent).toBe('弹商品信息')
    expect(button('再弹一次')).toBeUndefined()
    await withCard({ ...CARD, shownAt: 1200 }, 2100)
    expect(line()).toBe('3 号 小白鞋剩 4 秒再弹一次收起')
    await click('再弹一次')
    expect(show).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(input())
  })

  it('换商品时软件自己没弹成：主动写原因，几秒后消失；和中控刚点的那次比，哪个新写哪个', async () => {
    const alert = () => host.querySelector('[role=alert]')?.textContent
    const missed = { at: 5000, message: '自动弹：产品信息表里没有 5 号这一款，没弹' }
    await withCard(null, 5100, OPEN, missed)
    expect(alert()).toBe(missed.message)
    show.mockResolvedValueOnce({ ok: false, message: '现在没有正在讲解的商品，没弹' })
    await click('弹商品信息')
    expect(alert()).toBe('现在没有正在讲解的商品，没弹')
    await withCard(null, 7100, OPEN, { ...missed, at: 7000 })
    expect(alert()).toBe(missed.message)
    await withCard(null, 14_900, OPEN, { ...missed, at: 7000 })
    expect(alert()).toBe(missed.message)
    await withCard(null, 15_000, OPEN, { ...missed, at: 7000 })
    expect(alert()).toBeUndefined()
  })

  it('弹着的时候写是哪一款、还剩几秒，没画出来也说；能提前收起', async () => {
    await withCard(CARD)
    expect(line()).toBe('3 号 小白鞋正在显示…收起')
    await withCard({ ...CARD, shownAt: 1200 }, 2100)
    expect(line()).toBe('3 号 小白鞋剩 4 秒收起')
    await withCard({ ...CARD, until: 31_000 }, 4000)
    expect(line()).toBe('3 号 小白鞋没显示出来收起')
    await click('收起')
    expect(hide).toHaveBeenCalledOnce()
    // 收起、到点以后原地留一会儿，没有按钮：第二下点不到底下的“讲解”
    await withCard(null, 4200)
    expect(line()).toBe('3 号 小白鞋已收起')
    expect(button('收起')).toBeUndefined()
    await withCard(null, 5600)
    expect(line()).toBe('3 号 小白鞋已收起')
    await withCard(null, 5800)
    expect(line()).toBeUndefined()
  })
})

describe('接到真实数据来源', () => {
  /** 已暂停、没开播、只读：三样同时在 */
  const engine: EngineState = { ...createDemo(Date.now()).getState(), mode: 'paused', pausedBy: 'startup', pending: [], alerts: [], liveStartedAt: undefined }
  const openWindow = vi.fn(async () => undefined)
  const stubApp = (presets?: PrompterPreset[]): void => {
    vi.stubGlobal('wzk', {
      getState: async () => engine,
      onState: () => () => undefined,
      getConfig: async () => ({ prompterScreen: { messages: presets && { presets } } }),
      recentLogs: async () => [],
      getAppSettings: async () => ({ allowPageActions: false, pageActionsActive: false, hasAsrKey: false, asrKeySource: 'none', canStoreKey: true, needsRestart: false }),
      openWindow
    })
  }
  const Live = () => h(ConsoleApp, { source: useLiveSource(), selfCheck: { report: null, running: false, run: () => undefined }, demo: false })
  const renderApp = () => act(async () => root.render(h(Live)))

  it('旧版主程序没有这个接口：整行没有，别的照常', async () => {
    stubApp()
    vi.stubGlobal('wzkPrompter', {})
    await renderApp()
    expect(host.querySelector('.resume')).not.toBeNull()
    expect(host.querySelector('.pmsg')).toBeNull()
  })

  it('暂停中、没开播、只读时照样能发、能撤回；预设用配置里的', async () => {
    stubApp([{ id: 'x1', text: '喝口水', level: 'normal' }])
    let push: (s: PrompterMessagesState) => void = () => undefined
    const main = createPrompterMessages({ onChange: (s) => push(s) })
    main.setScreenOpen(true)
    vi.stubGlobal('wzkPrompter', {
      messages: {
        get: async () => main.getState(),
        onChange: (l: typeof push) => {
          push = l
          return () => undefined
        },
        send: async (m: PrompterMessageInput) => main.send(m),
        withdraw: async (id: string) => main.withdraw(id)
      }
    })
    try {
      await renderApp()
      expect(host.textContent).toContain('只读模式')
      expect(button('语速放慢一点')).toBeUndefined()
      await click('喝口水')
      expect(host.querySelector('.pmsg-sent')?.textContent).toBe('喝口水正在显示…撤回')
      await act(async () => main.shown(main.getState().messages.map((m) => m.id)))
      expect(host.querySelector('.pmsg-sent')?.textContent).toMatch(/^喝口水剩 \d+ 秒撤回$/)
      await click('撤回')
      expect(host.querySelector('.pmsg-sent')?.textContent).toBe('喝口水已撤回')
      await act(async () => main.setScreenOpen(false))
      await click('打开提词屏')
      expect(openWindow).toHaveBeenLastCalledWith('prompter', undefined)
    } finally {
      main.dispose()
    }
  })
})
