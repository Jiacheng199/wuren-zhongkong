import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_PROMPTER_SCREEN, type LiveCommentsState, type OrderAlert, type OrderAlertState, type PrompterScreenConfig, type PrompterScreenState } from '@shared/prompterScreen'
import type { SessionConfig } from '@shared/types'
import { DEMO_CONFIG, demoProductMetrics, demoPrompterScreen, demoState } from '../demo'
import { isWidePicture, Prompter } from '../Prompter'
import { LIVE_COMMENTS_SHOW, LiveComments } from './LiveComments'
import { ORDER_ALERT_SHOW_MS, OrderAlertBanner, orderAlertView } from './OrderAlertBanner'

// 联调按这个标记找 OBS 画面、读 data-mode 和 data-state，它在 ObsView 自己的根元素上
vi.mock('./ObsView', () => ({ ObsView: () => h('div', { 'data-testid': 'prompter-obs', 'data-mode': 'camera', 'data-state': 'ok' }) }))

const AT = 1_700_000_000_000

const orders = (recent: OrderAlert[] = [], status: OrderAlertState['status'] = 'ready'): OrderAlertState => ({ status, recent })
const liveComments = (n: number): LiveCommentsState => ({
  enabled: true,
  live: true,
  comments: Array.from({ length: n }, (_, i) => ({ id: `c${i}`, at: AT - (n - i) * 1000, user: `观众${i}`, text: `第 ${i} 句` }))
})

/** 三块各自开没开；comments 由主进程的状态决定，另外两块看配置 */
function show(on: { obs?: boolean; comments?: boolean; orders?: boolean }, extra: { screen?: Partial<PrompterScreenState> | null; config?: Partial<SessionConfig>; now?: number } = {}): string {
  const screenConfig: PrompterScreenConfig = {
    orderAlert: { enabled: on.orders === true },
    liveComments: { enabled: on.comments === true, showUser: true },
    obs: { ...DEFAULT_PROMPTER_SCREEN.obs, enabled: on.obs === true }
  }
  const screen: PrompterScreenState | null =
    extra.screen === null
      ? null
      : { orders: orders(), comments: on.comments ? liveComments(3) : { enabled: false, live: true, comments: [] }, obs: { state: 'camera' }, ...extra.screen }
  const now = extra.now ?? AT + 1000
  return renderToStaticMarkup(
    h(Prompter, {
      state: demoState(AT, AT + 1000),
      config: { ...DEMO_CONFIG, prompterScreen: screenConfig, ...extra.config },
      comments: null,
      productMetrics: demoProductMetrics(AT, AT + 1000),
      screen,
      now
    })
  )
}

const OBS = 'data-testid="prompter-obs"'
const COMMENTS = 'data-testid="prompter-live-comments"'
const ORDER = 'data-testid="prompter-order-alert"'

describe('提词屏三块新内容的开关（RD-0088～0090）', () => {
  const alert: OrderAlert = { id: 'o1', at: AT, orders: 1 }

  it('三块都关：和没有这几块的旧版主程序完全一样，用原来的排版', () => {
    const off = show({})
    expect(off).toContain('class="pp"')
    expect(off).not.toContain('pp-screen')
    expect(off).toBe(show({ obs: true, comments: true, orders: true }, { screen: null }))
  })

  it('开哪块出哪块', () => {
    for (const obs of [true, false])
      for (const comments of [true, false])
        for (const withOrders of [true, false]) {
          const html = show({ obs, comments, orders: withOrders }, { screen: { orders: orders([alert]) } })
          expect([html.includes(OBS), html.includes(COMMENTS), html.includes(ORDER)]).toEqual([obs, comments, withOrders])
          expect(html.includes('pp-screen')).toBe(obs || comments || withOrders)
        }
  })

  it('OBS 画面的标记只有 ObsView 自己那一个，外框不能重名', () => {
    const html = show({ obs: true, comments: true, orders: true })
    expect(html.split(OBS).length - 1).toBe(1)
    expect(html).toMatch(/data-testid="prompter-obs" data-mode="camera" data-state="ok"/)
  })

  it('原有的内容在每种组合里都只出现一次', () => {
    for (const on of [{ obs: true }, { comments: true }, { orders: true }, { obs: true, comments: true, orders: true }]) {
      const html = show(on)
      for (const part of ['自动运行中', '在线人数', '开播时长', 'aria-label="当前讲解"', 'data-testid="prompter-product-rank"', 'aria-label="提醒"', '即将执行', 'aria-label="下一个脚本动作"', 'aria-label="观众在问什么"']) {
        expect(html.split(part).length, `${JSON.stringify(on)} ${part}`).toBe(part === '即将执行' ? 3 : 2)
      }
    }
  })

  it('配置里还没有这一块时按默认：下单提示和评论开，OBS 画面关', () => {
    const html = show({ comments: true }, { config: { prompterScreen: undefined }, screen: { orders: orders([alert]) } })
    expect(html).toContain(COMMENTS)
    expect(html).toContain(ORDER)
    expect(html).not.toContain(OBS)
  })

  it('关掉评论和商品榜：正在讲解放大', () => {
    const noRank = { prompterProductRank: { enabled: false, topN: 5, highlightSignals: true } }
    expect(show({ obs: true }, { config: noRank })).toContain('pp-no-rank')
    expect(show({ obs: true, comments: true }, { config: noRank })).not.toContain('pp-no-rank')
  })

  it('画面横竖按已经画出来的大小认，没画过的画布不算', () => {
    expect(isWidePicture(1920, 1080)).toBe(true)
    expect(isWidePicture(1080, 1920)).toBe(false)
    expect(isWidePicture(300, 150)).toBeUndefined()
    expect(isWidePicture(0, 0)).toBeUndefined()
  })
})

describe('下单提示', () => {
  const banner = (state: OrderAlertState | undefined, now = AT): string => renderToStaticMarkup(h(OrderAlertBanner, { state, now }))
  const words = (html: string): string => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()

  it('单数、金额、商品序号都有', () => {
    const html = banner(orders([{ id: 'o7', at: AT, orders: 2, amountYuan: 398, cartIndexes: [3] }]))
    expect(html).toContain('data-order-id="o7"')
    expect(words(html)).toBe('新成交 +2 单 ¥398 · 3 号')
  })

  it('缺什么不写什么，不出现 undefined 和 NaN', () => {
    const text = (a: Partial<OrderAlert>): string => words(banner(orders([{ id: 'o', at: AT, ...a }])))
    expect(text({ orders: 1 })).toBe('新成交 +1 单')
    expect(text({ amountYuan: 19.9 })).toBe('新成交 ¥19.9')
    expect(text({ amountYuan: 1398.456, cartIndexes: [3, 5] })).toBe('新成交 ¥1,398.46 · 3、5 号')
    expect(text({ orders: 30, amountYuan: 12_600, cartIndexes: [3, 5, 9] })).toBe('新成交 +30 单 ¥1.3万 · 3、5 号等')
    expect(text({ orders: 2, amountYuan: NaN, cartIndexes: [] })).toBe('新成交 +2 单')
    expect(text({ orders: 0, amountYuan: -5 })).toBe('')
    expect(text({})).toBe('')
  })

  it('只亮 8 秒：快结束时淡出，过了就没有，几分钟前的旧提示不弹', () => {
    const recent: OrderAlert[] = [{ id: 'o1', at: AT, orders: 1 }]
    expect(orderAlertView(recent, AT)).toMatchObject({ id: 'o1', leaving: false })
    // 界面的时钟比主进程晚一点点
    expect(orderAlertView(recent, AT - 200)).toMatchObject({ id: 'o1' })
    expect(orderAlertView(recent, AT + ORDER_ALERT_SHOW_MS - 600)).toMatchObject({ leaving: false })
    expect(orderAlertView(recent, AT + ORDER_ALERT_SHOW_MS - 400)).toMatchObject({ leaving: true })
    expect(orderAlertView(recent, AT + ORDER_ALERT_SHOW_MS)).toBeNull()
    expect(orderAlertView(recent, AT + 180_000)).toBeNull()
    expect(orderAlertView([], AT)).toBeNull()
  })

  it('连着来新的就换成新的，旧的不再出现', () => {
    const html = banner(orders([{ id: 'new', at: AT + 2000, orders: 1 }, { id: 'old', at: AT, orders: 9 }]), AT + 2000)
    expect(html).toContain('data-order-id="new"')
    expect(html).not.toContain('+9 单')
  })

  it('接通大屏但读不到成交数时小字说明；没接通、关着、旧版主程序都不说', () => {
    expect(words(banner(orders([], 'noData')))).toContain('读不到成交数')
  })
  it('大屏断过、可能漏了几单：写 45 秒，用“可能”；有新成交先显示新成交', () => {
    const missed = { ...orders([]), missed: { at: AT, orders: 3 } }
    expect(words(banner(missed, AT + 1_000))).toContain('可能有 3 单没提示到')
    expect(banner(missed, AT + 46_000)).toBe('')
    expect(banner({ ...missed, missed: { at: AT, orders: 0 } }, AT + 1_000)).toBe('')
    expect(banner(orders([], 'noScreen'))).toBe('')
    expect(banner(orders([], 'ready'))).toBe('')
    expect(banner(orders([{ id: 'o', at: AT, orders: 1 }], 'off'))).toBe('')
    expect(banner(undefined)).toBe('')
  })
})

describe('实时评论', () => {
  const list = (state: LiveCommentsState | undefined, now = AT): string => renderToStaticMarkup(h(LiveComments, { state, now }))

  it('旧的在前新的在后，只留最近的几条', () => {
    const html = list(liveComments(LIVE_COMMENTS_SHOW + 5))
    expect(html.split('data-testid="prompter-live-comment"').length - 1).toBe(LIVE_COMMENTS_SHOW)
    expect(html).not.toContain('第 4 句')
    expect(html.indexOf('第 5 句')).toBeLessThan(html.indexOf(`第 ${LIVE_COMMENTS_SHOW + 4} 句`))
  })

  it('刚到的才有入场效果', () => {
    const state: LiveCommentsState = { enabled: true, live: true, comments: [{ id: 'a', at: AT - 60_000, text: '早就来的' }, { id: 'b', at: AT, text: '刚到的' }] }
    expect(list(state).split('ps-comment-fresh').length - 1).toBe(1)
  })

  it('没有昵称就只写文字；文字原样显示，不当成网页代码', () => {
    const html = list({ enabled: true, live: true, comments: [{ id: 'a', at: AT, text: '<b>几号</b>' }] })
    expect(html).toContain('&lt;b&gt;几号&lt;/b&gt;')
    expect(html).not.toContain('ps-comment-user')
  })

  it('没开播、还没有评论时说一句；关着和旧版主程序不显示', () => {
    expect(list({ enabled: true, live: false, comments: [] })).toContain('还没开播')
    expect(list({ enabled: true, live: true, comments: [] })).toContain('还没有观众评论')
    expect(list({ enabled: false, live: true, comments: [] })).toBe('')
    expect(list(undefined)).toBe('')
  })
})

describe('演示用的数据', () => {
  it('同一时刻结果相同，评论每几秒来一条，隔一阵来一单', () => {
    expect(demoPrompterScreen(AT, AT + 40_000)).toEqual(demoPrompterScreen(AT, AT + 40_000))
    const at = (sec: number): PrompterScreenState => demoPrompterScreen(AT, AT + sec * 1000)
    expect(at(0).comments.comments.length).toBeGreaterThan(5)
    expect(at(3).comments.comments.at(-1)!.id).not.toBe(at(0).comments.comments.at(-1)!.id)
    expect(at(0).orders.recent).toEqual([])
    expect(at(7).orders.recent).toHaveLength(1)
    expect(at(30).orders.recent).toHaveLength(2)
    for (const c of at(3600).comments.comments) expect(c.at).toBeLessThanOrEqual(AT + 3_600_000)
  })
})
