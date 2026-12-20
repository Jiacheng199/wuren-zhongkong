// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { FeedbackInput, FeedbackPreview, WzkFeedbackApi } from '@shared/feedback'
import { FeedbackApp } from './Feedback'

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 20, 19, 48))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('scrollTo', vi.fn())
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const button = (text: string) => [...host.querySelectorAll('button')].find(b => b.textContent === text)!
const click = (text: string) => act(async () => button(text).click())
const change = (selector: string, value: string) => act(async () => {
  const el = host.querySelector(selector)!
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event(selector === 'select' ? 'change' : 'input', { bubbles: true }))
})

async function setup() {
  const samples: FeedbackPreview[] = []
  let log = '19:48 早期预览'
  const preview = vi.fn(async (happenedAt?: number): Promise<FeedbackPreview> => {
    const p = { id: String(samples.length), at: Date.now(), happenedAt, sections: [
      { id: 'log' as const, title: '操作日志', defaultOn: true, note: '范围', text: log },
      { id: 'alerts' as const, title: '告警', defaultOn: true, note: '', text: '告警' },
      { id: 'speech' as const, title: '口令原话', defaultOn: false, note: '', text: '原话' }
    ] }
    samples.push(p)
    return p
  })
  const submit = vi.fn(async (input: FeedbackInput) => ({ ok: true, record: {
    ...input, id: 'r' + samples.length, createdAt: Date.now(), delivery: { feishu: { status: 'sent' }, oss: { status: 'none' } }
  } }))
  const api = { preview, submit, getSettings: async () => ({ hasWebhook: true }), list: async () => [], onChange: () => () => {},
    pickImages: async () => ({ images: [{ id: 'chosen', thumb: 'data:,' }] }) } as unknown as WzkFeedbackApi
  await act(async () => root.render(createElement(FeedbackApp, { api, openConfig: vi.fn() })))
  await tick()
  await change('textarea', '第一条')
  return { samples, preview, submit, setLog: (s: string) => { log = s } }
}

it('连续反馈即使相隔不到 10 秒也重新采集，核对后的续弹不改变确认内容，双击只提交一次', async () => {
  const t = await setup()
  await click('核对提交内容')
  expect(t.submit).not.toHaveBeenCalled()
  await click('确认提交')
  await tick()
  await tick(8000)
  t.setLog('刚刚手动切五号失败')
  await change('textarea', '第二条')
  await act(async () => host.querySelectorAll('input[type=checkbox]')[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  await click('选图片')
  await click('核对提交内容')
  expect(t.submit).toHaveBeenCalledTimes(1)
  expect(host.textContent).toContain('截图 1 张')
  expect(host.querySelector('textarea')!.value).toBe('第二条')
  t.setLog('之后又续弹')
  await tick(1000)
  const confirm = button('确认提交')
  await act(async () => { confirm.click(); confirm.click() })
  expect(t.submit).toHaveBeenCalledTimes(2)
  const second = t.submit.mock.calls[1]![0]
  expect(second).toMatchObject({ description: '第二条', imageIds: ['chosen'], sections: ['log'], sendGroupImages: true })
  expect(t.samples[Number(second.previewId)]!.sections[0]!.text).toBe('刚刚手动切五号失败')
})

it('切回反馈页重新读取，慢请求不能覆盖新预览，超时要再次确认', async () => {
  const t = await setup()
  let release!: (p: FeedbackPreview) => void
  t.preview.mockImplementationOnce(() => new Promise(r => { release = r }))
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  await click('以前提交的')
  t.setLog('新记录')
  await click('提交反馈')
  await tick()
  await act(async () => release(t.samples[0]!))
  await act(async () => button('看内容（1 行）').click())
  expect(host.textContent).toContain('新记录')
  expect(host.textContent).not.toContain('早期预览')
  await click('核对提交内容')
  await tick(61_000)
  t.setLog('核对超时后新记录')
  await click('确认提交')
  expect(t.submit).not.toHaveBeenCalled()
  expect(host.textContent).toContain('核对超时后新记录')
  await click('确认提交')
  expect(t.submit).toHaveBeenCalledTimes(1)
})

it('手填时间不默认沿用打开页面时的时刻，历史窗口提交后回到刚刚', async () => {
  const t = await setup()
  await tick(28 * 60_000)
  await change('select', 'custom')
  await tick(401)
  expect(host.querySelector<HTMLInputElement>('input[type=datetime-local]')!.value).toBe('')
  expect(button('核对提交内容').disabled).toBe(true)
  await change('input[type=datetime-local]', '2026-12-20T20:12')
  await tick(401)
  await click('核对提交内容')
  await click('确认提交')
  expect(t.submit.mock.calls[0]![0].happenedAt).toBe(new Date(2026, 11, 20, 20, 12).getTime())
  await tick()
  expect(host.querySelector('select')!.value).toBe('now')
  expect(t.samples.at(-1)!.happenedAt).toBeUndefined()
})
