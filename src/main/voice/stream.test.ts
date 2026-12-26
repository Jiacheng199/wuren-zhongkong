import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_VOICE } from '@shared/types'
import { createCommandStream, type AsrResult } from './stream'

const r = (sentenceId: string, text: string, isFinal: boolean, at = 0): AsrResult => ({ sentenceId, text, isFinal, at })

function make(opts: Partial<Parameters<typeof createCommandStream>[0]> = {}) {
  return createCommandStream({ getTemplate: () => DEFAULT_VOICE, ...opts })
}

describe('createCommandStream', () => {
  it('预告仅限制紧邻的同号说明，不影响其他商品或超出窗口的介绍', () => {
    const s = make()
    expect(s.push(r('a', '讲完一号再讲七号链接', true))).toBeNull()
    expect(s.push(r('b', '因为七号链接有加绒', true, 1500))).toBeNull()
    expect(s.push(r('c', '七号链接有加绒', true, 4600))?.command.cartIndex).toBe(7)
    expect(s.push(r('d', '马上过我们的五号链接', true, 4700))).toBeNull()
    expect(s.push(r('e', '讲解6号链接', true, 4800))?.command.cartIndex).toBe(6)
  })

  it('只有最终结果时，最终结果触发一次', () => {
    const s = make()
    expect(s.push(r('a', '讲解3号链接', true))).toMatchObject({ command: { cartIndex: 3 }, early: false })
  })

  it('中间结果连续两次一致就提前触发，之后同一句不再触发', () => {
    const s = make()
    expect(s.push(r('a', '讲解', false))).toBeNull()
    expect(s.push(r('a', '讲解3号', false))).toBeNull()
    const fired = s.push(r('a', '讲解3号链', false))
    expect(fired).toMatchObject({ command: { cartIndex: 3 }, early: true })
    expect(s.push(r('a', '讲解3号链接', false))).toBeNull()
    expect(s.push(r('a', '讲解3号链接。', true))).toBeNull()
  })

  it('中间结果号码变了要重新计数', () => {
    const s = make()
    expect(s.push(r('a', '讲解1号', false))).toBeNull()
    expect(s.push(r('a', '讲解12号', false))).toBeNull()
    expect(s.push(r('a', '讲解12号链接', false))).toMatchObject({ command: { cartIndex: 12 } })
  })

  it('stableInterims=0 时只认最终结果', () => {
    const s = make({ stableInterims: 0 })
    expect(s.push(r('a', '讲解3号链接', false))).toBeNull()
    expect(s.push(r('a', '讲解3号链接', false))).toBeNull()
    expect(s.push(r('a', '讲解3号链接', true))).not.toBeNull()
  })

  it('提前触发后最终结果对不上：不触发第二次，回调 onMismatch', () => {
    const onMismatch = vi.fn()
    const s = make({ onMismatch })
    s.push(r('a', '讲解3号', false))
    expect(s.push(r('a', '讲解3号', false))).not.toBeNull()
    expect(s.push(r('a', '讲解13号链接', true))).toBeNull()
    expect(onMismatch).toHaveBeenCalledTimes(1)
    expect(onMismatch.mock.calls[0]![1]).toMatchObject({ cartIndex: 13 })
  })

  it('最终结果一致时不回调 onMismatch', () => {
    const onMismatch = vi.fn()
    const s = make({ onMismatch })
    s.push(r('a', '讲解3号链接', false))
    s.push(r('a', '讲解3号链接', false))
    s.push(r('a', '讲解3号链接', true))
    expect(onMismatch).not.toHaveBeenCalled()
  })

  it('不同的句子各自触发', () => {
    const s = make()
    expect(s.push(r('a', '讲解3号链接', true, 0))).not.toBeNull()
    expect(s.push(r('b', '讲解5号链接', true, 1000))).toMatchObject({ command: { cartIndex: 5 } })
  })

  it('跨句去重：同一号码 5 秒内只触发一次，过了 5 秒可以再触发', () => {
    const s = make()
    expect(s.push(r('a', '讲解3号链接', true, 0))).not.toBeNull()
    expect(s.push(r('b', '讲解3号链接', true, 3000))).toBeNull()
    expect(s.push(r('c', '讲解3号链接', true, 6000))).not.toBeNull()
  })

  it('停止口令不去重', () => {
    const s = make()
    expect(s.push(r('a', '停一下', true, 0))).toMatchObject({ command: { type: 'stop' } })
    expect(s.push(r('b', '停一下', true, 100))).toMatchObject({ command: { type: 'stop' } })
  })

  it('把握分不够不触发', () => {
    const s = make({ minConfidence: 0.99 })
    expect(s.push(r('a', '讲解3号', true))).toBeNull()
  })

  it('没有口令的句子不触发', () => {
    const s = make()
    expect(s.push(r('a', '这款有三个颜色', false))).toBeNull()
    expect(s.push(r('a', '这款有三个颜色', true))).toBeNull()
  })

  it('中间出现一次认不出会打断计数', () => {
    const s = make()
    expect(s.push(r('a', '讲解3号', false))).toBeNull()
    expect(s.push(r('a', '讲解3号楼', false))).toBeNull()
    expect(s.push(r('a', '讲解3号', false))).toBeNull()
  })

  it('一句里两个号码取后一个', () => {
    const s = make()
    expect(s.push(r('a', '讲解3号，不对，5号链接', true))).toMatchObject({ command: { cartIndex: 5 } })
  })

  it('reset 清掉状态', () => {
    const s = make()
    s.push(r('a', '讲解3号链接', true, 0))
    s.reset()
    expect(s.push(r('a', '讲解3号链接', true, 10))).not.toBeNull()
  })
})

describe('宽松命中（没有动作词）只认最终结果', () => {
  it('中间结果再稳定也不提前触发，最终结果触发', () => {
    const s = make()
    expect(s.push(r('a', '来3号链', false))).toBeNull()
    expect(s.push(r('a', '来3号链接', false))).toBeNull()
    expect(s.push(r('a', '来3号链接给大家', false))).toBeNull()
    expect(s.push(r('a', '来3号链接给大家看看。', true))).toMatchObject({ command: { cartIndex: 3 }, early: false })
  })

  it('“3 号链接……卖完了”：说到一半不报，说完是反话也不报', () => {
    const s = make()
    expect(s.push(r('a', '3号链接', false))).toBeNull()
    expect(s.push(r('a', '3号链接已经', false))).toBeNull()
    expect(s.push(r('a', '3号链接已经卖完了。', true))).toBeNull()
  })

  it('有动作词的照旧提前触发', () => {
    const s = make()
    s.push(r('a', '讲解3号', false))
    expect(s.push(r('a', '讲解3号链', false))).toMatchObject({ early: true })
  })

  it('looseExplain: false 时没有动作词的最终结果也不触发', () => {
    const s = make({ getTemplate: () => ({ ...DEFAULT_VOICE, looseExplain: false }) })
    expect(s.push(r('a', '来3号链接。', true))).toBeNull()
  })
})

describe('被识别切成两句的引子（只能否决，不能凑出口令）', () => {
  it('“你问的是”｜“8 号链接”：后一句没有动作词不触发', () => {
    const s = make()
    expect(s.push(r('a', '你问的是', true, 1000))).toBeNull()
    expect(s.push(r('b', '8号链接', false, 1800))).toBeNull()
    expect(s.push(r('b', '8号链接。', true, 2500))).toBeNull()
    expect(s.verdictOf('b')?.blocked).toEqual([{ cartIndex: 8, reason: 'leadIn' }])
  })

  it('“感谢张姐下单”｜“8 号链接”：不触发', () => {
    const s = make()
    s.push(r('a', '感谢张姐下单。', true, 1000))
    expect(s.push(r('b', '8号链接。', true, 2600))).toBeNull()
  })

  it('后一句有动作词：照样触发，但标成拿不准，而且只认最终结果', () => {
    const s = make()
    s.push(r('a', '感谢张姐下单。', true, 1000))
    expect(s.push(r('b', '讲解8号', false, 1500))).toBeNull()
    expect(s.push(r('b', '讲解8号链', false, 1700))).toBeNull()
    const fired = s.push(r('b', '讲解8号链接。', true, 2500))
    expect(fired).toMatchObject({ command: { cartIndex: 8, uncertain: 'leadIn' }, early: false })
    expect(fired!.command.confidence).toBeLessThan(0.8)
  })

  it('两句隔得久（超过 3 秒）：后一句照常', () => {
    const s = make()
    s.push(r('a', '你问的是', true, 1000))
    expect(s.push(r('b', '8号链接。', true, 4500))).toMatchObject({ command: { cartIndex: 8 } })
  })

  it('前一句不是引子：后一句照常', () => {
    const s = make()
    s.push(r('a', '大家好。', true, 1000))
    expect(s.push(r('b', '8号链接。', true, 1500))).toMatchObject({ command: { cartIndex: 8 } })
  })

  it('引子本身不能凑出口令：“你问的是”｜“讲完了”不触发任何东西', () => {
    const s = make()
    s.push(r('a', '你问的是', true, 1000))
    expect(s.push(r('b', '讲完了。', true, 1500))).toBeNull()
  })

  it('停止口令不受引子影响', () => {
    const s = make()
    s.push(r('a', '谢谢宝宝', true, 1000))
    expect(s.push(r('b', '停一下', true, 1500))).toMatchObject({ command: { type: 'stop' } })
  })

  it('clearDedupe 可清除未真正执行（如暂停拦截）导致的跨句去重', () => {
    const s = make()
    expect(s.push(r('a', '讲解5号链接', true, 1000))).not.toBeNull()
    expect(s.push(r('b', '讲解5号链接', true, 2000))).toBeNull()
    s.clearDedupe(5)
    expect(s.push(r('c', '讲解5号链接', true, 2500))).toMatchObject({ command: { cartIndex: 5 } })
    s.clearDedupe()
    expect(s.push(r('d', '讲解5号链接', true, 3000))).toMatchObject({ command: { cartIndex: 5 } })
  })

  it('改口流式中间结果“弹一下5号，不对”不会抢跑旧号，终句正确命中新号', () => {
    const s = make()
    expect(s.push(r('a', '弹一下5号，', false, 1000))).toBeNull()
    expect(s.push(r('a', '弹一下5号，不对，', false, 1200))).toBeNull()
    expect(s.push(r('a', '弹一下5号，不对，7号链接', true, 1500))).toMatchObject({ command: { cartIndex: 7 } })
  })
})
