import { JSDOM } from 'jsdom'
import { afterEach, expect, it, vi } from 'vitest'
import { createOrderAlertTracker } from '../main/prompter/orderAlert'
import { PRODUCT_METRICS_IPC } from '@shared/productMetrics'

const send = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ ipcRenderer: { send } }))

afterEach(() => {
  window.close()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('大屏成交数字变化后，复读确认并在一秒内推送，后续轮询不重复', async () => {
  vi.useFakeTimers()
  const { window } = new JSDOM('<main><section>成交订单<strong>206</strong></section></main>')
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('MutationObserver', window.MutationObserver)
  const tracker = createOrderAlertTracker({ onChange: () => {} })
  tracker.setLive(Date.now())
  tracker.setConnected(true)
  send.mockImplementation((channel, s) => {
    if (channel === PRODUCT_METRICS_IPC.screenSample) tracker.ingest(s, 1, { rowsStale: true })
  })
  await import('./screen')
  await vi.advanceTimersByTimeAsync(20_100)
  expect(tracker.getState()).toMatchObject({ totalOrders: 206, recent: [] })
  const changed = Date.now()
  document.querySelector('strong')!.textContent = '207'
  await vi.advanceTimersByTimeAsync(6_000)
  const recent = tracker.getState().recent
  expect(recent).toMatchObject([{ orders: 1 }])
  expect(recent[0]!.at - changed).toBeLessThanOrEqual(1_000)
})
