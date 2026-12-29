import { describe, expect, it } from 'vitest'
import type { ActionRecord, Product, UpcomingItem } from '@shared/types'
import {
  activeNotices,
  currentProduct,
  formatCount,
  formatElapsed,
  formatProduct,
  formatRemaining,
  formatUpcoming,
  NOTICE_FADE_MS,
  NOTICE_TTL_MS,
  nextUpcoming,
  onlineTrend,
  pendingViews,
  productName,
  pushSample,
  secondsLeft,
  sparklinePoints
} from './logic'

const products: Product[] = [
  { id: 'a', cartIndex: 3, title: '经典款百搭小白鞋', shortName: '小白鞋', aliases: [] },
  { id: 'b', cartIndex: 4, title: '防晒冰袖 两双装', aliases: [] },
  { id: 'c', cartIndex: 5, title: '托特包', shortName: '  ', aliases: [] }
]

function rec(p: Partial<ActionRecord> & Pick<ActionRecord, 'id' | 'kind' | 'status' | 'createdAt'>): ActionRecord {
  return { feature: 'F2', level: 'hint', reason: { type: 'manual', by: 'operator' }, summary: '', statusAt: p.createdAt, ...p }
}

describe('商品名', () => {
  it('有短名用短名，没有用标题，配置里没有用页面标题', () => {
    expect(productName(3, products)).toBe('小白鞋')
    expect(productName(4, products)).toBe('防晒冰袖 两双装')
    expect(productName(5, products)).toBe('托特包')
    expect(productName(9, products, '页面上的标题')).toBe('页面上的标题')
    expect(productName(9, products)).toBe('')
    expect(productName(3, undefined, '页面标题')).toBe('页面标题')
  })

  it('格式是“3 号 小白鞋”，没有名字只显示序号', () => {
    expect(formatProduct({ cartIndex: 3, name: '小白鞋' })).toBe('3 号 小白鞋')
    expect(formatProduct({ cartIndex: 7, name: '' })).toBe('7 号')
  })

  it('当前讲解：没有讲解返回 null', () => {
    expect(currentProduct({}, { products })).toBeNull()
    expect(currentProduct({ currentExplain: { cartIndex: 3 } }, { products })).toEqual({ cartIndex: 3, name: '小白鞋' })
    expect(currentProduct({ currentExplain: { cartIndex: 8, title: '新品' } }, null)).toEqual({ cartIndex: 8, name: '新品' })
  })

  it('同号换款后对不上手动表的商品 ID，不把旧短名放在新商品上', () => {
    const id = '1'.repeat(19)
    const config = { products: [{ ...products[0]!, id }] }
    const cur = { cartIndex: 3, title: '另一款鞋', pageRowId: '2'.repeat(19) }
    expect(currentProduct({ currentExplain: cur }, config)?.name).toBe('另一款鞋')
    expect(currentProduct({ currentExplain: { ...cur, pageRowId: id } }, config)?.name).toBe('小白鞋')
  })
})

describe('时间文字', () => {
  it('剩余时间向上取整', () => {
    expect(formatRemaining(0)).toBe('0 秒')
    expect(formatRemaining(200)).toBe('1 秒')
    expect(formatRemaining(59_001)).toBe('1 分')
    expect(formatRemaining(130_000)).toBe('2 分 10 秒')
    expect(formatRemaining(120_000)).toBe('2 分')
    expect(formatRemaining(3_600_000)).toBe('1 小时')
    expect(formatRemaining(3_900_000)).toBe('1 小时 5 分')
    expect(formatRemaining(-5000)).toBe('0 秒')
  })

  it('倒数秒数', () => {
    expect(secondsLeft(10_000, 7_100)).toBe(3)
    expect(secondsLeft(10_000, 10_000)).toBe(0)
    expect(secondsLeft(10_000, 12_000)).toBe(0)
    expect(secondsLeft(undefined, 0)).toBe(0)
  })

  it('开播时长', () => {
    expect(formatElapsed(65_000)).toBe('01:05')
    expect(formatElapsed(3_723_000)).toBe('1:02:03')
    expect(formatElapsed(-1)).toBe('00:00')
  })
})

describe('下一个脚本动作', () => {
  const now = 1_000_000
  const items: UpcomingItem[] = [
    { id: '1', ruleId: 'r', dueAt: now + 60_000, summary: '提醒点关注', skipped: false },
    { id: '2', ruleId: 'r', dueAt: now + 10_000, summary: '发券', skipped: true },
    { id: '3', ruleId: 'r', dueAt: now + 130_000, summary: '发福袋', skipped: false },
    { id: '4', ruleId: 'r', dueAt: now - 60_000, summary: '早过点了', skipped: false }
  ]

  it('取最近一条没被跳过、没过点的', () => {
    expect(nextUpcoming(items, now)?.id).toBe('1')
    expect(nextUpcoming(items, now + 61_000)?.id).toBe('1') // 刚过点 1 秒还显示
    expect(nextUpcoming(items, now + 64_000)?.id).toBe('3')
    expect(nextUpcoming([], now)).toBeNull()
    expect(nextUpcoming([items[1]!], now)).toBeNull()
  })

  it('文案“2 分 10 秒后：发福袋”', () => {
    expect(formatUpcoming(items[2]!, now).text).toBe('2 分 10 秒后：发福袋')
    expect(formatUpcoming(items[0]!, now + 60_000).text).toBe('马上：提醒点关注')
  })
})

describe('倒数和等确认', () => {
  it('只要倒数中和等确认的，快到期的在前', () => {
    const now = 0
    const views = pendingViews(
      [
        rec({ id: 'c', kind: 'grantLuckyBag', status: 'pendingConfirm', createdAt: 0, deadlineAt: 9_500, summary: '发福袋' }),
        rec({ id: 'a', kind: 'flashStart', status: 'countdown', createdAt: 0, deadlineAt: 2_100, summary: '3 号小白鞋 即将改价 199 → 99' }),
        rec({ id: 'x', kind: 'explain', status: 'executing', createdAt: 0 })
      ],
      now
    )
    expect(views.map((v) => [v.id, v.phase, v.seconds])).toEqual([
      ['a', 'countdown', 3],
      ['c', 'confirm', 10]
    ])
    expect(views[0]!.summary).toBe('3 号小白鞋 即将改价 199 → 99')
    expect(views[1]!.phaseText).toBe('等中控确认')
  })
})

describe('给主播的提醒', () => {
  const base = 100_000

  it('显示 prompterNotice，被拦下的不显示，超时不显示', () => {
    const recent = [
      rec({ id: 'n1', kind: 'prompterNotice', status: 'succeeded', createdAt: base, summary: '福袋已发，提醒大家参与' }),
      rec({ id: 'n2', kind: 'prompterNotice', status: 'blocked', createdAt: base, summary: '不该显示' }),
      rec({ id: 'n3', kind: 'prompterNotice', status: 'succeeded', createdAt: base - NOTICE_TTL_MS, summary: '太旧' }),
      rec({ id: 'n4', kind: 'grantLuckyBag', status: 'succeeded', createdAt: base, summary: '不是提醒' })
    ]
    const out = activeNotices({ recent }, null, base + 1000)
    expect(out.map((n) => n.text)).toEqual(['福袋已发，提醒大家参与'])
    expect(out[0]!.opacity).toBe(1)
  })

  it('最后几秒淡出', () => {
    const recent = [rec({ id: 'n', kind: 'prompterNotice', status: 'hinted', createdAt: base, summary: '提醒' })]
    const half = activeNotices({ recent }, null, base + NOTICE_TTL_MS - NOTICE_FADE_MS / 2)
    expect(half[0]!.opacity).toBeCloseTo(0.5)
    expect(activeNotices({ recent }, null, base + NOTICE_TTL_MS)).toEqual([])
  })

  it('提示档的讲解显示“该切到 3 号 小白鞋 了”，已经切过去就不显示', () => {
    const recent = [
      rec({ id: 'h', kind: 'explain', status: 'hinted', cartIndex: 3, createdAt: base, summary: '讲解 3 号' }),
      rec({ id: 'old', kind: 'prompterNotice', status: 'succeeded', createdAt: base - 5000, summary: '更早的提醒' })
    ]
    const out = activeNotices({ recent }, { products }, base + 100)
    expect(out.map((n) => [n.type, n.text])).toEqual([
      ['switch', '该切到 3 号 小白鞋 了'],
      ['notice', '更早的提醒']
    ])
    const switched = activeNotices({ recent, currentExplain: { cartIndex: 3 } }, { products }, base + 100)
    expect(switched.map((n) => n.id)).toEqual(['old'])
  })

  it('确认档里已执行的讲解不算提醒', () => {
    const recent = [rec({ id: 'e', kind: 'explain', status: 'succeeded', cartIndex: 3, createdAt: base })]
    expect(activeNotices({ recent }, { products }, base)).toEqual([])
  })
})

describe('在线人数', () => {
  it('样本：没有数据不加，同一秒只留最后一个，过旧的丢掉', () => {
    let s = pushSample([], 0, undefined)
    expect(s).toEqual([])
    s = pushSample(s, 0, 100)
    s = pushSample(s, 500, 105)
    expect(s).toEqual([{ at: 500, count: 105 }])
    s = pushSample(s, 2000, 110)
    expect(s).toHaveLength(2)
    s = pushSample(s, 2000 + 11 * 60_000, 120, 10 * 60_000)
    expect(s).toEqual([{ at: 2000 + 11 * 60_000, count: 120 }])
  })

  it('每 250 毫秒刷新一次也能逐秒积累样本', () => {
    let s: ReturnType<typeof pushSample> = []
    for (let t = 0; t < 10_000; t += 250) s = pushSample(s, t, 100 + t / 1000)
    expect(s).toHaveLength(10)
  })

  it('趋势：和 1 分钟前比，变化小算持平，样本不够返回 null', () => {
    const now = 200_000
    expect(onlineTrend([], now)).toBeNull()
    expect(onlineTrend([{ at: now, count: 100 }], now)).toBeNull()
    const up = [
      { at: now - 120_000, count: 10 },
      { at: now - 50_000, count: 1000 },
      { at: now, count: 1100 }
    ]
    expect(onlineTrend(up, now)).toEqual({ delta: 100, direction: 'up' })
    expect(onlineTrend([{ at: now - 50_000, count: 1000 }, { at: now, count: 990 }], now)).toEqual({ delta: -10, direction: 'flat' })
    expect(onlineTrend([{ at: now - 50_000, count: 1000 }, { at: now, count: 900 }], now)?.direction).toBe('down')
  })

  it('人数写法', () => {
    expect(formatCount(999)).toBe('999')
    expect(formatCount(12_345)).toBe('1.2万')
    expect(formatCount(20_000)).toBe('2万')
    expect(formatCount(1_234_567)).toBe('123万')
  })

  it('小折线', () => {
    expect(sparklinePoints([{ at: 0, count: 1 }], 100, 20)).toBe('')
    expect(
      sparklinePoints(
        [
          { at: 0, count: 10 },
          { at: 50, count: 20 },
          { at: 100, count: 15 }
        ],
        100,
        20
      )
    ).toBe('0,20 50,0 100,10')
  })
})
