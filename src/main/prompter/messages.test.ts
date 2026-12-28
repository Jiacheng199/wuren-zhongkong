import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PROMPTER_MESSAGE_MAX, visibleMessages, type PrompterMessagesState } from '@shared/prompterMessage'
import { createPrompterMessages } from './messages'
let states: PrompterMessagesState[]; let logs: { at: number; summary: string; status?: string; detail?: string }[]
beforeEach(() => { vi.useFakeTimers({ now: 1_700_000_000_000 }); states = []; logs = [] })
afterEach(() => vi.useRealTimers())
const make = (open = true) => { const m = createPrompterMessages({ onChange: (s) => states.push(s), log: (e) => logs.push(e) }); m.setScreenOpen(open); return m }
const texts = (m: ReturnType<typeof make>) => visibleMessages(m.getState().messages, Date.now()).map((x) => x.text)
describe('给主播发消息', () => {
  it('提词屏没开、空的、太长都不发，说明原因', () => {
    const m = make(false)
    expect(m.send({ text: '慢一点', level: 'normal' })).toMatchObject({ ok: false, reason: 'closed' })
    m.setScreenOpen(true)
    for (const bad of [null, 1, {}, { text: ' \n ' }, { text: 5 }]) expect(m.send(bad)).toMatchObject({ ok: false, reason: 'empty' })
    expect(m.send({ text: '字'.repeat(PROMPTER_MESSAGE_MAX + 1), level: 'normal' })).toMatchObject({ reason: 'tooLong' })
    expect(m.send({ text: '😀'.repeat(PROMPTER_MESSAGE_MAX), level: 'normal' })).toMatchObject({ ok: true })
    expect(logs).toEqual([])
  })
  it('普通 20 秒、紧急 60 秒；紧急在前，最多两条，挤下去的紧急过期后不回来以外的还在', () => {
    const m = make()
    m.send({ text: 'a', level: 'normal' }); vi.advanceTimersByTime(10); m.send({ text: 'b', level: 'normal' }); vi.advanceTimersByTime(10); m.send({ text: 'c', level: 'urgent' })
    expect(texts(m)).toEqual(['c', 'b'])
    vi.advanceTimersByTime(10); m.send({ text: 'd', level: 'urgent' }); expect(texts(m)).toEqual(['d', 'c'])
    vi.advanceTimersByTime(10); const e = m.send({ text: 'e', level: 'normal' }) as { id: string }; expect(texts(m)).toEqual(['d', 'e'])
    m.withdraw(e.id); m.withdraw(m.getState().messages.find((x) => x.text === 'd')!.id); expect(texts(m)).toEqual(['c', 'b'])
    vi.advanceTimersByTime(20_000); expect(texts(m)).toEqual(['c'])
    vi.advanceTimersByTime(40_000); expect(texts(m)).toEqual([])
  })
  it('显示出来记一条成功；3 秒没画出来记一条失败；晚到的回报照样改状态但不再记日志；临时打的字不进日志', () => {
    const m = make()
    const r = m.send({ text: '问问小王', level: 'normal' }); vi.advanceTimersByTime(200); m.shown([(r as { id: string }).id, 'x']); m.shown([(r as { id: string }).id])
    expect(logs).toEqual([expect.objectContaining({ at: 1_700_000_000_000, status: 'succeeded', summary: '给主播发消息（普通，临时打的 4 个字）', detail: '0.2 秒后显示在提词屏上' })])
    const b = m.send({ text: '先别讲', level: 'urgent', presetId: 'p8' }); vi.advanceTimersByTime(3_000); m.shown([(b as { id: string }).id])
    expect(logs).toHaveLength(2); expect(logs[1]).toMatchObject({ status: 'failed', summary: '给主播发消息（紧急，预设：先别讲）' })
    expect(m.getState().messages[0]!.shownAt).toBeDefined()
    expect(JSON.stringify(logs)).not.toContain('小王')
  })
  it('撤回马上没有；同一句再发换新的重新计时', () => {
    const m = make()
    const a = m.send({ text: 'a', level: 'normal' }) as { id: string }; vi.advanceTimersByTime(15_000)
    const b = m.send({ text: 'a', level: 'normal' }) as { id: string }
    expect(b.id).not.toBe(a.id); vi.advanceTimersByTime(10_000); expect(texts(m)).toEqual(['a'])
    m.withdraw(b.id); m.withdraw('没有'); expect(texts(m)).toEqual([]); expect(logs.at(-1)).toMatchObject({ status: 'cancelled' })
  })
  it('提词屏关了再开：没过期的还在', () => {
    const m = make(); m.send({ text: 'a', level: 'urgent' }); m.setScreenOpen(false); expect(states.at(-1)).toMatchObject({ screenOpen: false }); m.setScreenOpen(true); expect(texts(m)).toEqual(['a'])
  })
  it('日志写不进去：发、显示、撤回、超时都不往外抛，状态照样通知', () => {
    const m = createPrompterMessages({ onChange: (s) => states.push(s), log: () => { throw new Error('磁盘满') } })
    m.setScreenOpen(true)
    const a = m.send({ text: 'a', level: 'normal' }) as { id: string }
    expect(() => m.shown([a.id])).not.toThrow()
    const b = m.send({ text: 'b', level: 'urgent' }) as { id: string }
    expect(() => vi.advanceTimersByTime(3_000)).not.toThrow()
    expect(() => m.withdraw(b.id)).not.toThrow()
    expect(states.at(-1)!.messages.map((x) => x.text)).toEqual(['a'])
  })
})
