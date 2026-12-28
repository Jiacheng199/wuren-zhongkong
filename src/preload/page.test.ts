import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PAGE_CHANNELS } from '@shared/adapter'
import { PAGE_CHANNELS_EX, PAGE_REPLY_CHANNEL, type PageReply } from './page/protocol'

/** 只测 page.ts 的收发接线：页面内容用假的 agent 代替，x 是按钮现在的位置 */
const h = vi.hoisted(() => ({
  on: new Map<string, (event: unknown, request: { id: number; payload: unknown }) => void>(),
  replies: [] as { at: number; reply: unknown }[],
  frames: [] as (() => void)[],
  epoch: 0,
  x: 900,
  scrolls: false
}))
vi.mock('electron', () => ({
  ipcRenderer: {
    on: (channel: string, fn: (event: unknown, request: { id: number; payload: unknown }) => void) => h.on.set(channel, fn),
    send: (_channel: string, reply: unknown) => h.replies.push({ at: Date.now(), reply })
  }
}))
vi.mock('./page/geometry', () => ({ browserGeometry: () => ({}) }))
vi.mock('./page/agent', () => ({
  createPageAgent: () => ({
    start() {},
    reader: { scrollEpoch: () => h.epoch },
    handle(channel: string, payload: { passive?: boolean }) {
      if (channel !== 'page:locate') return 120
      if (h.scrolls && !payload.passive) h.epoch++
      return { found: true, visible: true, text: '讲解', rect: { x: h.x, y: 1, width: 68, height: 32 } }
    }
  })
}))

const frame = (): void => h.frames.splice(0).forEach((cb) => cb())
const ask = (channel: string, payload: unknown): void => h.on.get(channel)!({}, { id: 1, payload })
/** 主进程问隐藏的原页时带着 before（过了这个时刻就不许滚） */
const button = { type: 'explainButton', cartIndex: 4, before: 200 }
const last = (): PageReply & { result?: unknown } => h.replies.at(-1)!.reply as never

beforeEach(async () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  vi.resetModules()
  Object.assign(h, { replies: [], frames: [], epoch: 0, x: 900, scrolls: false })
  vi.stubGlobal('window', {})
  vi.stubGlobal('document', {})
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => h.frames.push(cb))
  vi.stubGlobal('cancelAnimationFrame', () => {})
  await import('./page')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('通道名没变（上面的假 agent 按名字认）', () => {
  expect(PAGE_CHANNELS.locate).toBe('page:locate')
  expect(PAGE_REPLY_CHANNEL).toBe('page:reply')
})

it('没滚过：马上回答', () => {
  ask(PAGE_CHANNELS.locate, button)
  expect(last()).toMatchObject({ ok: true, result: { visible: true, rect: { x: 900 } } })
})

it('RD-0086：找按钮时滚过，页面每秒只出 1 帧：等到那一帧，回的是新位置', () => {
  h.scrolls = true
  ask(PAGE_CHANNELS.locate, button)
  vi.advanceTimersByTime(1000)
  expect(h.replies).toEqual([])
  h.x = 944
  frame()
  expect(h.replies).toHaveLength(1)
  expect(last()).toMatchObject({ ok: true, result: { visible: true, rect: { x: 944 } } })
})

it('RD-0086：滚过以后一直不出帧：1.1 秒后回“暂时点不了”；下一次问还是，出了一帧才给能点的位置', () => {
  h.scrolls = true
  ask(PAGE_CHANNELS.locate, button)
  vi.advanceTimersByTime(1100)
  expect(h.replies).toHaveLength(1)
  expect(last()).toMatchObject({ ok: true, result: { visible: false, hidden: 'blocked' } })
  h.scrolls = false
  ask(PAGE_CHANNELS.locate, { ...button, passive: true })
  expect(h.replies).toHaveLength(1)
  vi.advanceTimersByTime(1100)
  expect(last()).toMatchObject({ result: { visible: false } })
  frame()
  ask(PAGE_CHANNELS.locate, { ...button, passive: true })
  expect(last()).toMatchObject({ result: { visible: true } })
})

it('RD-0086：滚动列表之后还没出帧就问按钮位置，也要等；固定在屏幕上的保护弹窗不等', () => {
  ask(PAGE_CHANNELS_EX.scrollCart, { deltaY: 120, before: 200 })
  ask(PAGE_CHANNELS.locate, button)
  expect(h.replies).toEqual([])
  ask(PAGE_CHANNELS.locate, { type: 'idleProtectionResume', passive: true })
  expect(h.replies).toHaveLength(1)
  expect(last()).toMatchObject({ result: { visible: true } })
  frame()
  expect(h.replies).toHaveLength(3)
})

it('联调的单页模式（窗口没显示过，一帧都不出）照旧：只在这一次滚过时等 200 毫秒，位置照给', () => {
  const plain = { type: 'explainButton', cartIndex: 4 }
  h.scrolls = true
  ask(PAGE_CHANNELS.locate, plain)
  expect(h.replies).toEqual([])
  vi.advanceTimersByTime(200)
  expect(last()).toMatchObject({ result: { visible: true } })
  h.scrolls = false
  ask(PAGE_CHANNELS.locate, plain)
  expect(h.replies).toHaveLength(2)
})
