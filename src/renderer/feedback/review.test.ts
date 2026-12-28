// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AcceptanceState, AcceptanceSubmitInput, AcceptanceSubmitResult, FeedbackInput, FeedbackPreview, FeedbackRecord, WzkFeedbackApi } from '@shared/feedback'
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

async function setupAcceptance(stateOverride: Partial<AcceptanceState> = {}, initialRecords: FeedbackRecord[] = []) {
  let currentState: AcceptanceState = {
    appVersion: '0.1.126',
    paired: true,
    adminOnline: true,
    syncedAt: new Date(2026, 11, 20, 19, 45).getTime(),
    items: [
      {
        rdId: 'RD-0045',
        title: '更早版本 0.1.99 告警提示',
        type: 'Bug',
        priority: 'P2',
        status: '待验证',
        releaseVersions: ['0.1.99'],
        acceptanceCriteria: '断网后出现告警',
        updatedAt: '2026-12-18T10:00:00.000Z'
      },
      {
        rdId: 'RD-0050',
        title: '更早版本 0.1.125 续弹间隔',
        type: 'Bug',
        priority: 'P1',
        status: '待验证',
        releaseVersions: ['0.1.125'],
        acceptanceCriteria: '10 秒续弹稳定',
        updatedAt: '2026-12-19T10:00:00.000Z'
      },
      {
        rdId: 'RD-0058',
        title: '125% 缩放下讲解卡错位',
        type: 'Bug',
        priority: 'P0',
        status: '待验证',
        releaseVersions: ['0.1.126'],
        acceptanceCriteria: '125% 缩放下 1 号续弹和 6 号讲解均正常',
        updatedAt: '2026-12-20T10:00:00.000Z'
      },
      {
        rdId: 'RD-0061',
        title: '内置测试验收页签',
        type: '需求',
        priority: 'P1',
        status: '待验证',
        releaseVersions: ['0.1.126'],
        acceptanceCriteria: '可在主窗口反馈面板查看并提交实际测试结果',
        updatedAt: '2026-12-20T12:00:00.000Z'
      }
    ],
    submissions: [],
    ...stateOverride
  }
  const openConfig = vi.fn()
  const samples: FeedbackPreview[] = []
  const preview = vi.fn(async (happenedAt?: number): Promise<FeedbackPreview> => {
    const p: FeedbackPreview = {
      id: 'p' + samples.length,
      at: Date.now(),
      happenedAt,
      sections: [
        { id: 'log', title: '操作日志', defaultOn: true, note: '范围', text: '19:48 讲解 6 号失败' },
        { id: 'alerts', title: '告警', defaultOn: true, note: '', text: '回读失败' },
        { id: 'speech', title: '口令原话', defaultOn: false, note: '', text: '欢迎大橙子' }
      ]
    }
    samples.push(p)
    return p
  })
  const listeners = new Set<(s: AcceptanceState) => void>()
  const submitAcceptance = vi.fn(async (input: AcceptanceSubmitInput): Promise<AcceptanceSubmitResult> => {
    const fb: FeedbackRecord | undefined = input.attachFeedback
      ? {
          id: 'fb-99',
          kind: 'bug',
          createdAt: Date.now(),
          description: `[${input.rdId}] ${input.note}`,
          doing: input.attachFeedback.doing,
          imageCount: input.attachFeedback.imageIds.length,
          attached: ['操作日志'],
          delivery: { feishu: { status: 'sent' }, oss: { status: 'none' } }
        }
      : undefined
    const submission = {
      submissionId: 'sub-' + Date.now(),
      rdId: input.rdId,
      outcome: input.outcome,
      appVersion: currentState.appVersion,
      testedAt: Date.now(),
      note: input.note,
      ...(fb ? { feedbackId: fb.id } : {}),
      syncStatus: currentState.paired && currentState.adminOnline ? ('synced' as const) : ('pending' as const)
    }
    currentState = {
      ...currentState,
      submissions: [submission, ...currentState.submissions]
    }
    for (const l of listeners) l(currentState)
    return { ok: true, submission, ...(fb ? { feedbackRecord: fb } : {}) }
  })
  const retryAcceptance = vi.fn(async () => ({ ok: true }))
  const acceptanceText = vi.fn(async (submissionId: string) => `脱敏验收结果 ${submissionId}`)
  const api = {
    preview,
    submit: vi.fn(),
    getSettings: async () => ({ hasWebhook: true, canStoreKey: true, ossReady: false }),
    list: async () => initialRecords,
    onChange: () => () => {},
    pickImages: async () => ({ images: [{ id: 'shot1', thumb: 'data:image/png;base64,AA==', bytes: 120 }] }),
    pasteImage: async () => ({ images: [] }),
    removeImage: vi.fn(async () => undefined),
    retry: vi.fn(async () => ({ ok: true })),
    text: vi.fn(async () => ''),
    exportTo: vi.fn(async () => ({ ok: true })),
    getAcceptance: async () => currentState,
    submitAcceptance,
    retryAcceptance,
    acceptanceText,
    onAcceptanceChange: (l: (s: AcceptanceState) => void) => {
      listeners.add(l)
      return () => listeners.delete(l)
    }
  } as unknown as WzkFeedbackApi

  await act(async () => root.render(createElement(FeedbackApp, { api, openConfig })))
  await tick()
  const refresh = (items: AcceptanceState['items']) => act(async () => {
    currentState = { ...currentState, items }
    for (const l of listeners) l(currentState)
  })
  return { api, openConfig, preview, submitAcceptance, retryAcceptance, acceptanceText, refresh }
}

const card = (rdId: string) => host.querySelector<HTMLLIElement>(`li[data-rd-id="${rdId}"]`)!
const cardButton = (rdId: string, text: string) => [...card(rdId).querySelectorAll('button')].find((b) => b.textContent === text)!

it('测试验收页签置顶当前版本、支持筛选搜索，切页签不丢失提交反馈草稿', async () => {
  await setupAcceptance()
  await change('textarea', '写到一半的草稿内容')
  expect(button('测试验收（2）')).toBeTruthy()

  await click('测试验收（2）')
  await tick()
  const groups = [...host.querySelectorAll<HTMLElement>('.ac-group')]
  expect(groups.map((g) => g.querySelector('h2')!.textContent)).toEqual(['当前版本 0.1.126 待验收', '更早版本待验收'])
  expect([...groups[0]!.querySelectorAll<HTMLLIElement>('.ac-card')].map((el) => el.dataset.rdId)).toEqual(['RD-0061', 'RD-0058'])
  expect([...groups[1]!.querySelectorAll<HTMLLIElement>('.ac-card')].map((el) => el.dataset.rdId)).toEqual(['RD-0050', 'RD-0045'])

  await click('需求')
  expect([...host.querySelectorAll<HTMLLIElement>('.ac-card')].map((el) => el.dataset.rdId)).toEqual(['RD-0061'])
  await click('全部类型')
  await change('input.ac-search', '58')
  expect([...host.querySelectorAll<HTMLLIElement>('.ac-card')].map((el) => el.dataset.rdId)).toEqual(['RD-0058'])

  await click('提交反馈')
  expect(host.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('写到一半的草稿内容')
})

it('老验收默认折叠，能展开、能搜到，点“待复测”就回到清单', async () => {
  const base = { type: 'Bug', status: '待验证', acceptanceCriteria: '正常', updatedAt: '2026-12-14T10:00:00.000Z' }
  await setupAcceptance({
    items: [
      { ...base, rdId: 'RD-0061', title: '当前', releaseVersions: ['0.1.126'] },
      { ...base, rdId: 'RD-0017', title: '老的', releaseVersions: ['0.1.97'], stale: 'old' }
    ]
  })
  await click('测试验收（1）')
  await tick()
  expect(host.textContent).toContain('已收起 1')
  expect(host.textContent).toContain('较早版本，已自动收起')
  expect(card('RD-0017')).toBeNull()

  await change('input.ac-search', '0.1.97')
  expect(card('RD-0017')).toBeTruthy()
  expect(host.textContent).not.toContain('没有符合当前筛选条件')
  await change('input.ac-search', '')
  expect(card('RD-0017')).toBeNull()

  await click('展开')
  await act(async () => cardButton('RD-0017', '待复测').click())
  const note = card('RD-0017').querySelector('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(note, '再看一次')
    note.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => [...card('RD-0017').querySelectorAll('button')].find((b) => b.textContent!.startsWith('确认'))!.click())
  await tick()
  expect(card('RD-0017').closest<HTMLElement>('.ac-group')!.dataset.group).toBe('earlier-pending')
  expect(host.textContent).not.toContain('较早版本，已自动收起')
})

it('正在填的那条不会被折叠掉：清空搜索、后台刷新把它标成老的、点“收起”，写到一半的都还在', async () => {
  const base = { type: 'Bug', status: '待验证', acceptanceCriteria: '正常', updatedAt: '2026-12-14T10:00:00.000Z' }
  const items: AcceptanceState['items'] = [
    { ...base, rdId: 'RD-0061', title: '当前', releaseVersions: ['0.1.126'] },
    { ...base, rdId: 'RD-0050', title: '较早', releaseVersions: ['0.1.125'] },
    { ...base, rdId: 'RD-0017', title: '老的', releaseVersions: ['0.1.97'], stale: 'old' },
    { ...base, rdId: 'RD-0016', title: '也是老的', releaseVersions: ['0.1.96'], stale: 'old' }
  ]
  const t = await setupAcceptance({ items })
  await click('测试验收（1）')
  await tick()
  const shown = () => [...host.querySelectorAll<HTMLLIElement>('.ac-card')].map((el) => el.dataset.rdId)

  await change('input.ac-search', '0017')
  await act(async () => cardButton('RD-0017', '测试失败').click())
  await change('li[data-rd-id="RD-0017"] textarea', '没弹出')
  await change('input.ac-search', '')
  expect(shown()).toEqual(['RD-0061', 'RD-0050', 'RD-0017'])
  expect(card('RD-0017').querySelector('textarea')!.value).toBe('没弹出')
  await click('展开')
  expect(shown()).toEqual(['RD-0061', 'RD-0050', 'RD-0017', 'RD-0016'])
  await click('收起')
  expect(card('RD-0017').querySelector('textarea')!.value).toBe('没弹出')
  await act(async () => cardButton('RD-0017', '取消').click())
  expect(shown()).toEqual(['RD-0061', 'RD-0050'])

  await act(async () => cardButton('RD-0050', '测试失败').click())
  await change('li[data-rd-id="RD-0050"] textarea', '写到一半')
  await t.refresh(items.map((i) => (i.rdId === 'RD-0050' ? { ...i, stale: 'old' } : i)))
  expect(card('RD-0050').querySelector('textarea')!.value).toBe('写到一半')
  await act(async () => cardButton('RD-0050', '取消').click())
  expect(shown()).toEqual(['RD-0061'])
})

it('点击测试通过需二次确认、防止双击重复提交，且提交后卡片不会消失', async () => {
  const t = await setupAcceptance()
  await click('测试验收（2）')
  await tick()

  await act(async () => cardButton('RD-0061', '测试通过').click())
  expect(t.submitAcceptance).not.toHaveBeenCalled()
  expect(card('RD-0061').textContent).toContain('确认后将写入飞书验收结果，并自动将任务置为已完成')

  const noteArea = card('RD-0061').querySelector('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(noteArea, '界面交互与分组正常')
    noteArea.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const confirm = cardButton('RD-0061', '确认测试通过')
  await act(async () => {
    confirm.click()
    confirm.click()
  })
  expect(t.submitAcceptance).toHaveBeenCalledTimes(1)
  expect(t.submitAcceptance.mock.calls[0]![0]).toEqual({
    rdId: 'RD-0061',
    outcome: 'passed',
    note: '界面交互与分组正常'
  })
  expect(card('RD-0061')).toBeTruthy()
  expect(host.textContent).toContain('近期已完成 / 本机已提交')
})

it('点击测试失败拦住空备注，勾选附带脱敏日志与截图一并提交，并支持跳到关联反馈', async () => {
  const t = await setupAcceptance()
  await click('测试验收（2）')
  await tick()

  await act(async () => cardButton('RD-0058', '测试失败').click())
  await tick()

  // 默认勾选附带日志与截图，口令原话默认不勾
  const checkboxes = [...card('RD-0058').querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
  expect(checkboxes[0]!.checked).toBe(true)
  expect(checkboxes[1]!.checked).toBe(true) // 操作日志
  expect(checkboxes[2]!.checked).toBe(true) // 告警
  expect(checkboxes[3]!.checked).toBe(false) // 口令原话

  // 空备注被拦住
  await act(async () => cardButton('RD-0058', '确认提交测试失败').click())
  expect(t.submitAcceptance).not.toHaveBeenCalled()
  expect(card('RD-0058').textContent).toContain('请填写实际测试中看到的异常现象')

  const noteArea = card('RD-0058').querySelector('textarea')!
  const doingInput = card('RD-0058').querySelector<HTMLInputElement>('input:not([type="checkbox"])')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(noteArea, '6 号讲解卡被遮挡')
    noteArea.dispatchEvent(new Event('input', { bubbles: true }))
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(doingInput, '刚切到 6 号商品')
    doingInput.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => cardButton('RD-0058', '选图片').click())
  await act(async () => cardButton('RD-0058', '确认提交测试失败').click())

  expect(t.submitAcceptance).toHaveBeenCalledTimes(1)
  expect(t.submitAcceptance.mock.calls[0]![0]).toMatchObject({
    rdId: 'RD-0058',
    outcome: 'failed',
    note: '6 号讲解卡被遮挡',
    attachFeedback: {
      doing: '刚切到 6 号商品',
      imageIds: ['shot1'],
      sendGroupImages: true,
      sections: ['log', 'alerts']
    }
  })

  // 点击关联反馈直接跳转到「以前提交的」并高亮该条记录
  await act(async () => cardButton('RD-0058', '关联反馈 fb-99').click())
  const highlighted = host.querySelector<HTMLLIElement>('li[data-feedback-id="fb-99"]')
  expect(highlighted).toBeTruthy()
  expect(highlighted!.classList.contains('fb-item-highlight')).toBe(true)
})

it('支持离线重试同步、复制脱敏文字与未配对去配对入口', async () => {
  const writeText = vi.fn(async () => undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

  const t = await setupAcceptance({
    paired: false,
    adminOnline: false,
    submissions: [
      {
        submissionId: 'sub-local-1',
        rdId: 'RD-0058',
        outcome: 'retest',
        appVersion: '0.1.126',
        testedAt: new Date(2026, 11, 20, 19, 30).getTime(),
        note: '本场未遇到该场景',
        syncStatus: 'localOnly',
        syncError: '尚未配对 Mac 后台'
      }
    ]
  })
  await click('测试验收（2）')
  await tick()

  expect(host.textContent).toContain('未配对 Mac 管理后台')
  await click('去配对')
  expect(t.openConfig).toHaveBeenCalledTimes(1)

  await act(async () => cardButton('RD-0058', '重试同步').click())
  expect(t.retryAcceptance).toHaveBeenCalledWith('sub-local-1')

  await act(async () => cardButton('RD-0058', '复制文字').click())
  expect(t.acceptanceText).toHaveBeenCalledWith('sub-local-1')
  expect(writeText).toHaveBeenCalledWith('脱敏验收结果 sub-local-1')
  expect(card('RD-0058').textContent).toContain('已复制')

  // 待复测同样拦住空备注，填写后正常提交且不附带 attachFeedback
  await act(async () => cardButton('RD-0061', '待复测').click())
  await act(async () => cardButton('RD-0061', '确认提交待复测').click())
  expect(t.submitAcceptance).not.toHaveBeenCalled()
  expect(card('RD-0061').textContent).toContain('请填写待复测说明')

  const retestNote = card('RD-0061').querySelector('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(retestNote, '缺真实样本待下场再测')
    retestNote.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => cardButton('RD-0061', '确认提交待复测').click())
  expect(t.submitAcceptance).toHaveBeenCalledWith({
    rdId: 'RD-0061',
    outcome: 'retest',
    note: '缺真实样本待下场再测'
  })
})
