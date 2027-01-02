// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveRoiView } from '@shared/liveRoi'
import { LiveRoi } from './LiveRoi'

const data = { status: 'data', basis: 'marketing', spend: 100, amount: 320, roi: 3.2, observedAt: 1_000_000 } as const

describe('本场千川', () => {
  let host: HTMLElement
  let root: Root
  let push: (view: LiveRoiView) => void
  const getLiveRoi = vi.fn<() => Promise<LiveRoiView>>()
  const connectLiveRoi = vi.fn<(origin?: string | null) => Promise<boolean>>()
  const unsubscribe = vi.fn()
  const render = (live = true) => act(async () => root.render(createElement(LiveRoi, { live })))
  const update = (view: LiveRoiView) => act(() => push(view))
  const click = (label: string) => act(async () => Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes(label))!.click())

  beforeEach(() => {
    vi.useFakeTimers({ now: data.observedAt })
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    getLiveRoi.mockResolvedValue(data)
    connectLiveRoi.mockResolvedValue(true)
    vi.stubGlobal('wzk', {
      getLiveRoi,
      connectLiveRoi,
      onLiveRoi(fn: typeof push) { push = fn; return unsubscribe }
    })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
    vi.useRealTimers()
  })

  it('区分营销成交、全域支付、缺数和零', async () => {
    await render()
    expect(host.textContent).toContain('营销 ROI3.20消耗¥100.00营销成交¥320.00')
    update({ ...data, basis: 'payment', amount: 0, roi: 0 })
    expect(host.textContent).toContain('支付 ROI0.00消耗¥100.00全域支付¥0.00')
    update({ ...data, spend: 0, roi: undefined })
    expect(host.textContent).toContain('营销 ROI—消耗¥0.00营销成交¥320.00')
    update({ status: 'data', observedAt: data.observedAt, spend: 8 })
    expect(host.textContent).toContain('营销 ROI—消耗¥8.00营销成交暂缺')
  })

  it('没有后续推送时满三分钟清空，过期快照不闪回', async () => {
    await render()
    act(() => vi.advanceTimersByTime(179_999))
    expect(host.textContent).toContain('3.20')
    act(() => vi.advanceTimersByTime(1))
    expect(host.textContent).not.toMatch(/\d/)
    update(data)
    expect(host.textContent).toContain('过期')
    expect(host.textContent).not.toMatch(/\d/)
  })

  it('收到更新后重新计时，时钟跳过有效期时重绘也会清空', async () => {
    await render()
    act(() => vi.advanceTimersByTime(60_000))
    update({ ...data, observedAt: Date.now() })
    act(() => vi.advanceTimersByTime(120_000))
    expect(host.textContent).toContain('3.20')
    vi.setSystemTime(Date.now() + 60_000)
    await render()
    expect(host.textContent).toContain('过期')
    expect(host.textContent).not.toMatch(/\d/)
  })

  it('下播、匹配失败和异常都不显示旧数据', async () => {
    await render()
    for (const status of ['off', 'idle', 'waiting', 'loading', 'login', 'forbidden', 'offline', 'missing', 'ambiguous', 'stale'] as const) {
      update(data)
      update({ status })
      expect(host.textContent).not.toMatch(/\d/)
    }
    update(data)
    await render(false)
    expect(host.textContent).not.toMatch(/\d/)
    expect(unsubscribe).toHaveBeenCalled()
  })

  it('先收到推送时忽略迟到的初始快照', async () => {
    let resolve!: (snapshot: LiveRoiView) => void
    getLiveRoi.mockReturnValueOnce(new Promise((done) => { resolve = done }))
    await render()
    update({ status: 'waiting' })
    await act(async () => resolve(data))
    expect(host.textContent).toContain('等待确认当前场次')
    expect(host.textContent).not.toMatch(/\d/)
  })

  it('旧版预加载缺接口时隐藏入口', async () => {
    vi.stubGlobal('wzk', {})
    await render()
    expect(host.textContent).toBe('')
  })

  it('开播前可连接，拒绝无效地址，允许取消、重新登录和断开', async () => {
    // jsdom 暂不实现原生对话框。
    Object.assign(HTMLDialogElement.prototype, {
      showModal(this: HTMLDialogElement) { this.open = true },
      close(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event('close')) }
    })
    getLiveRoi.mockResolvedValue({ status: 'off' })
    await render(false)
    await click('连接千川')
    const input = host.querySelector('input')!
    for (const invalid of ['http://sentinel.invalid', 'https://sentinel.invalid/login', 'https://sentinel.invalid/?q', 'https://sentinel.invalid:8080', 'https://127.0.0.1']) {
      input.value = invalid
      await click('在哨兵用飞书登录')
      expect(host.querySelector('[role=alert]')?.textContent).toContain('https://')
    }
    expect(connectLiveRoi).not.toHaveBeenCalled()
    input.value = 'https://sentinel.invalid'
    connectLiveRoi.mockResolvedValueOnce(false)
    await click('在哨兵用飞书登录')
    expect(host.querySelector('[role=alert]')).toBeTruthy()
    await click('在哨兵用飞书登录')
    expect(connectLiveRoi).toHaveBeenLastCalledWith('https://sentinel.invalid')
    expect(host.querySelector('dialog')).toBeNull()
    update({ status: 'login' })
    await click('去登录')
    expect(host.querySelector('input')).toBeNull()
    await click('取消')
    expect(connectLiveRoi).toHaveBeenCalledTimes(2)
    await click('去登录')
    await click('在哨兵用飞书登录')
    expect(connectLiveRoi).toHaveBeenLastCalledWith(undefined)
    await click('去登录')
    await click('断开连接')
    expect(connectLiveRoi).toHaveBeenLastCalledWith(null)
  })
})
