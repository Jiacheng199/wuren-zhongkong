import { describe, expect, it } from 'vitest'
import type { PrompterMessage } from '@shared/prompterMessage'
import { draftState, holdGoneRows, sentRows, type SentRow } from './prompterMessage'

const msg = (patch: Partial<PrompterMessage> = {}): PrompterMessage => ({ id: 'a', text: '语速放慢一点', level: 'normal', at: 10_000, until: 30_000, ...patch })
const rows = (now: number, messages: PrompterMessage[], screenOpen = true) => sentRows({ screenOpen, messages }, now).map((r) => `${r.text}${r.urgent ? '！' : ''}:${r.note}:${r.tone}`)

describe('已经发出去的每条写什么', () => {
  it('3 秒内是正在显示，超过 3 秒没画出来就说没显示出来；画出来以后写还剩几秒，到时间就没了', () => {
    expect(rows(12_900, [msg()])).toEqual(['语速放慢一点:正在显示…:muted'])
    expect(rows(13_000, [msg()])).toEqual(['语速放慢一点:没显示出来:warn'])
    const shown = msg({ shownAt: 10_200 })
    // 界面的时钟可能比发出去的时间还早一点，不能写成剩 21 秒
    expect(rows(9_900, [shown])).toEqual(['语速放慢一点:剩 20 秒:ok'])
    expect(rows(29_500, [shown])).toEqual(['语速放慢一点:剩 1 秒:ok'])
    expect(rows(30_000, [shown])).toEqual([])
  })

  it('提词屏中途关了就写关了；最多两条，紧急的在前，和提词屏一样', () => {
    const list = [msg({ id: 'c', at: 12_000, shownAt: 12_000 }), msg({ id: 'b', text: '别讲了', level: 'urgent', at: 11_000, until: 71_000, shownAt: 11_000 }), msg({ id: 'a', text: '更早的', shownAt: 10_000 })]
    expect(rows(13_000, list)).toEqual(['别讲了！:剩 58 秒:ok', '语速放慢一点:剩 17 秒:ok'])
    expect(rows(13_000, list.slice(0, 1), false)).toEqual(['语速放慢一点:提词屏关了:warn'])
  })
})

describe('撤回、到点以后原地再留 1.5 秒', () => {
  /** 一步步画下去，每步写出这一行上有什么 */
  const play = (steps: [now: number, messages: PrompterMessage[]][]) => {
    let prev: SentRow[] = []
    return steps.map(([now, messages]) => (prev = holdGoneRows(prev, { screenOpen: true, messages }, now)).map((r) => `${r.id}:${r.goneAt === undefined ? '在' : r.note}`).join(' '))
  }
  const a = msg({ id: 'a', shownAt: 10_000 })
  const b = msg({ id: 'b', text: '别讲了', level: 'urgent', at: 11_000, until: 71_000, shownAt: 11_000 })
  const c = msg({ id: 'c', text: '喝口水', at: 12_000, until: 32_000, shownAt: 12_000 })

  it('撤回的写已撤回，到点的写到时间了，都是 1.5 秒后收起', () => {
    expect(play([[12_000, [a]], [12_200, []], [13_600, []], [13_700, []]])).toEqual(['a:在', 'a:已撤回', 'a:已撤回', ''])
    // 到点的还在主进程给的列表里，直到下一次有变化
    expect(play([[29_900, [a]], [30_100, [a]], [31_500, []], [31_600, []]])).toEqual(['a:在', 'a:到时间了', 'a:到时间了', ''])
  })

  it('两条里撤回一条：另一条和让位出来的那条先不动，免得第二下撤错', () => {
    expect(play([[12_000, [b, a]], [12_200, [a]], [13_700, [a]]])).toEqual(['b:在 a:在', 'b:已撤回 a:在', 'a:在'])
    expect(play([[12_000, [c, b, a]], [12_200, [b, a]], [13_700, [b, a]]])).toEqual(['b:在 c:在', 'b:在 c:已撤回', 'b:在 a:在'])
  })

  it('被新消息挤下去的、同一句重发换掉的，不算撤回', () => {
    expect(play([[11_500, [b, a]], [12_000, [c, b, a]]])).toEqual(['b:在 a:在', 'b:在 c:在'])
    expect(play([[12_000, [a]], [12_200, [{ ...a, id: 'a2', at: 12_200 }]]])).toEqual(['a:在', 'a2:在'])
  })
})

it('草稿：去掉两头空格，表情按一个字算，40 字能发、41 字不能', () => {
  expect(draftState('   ')).toEqual({ text: '', length: 0, canSend: false, tooLong: false })
  expect(draftState(' 先别讲 ')).toMatchObject({ text: '先别讲', length: 3, canSend: true })
  expect(draftState('👍'.repeat(40))).toMatchObject({ length: 40, canSend: true })
  expect(draftState('字'.repeat(41))).toMatchObject({ canSend: false, tooLong: true })
})
