import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_PROMPTER_SCREEN, explainKey, productDetails, type OrderAlert, type OrderAlertState, type PrompterScreenConfig, type PrompterScreenState } from '@shared/prompterScreen'
import type { SessionConfig } from '@shared/types'
import { DEMO_CONFIG, demoProductMetrics, demoPrompterScreen, demoState } from '../demo'
import { isWidePicture, Prompter } from '../Prompter'
import { ORDER_ALERT_SHOW_MS, OrderAlertBanner, orderAlertView } from './OrderAlertBanner'

// 联调按这个标记找 OBS 画面、读 data-mode 和 data-state，它在 ObsView 自己的根元素上
vi.mock('./ObsView', () => ({ ObsView: () => h('div', { 'data-testid': 'prompter-obs', 'data-mode': 'camera', 'data-state': 'ok' }) }))

const AT = 1_700_000_000_000

const orders = (recent: OrderAlert[] = [], status: OrderAlertState['status'] = 'ready'): OrderAlertState => ({ status, recent })

function show(on: { obs?: boolean; orders?: boolean }, extra: { screen?: Partial<PrompterScreenState> | null; config?: Partial<SessionConfig>; now?: number } = {}): string {
  const screenConfig: PrompterScreenConfig = {
    orderAlert: { enabled: on.orders === true },
    obs: { ...DEFAULT_PROMPTER_SCREEN.obs, enabled: on.obs === true }
  }
  const screen: PrompterScreenState | null =
    extra.screen === null
      ? null
      : { orders: orders(), product: null, obs: { state: 'camera' }, ...extra.screen }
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
const PRODUCT = 'data-testid="prompter-product-details"'
const ORDER = 'data-testid="prompter-order-alert"'

describe('提词屏常驻资料与画面、下单提示开关', () => {
  const alert: OrderAlert = { id: 'o1', at: AT, orders: 1 }

  it('商品资料常驻，五项各出现一次，不再显示实时评论', () => {
    const html = show({})
    expect(html.match(/<dt>[^<]+<\/dt>/g)).toEqual(['跟高', '内里', '鞋面', '鞋底', '卖点'].map((s) => `<dt>${s}</dt>`))
    expect(html).not.toContain('实时评论')
  })

  it('旧版没有提词屏接口时使用原来的排版', () => {
    const old = show({ obs: true, orders: true }, { screen: null })
    expect(old).toContain('class="pp"')
    expect(old).not.toContain('pp-screen')
  })

  it('开哪块出哪块，商品资料一直保留', () => {
    for (const obs of [true, false])
      for (const withOrders of [true, false]) {
        const html = show({ obs, orders: withOrders }, { screen: { orders: orders([alert]) } })
        expect([html.includes(OBS), html.includes(PRODUCT), html.includes(ORDER)]).toEqual([obs, true, withOrders])
      }
  })

  it('OBS 画面的标记只有 ObsView 自己那一个，外框不能重名', () => {
    const html = show({ obs: true, orders: true })
    expect(html.split(OBS).length - 1).toBe(1)
    expect(html).toMatch(/data-testid="prompter-obs" data-mode="camera" data-state="ok"/)
  })

  it('原有的内容在每种组合里都只出现一次', () => {
    for (const on of [{ obs: true }, {}, { orders: true }, { obs: true, orders: true }]) {
      const html = show(on)
      for (const part of ['自动运行中', '在线人数', '开播时长', 'aria-label="当前讲解"', 'data-testid="prompter-product-rank"', 'aria-label="提醒"', '即将执行', 'aria-label="下一个脚本动作"', 'aria-label="观众在问什么"']) {
        expect(html.split(part).length, `${JSON.stringify(on)} ${part}`).toBe(part === '即将执行' ? 3 : 2)
      }
    }
  })

  it('配置里还没有这一块时按默认：下单提示开，OBS 画面关', () => {
    const html = show({}, { config: { prompterScreen: undefined }, screen: { orders: orders([alert]) } })
    expect(html).toContain(PRODUCT)
    expect(html).toContain(ORDER)
    expect(html).not.toContain(OBS)
  })

  it('关掉商品榜也保留资料', () => {
    const noRank = { prompterProductRank: { enabled: false, topN: 5, highlightSignals: true } }
    const html = show({ obs: true }, { config: noRank })
    expect(html).toContain(PRODUCT)
    expect(html).not.toContain('prompter-product-rank')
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
    expect(words(html)).toBe('新成交 3 号链接 +2 单 ¥398')
  })

  it('缺什么不写什么，不出现 undefined 和 NaN', () => {
    const text = (a: Partial<OrderAlert>): string => words(banner(orders([{ id: 'o', at: AT, ...a }])))
    expect(text({ orders: 1 })).toBe('新成交 +1 单')
    expect(text({ amountYuan: 19.9 })).toBe('新成交 ¥19.9')
    expect(text({ amountYuan: 1398.456, cartIndexes: [3, 5] })).toBe('新成交 3、5 号链接 ¥1,398.46')
    expect(text({ orders: 30, amountYuan: 12_600, cartIndexes: [3, 5, 9] })).toBe('新成交 3、5、9 号链接 +30 单 ¥1.3万')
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

describe('提词屏当前商品资料', () => {
  const explain = demoState(AT, AT + 1000).currentExplain!
  const product = {
    key: explainKey(explain),
    name: '测试鞋',
    details: productDetails([
      { label: '跟高', value: '黑 3.5 厘米；白 4 厘米' },
      { label: '内里材料', value: '猪皮' },
      { label: '内里加绒', value: '加绒' },
      { label: '加绒克数', value: '350g' },
      { label: '鞋面材料', value: '头层牛皮' },
      { label: '大底材料', value: '橡胶' },
      { label: '中底材料', value: 'EVA' },
      { label: '卖点', value: '<b>轻便</b>' },
      { label: '尺码建议', value: '不展示的尺码建议' },
      { label: '工厂货号', value: '工厂货号不能显示' }
    ])
  }

  it('五项按颜色展示，内里、鞋底合并，文字不当成网页代码', () => {
    const html = show({}, { screen: { product } }).replace(/<[^>]+>/g, '')
    for (const text of ['测试鞋', '黑 3.5 厘米；白 4 厘米', '猪皮 · 加绒 · 350g', '头层牛皮', '大底 橡胶 · 中底 EVA', '&lt;b&gt;轻便&lt;/b&gt;']) expect(html).toContain(text)
    expect(html).not.toMatch(/工厂货号|不展示的尺码建议|未填写|暂无资料/)
  })

  it('缺项不删，不把增高、整鞋材质或特殊工艺当成跟高、鞋面或卖点', () => {
    const details = productDetails([{ label: '增高', value: '5厘米' }, { label: '材质', value: '牛皮' }, { label: '特殊工艺', value: '手工缝线' }, { label: '中底材料', value: 'EVA' }])
    const html = show({}, { screen: { product: { ...product, details } } })
    expect(html).toContain('中底 EVA')
    expect(html).not.toMatch(/5厘米|牛皮|手工缝线/)
    expect(html.match(/未填写/g)).toHaveLength(4)
  })

  it('新旧状态到达顺序不同，同一序号换款或资料过期都不留上一款', () => {
    const changed = { ...product, key: explainKey({ ...explain, productId: 'p2' }) }
    for (const stale of [changed, { ...product, until: AT }, null]) {
      const html = show({}, { screen: { product: stale } })
      expect(html).not.toMatch(/测试鞋|头层牛皮|3.5 厘米/)
      expect(html.match(/暂无资料/g)).toHaveLength(5)
    }
  })
})

describe('演示用的数据', () => {
  it('演示第三款鞋时展示鞋的资料，离开就清空，隔一阵来一单', () => {
    const at = (sec: number): PrompterScreenState => demoPrompterScreen(AT, AT + sec * 1000)
    expect(at(0).product).toBeNull()
    expect(at(85).product?.details.鞋面).toBe('头层牛皮')
    expect(at(116).product).toBeNull()
    expect(at(0).orders.recent).toEqual([])
    expect(at(7).orders.recent).toHaveLength(1)
    expect(at(30).orders.recent).toHaveLength(2)
  })
})
