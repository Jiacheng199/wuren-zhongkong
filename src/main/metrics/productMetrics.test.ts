import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_PRODUCT_COLLECT_FIELDS,
  EMPTY_SCREEN_COLUMNS,
  type ProductMetricsState,
  type ScreenProductSample
} from '@shared/productMetrics'
import { detectLiveScreenVariant, isLiveScreenUrl, liveScreenShopUrl, liveScreenTalentUrl, liveScreenUrl } from '../webTabs'
import {
  buildMissingColumnHint,
  computeClicksTrend,
  createProductMetricsTracker,
  createScreenSampleArbiter,
  evaluateProductSignal,
  sanitizeScreenSample
} from './productMetrics'

function makeSample(overrides: Partial<ScreenProductSample> = {}): ScreenProductSample {
  return {
    at: 1_000_000,
    tab: 'cart',
    columns: {
      hasClicks5m: true,
      hasClickRate: true,
      hasClickConvertRate: true,
      hasExposureConvertRate: true
    },
    rows: [],
    ...overrides
  }
}

describe('productMetrics 时间序列、Top-N 排行与信号引擎', () => {
  it('按近 5 分钟点击降序、转化率降序、序号升序排序并支持 topN（3–10 边界钳位）', () => {
    let clock = 1_000_000
    const tracker = createProductMetricsTracker({ now: () => clock })

    const state = tracker.ingestSample(
      makeSample({
        at: clock,
        rows: [
          { cartIndex: 1, title: '商品1', clicks5m: 10, clickConvertRatePct: 2.0 },
          { cartIndex: 2, title: '商品2', clicks5m: 25, clickConvertRatePct: 3.0 },
          { cartIndex: 3, title: '商品3', clicks5m: 10, clickConvertRatePct: 5.0 },
          { cartIndex: 4, title: '商品4', clicks5m: 10, clickConvertRatePct: 5.0 },
          { cartIndex: 5, title: '商品5', clicks5m: 4, clickConvertRatePct: 1.0 },
          { cartIndex: 6, title: '商品6-缺点击但有点击率', clickRatePct: 9.0 },
          { cartIndex: 7, title: '商品7-无任何有效指标' },
          { cartIndex: 8, title: '商品8', clicks5m: 3 },
          { cartIndex: 9, title: '商品9', clicks5m: 2 },
          { cartIndex: 10, title: '商品10', clicks5m: 2 },
          { cartIndex: 11, title: '商品11', clicks5m: 1 },
          { cartIndex: 12, title: '商品12', clicks5m: 1 }
        ]
      })
    )

    expect(state.connected).toBe(true)
    expect(state.totalRows).toBe(12)
    expect(state.ranking.map((r) => [r.rank, r.cartIndex, r.clicks5m])).toEqual([
      [1, 2, 25],
      [2, 3, 10],
      [3, 4, 10],
      [4, 1, 10],
      [5, 5, 4]
    ])

    // topN 下界钳位到 3，中间值 8 生效，上界钳位到 10
    tracker.setConfig({ topN: 1 })
    expect(tracker.getState().ranking).toHaveLength(3)
    tracker.setConfig({ topN: 8 })
    expect(tracker.getState().ranking).toHaveLength(8)
    tracker.setConfig({ topN: 15 })
    expect(tracker.getState().ranking).toHaveLength(10)
  })

  it('转化率口径：优先点击-成交转化率，未勾选时自动回退曝光-成交转化率并生成精确缺列提示', () => {
    const tracker = createProductMetricsTracker({ now: () => 2_000_000 })

    // 1. 缺点击率 + 缺点击转化（自动回退曝光转化）
    const s1 = tracker.ingestSample(
      makeSample({
        at: 2_000_000,
        columns: {
          hasClicks5m: true,
          hasClickRate: false,
          hasClickConvertRate: false,
          hasExposureConvertRate: true
        },
        rows: [{ cartIndex: 1, title: '商品A', clicks5m: 15, exposureConvertRatePct: 0.62 }]
      })
    )
    expect(s1.conversionRateKind).toBe('exposure')
    expect(s1.ranking[0]).toMatchObject({
      conversionRatePct: 0.62,
      conversionRateKind: 'exposure',
      exposureConvertRatePct: 0.62
    })
    expect(s1.missingColumnHint).toBe(
      '大屏未勾选“曝光-点击转化率”和“点击-成交转化率”，请在大屏右上角「配置列表」勾选（当前转化率暂按曝光-成交转化率显示）'
    )

    // 2. 仅缺点击率
    const s2 = tracker.ingestSample(
      makeSample({
        at: 2_005_000,
        columns: {
          hasClicks5m: true,
          hasClickRate: false,
          hasClickConvertRate: true,
          hasExposureConvertRate: true
        },
        rows: [{ cartIndex: 1, title: '商品A', clicks5m: 15, clickConvertRatePct: 3.2, exposureConvertRatePct: 0.62 }]
      })
    )
    expect(s2.conversionRateKind).toBe('click')
    expect(s2.ranking[0]).toMatchObject({
      conversionRatePct: 3.2,
      conversionRateKind: 'click',
      clickConvertRatePct: 3.2,
      exposureConvertRatePct: 0.62
    })
    expect(s2.missingColumnHint).toBe('大屏未勾选“曝光-点击转化率”，请在大屏右上角「配置列表」勾选以显示点击率')

    // 3. 仅缺点击转化（回退曝光转化）
    const s3 = tracker.ingestSample(
      makeSample({
        at: 2_010_000,
        columns: {
          hasClicks5m: true,
          hasClickRate: true,
          hasClickConvertRate: false,
          hasExposureConvertRate: true
        },
        rows: [{ cartIndex: 1, title: '商品A', clicks5m: 15, clickRatePct: 11.4, exposureConvertRatePct: 0.72 }]
      })
    )
    expect(s3.conversionRateKind).toBe('exposure')
    expect(s3.missingColumnHint).toBe(
      '大屏未勾选“点击-成交转化率”，当前暂按“曝光-成交转化率”显示，可在大屏「配置列表」切换勾选'
    )

    // 4. 三列齐全
    const s4 = tracker.ingestSample(
      makeSample({
        at: 2_015_000,
        columns: {
          hasClicks5m: true,
          hasClickRate: true,
          hasClickConvertRate: true,
          hasExposureConvertRate: true
        },
        rows: [{ cartIndex: 1, title: '商品A', clicks5m: 15, clickRatePct: 11.4, clickConvertRatePct: 3.4 }]
      })
    )
    expect(s4.missingColumnHint).toBeUndefined()

    // 无表头无行时不提示
    expect(buildMissingColumnHint(EMPTY_SCREEN_COLUMNS, [], 'none')).toBeUndefined()
  })

  it('假时钟：30 分钟窗口修剪、基准趋势（up/down/flat/无基准）与高亮信号及并发优先级', () => {
    let clock = 10_000_000
    const tracker = createProductMetricsTracker({ now: () => clock, keepHistoryMs: 30 * 60_000 })

    // t = 0：首次采样，无历史基准点 -> rank 1 且 clicks5m=12 触发无基准“正在起量”
    const first = tracker.ingestSample(
      makeSample({
        at: clock,
        rows: [
          { cartIndex: 1, title: '爆款鞋', clicks5m: 12, clickRatePct: 10, clickConvertRatePct: 3.5 },
          { cartIndex: 2, title: '防晒衣', clicks5m: 8, clickRatePct: 9, exposureConvertRatePct: 0.32 },
          { cartIndex: 3, title: '基础T', clicks5m: 6, clickRatePct: 5, clickConvertRatePct: 4.0 }
        ]
      })
    )
    expect(first.ranking[0]?.clicksDelta).toBeUndefined()
    expect(first.ranking[0]?.clicksTrend).toBeUndefined()
    expect(first.ranking[0]?.signal).toMatchObject({ kind: 'surging', label: '正在起量' })

    // t = +3 分钟：商品 2 从 8 涨到 19（+11），同时命中“正在起量”与“点高转化低”，优先输出“点高转化低”并在 detail 体现 +11
    // 商品 1 从 12 降到 9（-3 -> down），商品 3 从 6 到 7（+1 -> flat）
    clock += 3 * 60_000
    const second = tracker.ingestSample(
      makeSample({
        at: clock,
        columns: {
          hasClicks5m: true,
          hasClickRate: true,
          hasClickConvertRate: false,
          hasExposureConvertRate: true
        },
        rows: [
          { cartIndex: 2, title: '防晒衣', clicks5m: 19, clickRatePct: 12, exposureConvertRatePct: 0.32 },
          { cartIndex: 1, title: '爆款鞋', clicks5m: 9, clickRatePct: 10, exposureConvertRatePct: 1.2 },
          { cartIndex: 3, title: '基础T', clicks5m: 7, clickRatePct: 6, exposureConvertRatePct: 1.0 }
        ]
      })
    )
    const item2 = second.ranking.find((r) => r.cartIndex === 2)!
    expect(item2.clicksDelta).toBe(11)
    expect(item2.clicksTrend).toBe('up')
    expect(item2.signal).toEqual({
      kind: 'highClickLowConvert',
      label: '点高转化低',
      detail: '近5分点击 19（+11），曝光转化 0.32%，建议补讲卖点/尺码'
    })

    const item1 = second.ranking.find((r) => r.cartIndex === 1)!
    expect(item1.clicksDelta).toBe(-3)
    expect(item1.clicksTrend).toBe('down')

    const item3 = second.ranking.find((r) => r.cartIndex === 3)!
    expect(item3.clicksDelta).toBe(1)
    expect(item3.clicksTrend).toBe('flat')

    // 关闭 highlightSignals 开关后不再输出 signal
    tracker.setConfig({ highlightSignals: false })
    expect(tracker.getState().ranking.every((r) => r.signal === undefined)).toBe(true)
    tracker.setConfig({ highlightSignals: true })
    expect(tracker.getState().ranking[0]?.signal?.kind).toBe('highClickLowConvert')

    // t = +35 分钟：旧采样点超过 30 分钟被自动修剪，且超出 [at-5m, at-45s] 窗口，不再产出 delta
    clock += 35 * 60_000
    const afterPrune = tracker.ingestSample(
      makeSample({
        at: clock,
        rows: [{ cartIndex: 2, title: '防晒衣', clicks5m: 6, clickRatePct: 9, clickConvertRatePct: 1.5 }]
      })
    )
    expect(afterPrune.ranking[0]?.clicksDelta).toBeUndefined()
    expect(afterPrune.ranking[0]?.clicksTrend).toBeUndefined()
    // clickRatePct >= 8 && clicks5m >= 5 && clickConvertRatePct < 2.0 仍命中“点高转化低”
    expect(afterPrune.ranking[0]?.signal?.kind).toBe('highClickLowConvert')
  })

  it('纯函数 computeClicksTrend 与 evaluateProductSignal 边界条件', () => {
    const at = 1_000_000
    // 窗口 [at-300s, at-45s] 内选最接近 at-180s 的点
    const trend = computeClicksTrend(
      [
        { at: at - 400_000, clicks5m: 1 }, // 超出 5 分钟
        { at: at - 240_000, clicks5m: 4 }, // 距 3m 为 60s
        { at: at - 170_000, clicks5m: 10 }, // 距 3m 为 10s（最接近）
        { at: at - 30_000, clicks5m: 15 } // 太近（< 45s）
      ],
      18,
      at
    )
    expect(trend).toEqual({ base: 10, clicksDelta: 8, clicksTrend: 'up' })

    // 基准为 0 时，+5 即可触发 surging
    expect(
      evaluateProductSignal({
        rank: 4,
        clicks5m: 5,
        base: 0,
        clicksDelta: 5,
        conversionRatePct: 3.0,
        conversionRateKind: 'click'
      })
    ).toEqual({
      kind: 'surging',
      label: '正在起量',
      detail: '近5分点击 5（+5），热度上升'
    })
  })

  it('setCurrentExplainIndex、断开保留 lastSampleAt、空表清空、blocked 保留排行与 reset', () => {
    const changes: ProductMetricsState[] = []
    let clock = 5_000_000
    const tracker = createProductMetricsTracker({
      now: () => clock,
      onChange: (s) => changes.push(s)
    })

    tracker.ingestSample(
      makeSample({
        at: clock,
        rows: [
          { cartIndex: 1, title: '商品1', clicks5m: 15 },
          { cartIndex: 2, title: '商品2', clicks5m: 8 }
        ]
      })
    )
    expect(tracker.getState().ranking[1]?.explaining).toBe(false)

    // 同步中控台当前讲解商品
    tracker.setCurrentExplainIndex(2)
    expect(tracker.getState().ranking[1]?.explaining).toBe(true)

    // 收到 blocked 快照：保留原排行并标 blocked=true
    clock += 5_000
    const blockedState = tracker.ingestSample(
      makeSample({ at: clock, rows: [], blocked: true })
    )
    expect(blockedState.blocked).toBe(true)
    expect(blockedState.ranking).toHaveLength(2)

    // 大屏断开：connected=false，保留 lastSampleAt
    tracker.setConnected(false)
    expect(tracker.getState().connected).toBe(false)
    expect(tracker.getState().lastSampleAt).toBe(clock)

    // 非 blocked 的空表上报：清空 ranking 且 totalRows=0
    clock += 5_000
    const emptyState = tracker.ingestSample(
      makeSample({ at: clock, rows: [], explicitlyEmpty: true })
    )
    expect(emptyState.blocked).toBeUndefined()
    expect(emptyState.ranking).toEqual([])
    expect(emptyState.totalRows).toBe(0)
    expect(emptyState.lastNonEmptyAt).toBe(5_000_000)

    // reset 恢复初始空状态
    tracker.reset()
    expect(tracker.getState()).toMatchObject({
      connected: false,
      tab: 'unknown',
      ranking: [],
      totalRows: 0
    })
    expect(tracker.getState().lastSampleAt).toBeUndefined()
    expect(changes.length).toBeGreaterThanOrEqual(5)
  })

  it('防御性校验不可信 IPC 载荷：非法输入不抛错、坏字段被丢弃、重复序号合并', () => {
    const onChange = vi.fn()
    const tracker = createProductMetricsTracker({ now: () => 9_000_000, onChange })

    for (const bad of [null, undefined, 'str', 123, [1, 2, 3]]) {
      expect(sanitizeScreenSample(bad, 9_000_000)).toBeNull()
      expect(() => tracker.ingestSample(bad)).not.toThrow()
    }
    expect(onChange).not.toHaveBeenCalled()

    const state = tracker.ingestSample({
      at: Number.NaN,
      tab: 'evil',
      columns: { hasClicks5m: 'yes', hasClickRate: true },
      rows: [
        null,
        { cartIndex: -1, title: '负号', clicks5m: 10 },
        { cartIndex: 1.5, title: '小数号', clicks5m: 10 },
        {
          cartIndex: 3,
          title: '  正常商品  ',
          clicks5m: 20,
          clickRatePct: Number.POSITIVE_INFINITY,
          clickConvertRatePct: -5,
          exposureConvertRatePct: 0.75,
          stock: -10,
          gmvYuan: Number.NaN,
          recommendTags: ['推荐引流', 123, '', '推荐引流']
        },
        {
          cartIndex: 3,
          title: '',
          clickRatePct: 12.3,
          explaining: true
        }
      ]
    })

    expect(state.lastSampleAt).toBe(9_000_000)
    expect(state.tab).toBe('unknown')
    expect(state.columns.hasClicks5m).toBe(false)
    expect(state.columns.hasClickRate).toBe(true)
    expect(state.totalRows).toBe(1)
    expect(state.ranking[0]).toMatchObject({
      cartIndex: 3,
      title: '正常商品',
      explaining: true,
      clicks5m: 20,
      clickRatePct: 12.3,
      conversionRatePct: 0.75,
      conversionRateKind: 'exposure',
      recommendTags: ['推荐引流']
    })
    expect(state.ranking[0]?.stock).toBeUndefined()
    expect(state.ranking[0]?.gmvYuan).toBeUndefined()
    expect(state.ranking[0]?.clickConvertRatePct).toBeUndefined()
  })

  it('isLiveScreenUrl 边界测试（真实域名与 mock 模式）', () => {
    expect(isLiveScreenUrl(liveScreenUrl, false)).toBe(true)
    expect(isLiveScreenUrl('https://compass.jinritemai.com/screen/live?room_id=123#tab', false)).toBe(true)
    expect(isLiveScreenUrl('https://compass.jinritemai.com/screen/live/talent?foo=bar', false)).toBe(true)

    expect(isLiveScreenUrl('http://compass.jinritemai.com/screen/live/talent', false)).toBe(false)
    expect(isLiveScreenUrl('https://buyin.jinritemai.com/screen/live/talent', false)).toBe(false)
    expect(isLiveScreenUrl('https://compass.jinritemai.com/dashboard/live', false)).toBe(false)
    expect(isLiveScreenUrl('https://compass.jinritemai.com:8443/screen/live/talent', false)).toBe(false)
    expect(isLiveScreenUrl('https://user@compass.jinritemai.com/screen/live/talent', false)).toBe(false)
    expect(isLiveScreenUrl('not-a-url', false)).toBe(false)

    const mockScreen = pathToFileURL(join(__dirname, '../../../mock/zhongkong/screen.html')).href
    const mockIndex = pathToFileURL(join(__dirname, '../../../mock/zhongkong/index.html')).href
    expect(isLiveScreenUrl(mockScreen, true)).toBe(true)
    expect(isLiveScreenUrl(`${mockScreen}?detail=1#top`, true)).toBe(true)
    expect(isLiveScreenUrl(mockIndex, true)).toBe(false)
    expect(isLiveScreenUrl(liveScreenUrl, true)).toBe(false)
  })

  it('RD-0073：createScreenSampleArbiter 防止后台非商品页空快照覆盖另一个有效商品页榜单，同时不阻断单标签清空', () => {
    let t = 1_000_000
    const arbiter = createScreenSampleArbiter({ now: () => t, activeWindowMs: 15_000 })
    const tracker = createProductMetricsTracker({ now: () => t })

    const goodSample = {
      at: t,
      tab: 'cart' as const,
      columns: { hasClicks5m: true, hasClickRate: true, hasClickConvertRate: true, hasExposureConvertRate: false },
      rows: [{ cartIndex: 5, title: '主推德训鞋', clicks5m: 25, clickRatePct: 12, clickConvertRatePct: 3.2 }]
    }
    const emptyUnknownSample = {
      at: t,
      tab: 'unknown' as const,
      columns: { hasClicks5m: false, hasClickRate: false, hasClickConvertRate: false, hasExposureConvertRate: false },
      rows: []
    }

    expect(arbiter.accept(1, null)).toBe(false)
    expect(arbiter.accept(1, goodSample)).toBe(true)
    tracker.ingestSample(goodSample)
    expect(tracker.getState().ranking).toHaveLength(1)

    // 2.5 秒后标签 2（停在「数据」页）上报空快照 → 必须被抑制，不覆盖标签 1 的有效榜单
    t += 2_500
    expect(arbiter.accept(2, { ...emptyUnknownSample, at: t })).toBe(false)
    expect(tracker.getState().ranking).toHaveLength(1)
    expect(tracker.getState().ranking[0]?.cartIndex).toBe(5)

    // 标签 2 报 blocked: true → 放行
    t += 500
    expect(arbiter.accept(2, { ...emptyUnknownSample, at: t, blocked: true })).toBe(true)

    // 标签 1 自身真正清空商品行（单源真实清空）→ 放行
    t += 1_000
    expect(arbiter.accept(1, { ...emptyUnknownSample, at: t, tab: 'cart', explicitlyEmpty: true })).toBe(true)
    tracker.ingestSample({ ...emptyUnknownSample, at: t, tab: 'cart', explicitlyEmpty: true })
    expect(tracker.getState().ranking).toHaveLength(0)

    // 标签 1 再次上报有效商品后被关闭（remove(1)）→ 标签 2 的空快照恢复放行
    t += 1_000
    expect(arbiter.accept(1, { ...goodSample, at: t })).toBe(true)
    arbiter.remove(1)
    t += 1_000
    expect(arbiter.accept(2, { ...emptyUnknownSample, at: t })).toBe(true)
  })

  it('RD-0074：detectLiveScreenVariant 与 tracker.setScreenVariant 同步商家/达人视角并在断开后清空', () => {
    expect(detectLiveScreenVariant(liveScreenShopUrl)).toBe('shop')
    expect(detectLiveScreenVariant(`${liveScreenShopUrl}?live_room_id=999`)).toBe('shop')
    expect(detectLiveScreenVariant(liveScreenTalentUrl)).toBe('talent')
    expect(detectLiveScreenVariant('https://compass.jinritemai.com/dashboard')).toBeUndefined()

    const states: Array<{ connected: boolean; screenVariant?: string }> = []
    const tracker = createProductMetricsTracker({
      onChange: (s) => states.push({ connected: s.connected, screenVariant: s.screenVariant })
    })
    tracker.setScreenVariant('shop')
    tracker.setConnected(true)
    expect(tracker.getState().screenVariant).toBe('shop')

    tracker.setScreenVariant('talent')
    expect(tracker.getState().screenVariant).toBe('talent')

    tracker.setConnected(false)
    expect(tracker.getState().screenVariant).toBeUndefined()
    expect(states.length).toBeGreaterThanOrEqual(3)
  })

  it('RD-0075：tracker 维护 blockedReason、isolatedShopSession 与脱敏 networkDiagnostic 并在断开时清理', () => {
    const tracker = createProductMetricsTracker({ now: () => 5_000_000 })
    tracker.setIsolatedShopSession(true)
    tracker.setScreenVariant('shop')
    tracker.setConnected(true)
    tracker.setNetworkDiagnostic({
      okCount: 4,
      failCount: 2,
      lastAt: 5_000_000,
      recentErrors: [
        {
          path: 'compass.jinritemai.com/compass_api/shop/live/product_list',
          statusCode: 403,
          resourceType: 'xhr',
          count: 2,
          lastAt: 5_000_000
        }
      ]
    })

    tracker.ingestSample({
      at: 5_000_100,
      tab: 'unknown',
      columns: { hasClicks5m: false, hasClickRate: false, hasClickConvertRate: false, hasExposureConvertRate: false },
      rows: [],
      blocked: true,
      blockedReason: 'roleMismatch'
    })

    expect(tracker.getState()).toMatchObject({
      connected: true,
      screenVariant: 'shop',
      isolatedShopSession: true,
      blocked: true,
      blockedReason: 'roleMismatch',
      networkDiagnostic: {
        okCount: 4,
        failCount: 2
      }
    })

    // 非法 blockedReason 被静默过滤，恢复正常快照时清空 blocked / blockedReason
    tracker.ingestSample({
      at: 5_000_200,
      tab: 'cart',
      columns: { hasClicks5m: true, hasClickRate: false, hasClickConvertRate: false, hasExposureConvertRate: false },
      rows: [{ cartIndex: 2, title: '主推单品', clicks5m: 12 }]
    })
    expect(tracker.getState().blocked).toBeUndefined()
    expect(tracker.getState().blockedReason).toBeUndefined()

    tracker.setConnected(false)
    expect(tracker.getState().isolatedShopSession).toBeUndefined()
    expect(tracker.getState().networkDiagnostic).toBeUndefined()
  })

  it('RD-0082：“需验证查看”带进状态，读到商品或断开就清掉；自动连大屏的进度断开时保留', () => {
    const changes: ProductMetricsState[] = []
    const tracker = createProductMetricsTracker({ now: () => 1_000_000, onChange: (s) => changes.push(s) })
    const locked = makeSample({ productsLocked: true })
    expect(sanitizeScreenSample(locked, 0)?.productsLocked).toBe(true)
    expect(sanitizeScreenSample({ ...locked, productsLocked: 'true' }, 0)).not.toHaveProperty('productsLocked')

    expect(tracker.ingestSample(locked).productsLocked).toBe(true)
    expect(tracker.ingestSample(makeSample({ rows: [{ cartIndex: 1, title: '商品1', clicks5m: 3 }] }))).not.toHaveProperty('productsLocked')
    tracker.ingestSample(locked)
    tracker.setAuto({ step: 'retrying', attempt: 2, max: 4, reason: 'crashed', nextAt: 1_030_000 })
    tracker.setConnected(false)
    expect(tracker.getState()).not.toHaveProperty('productsLocked')
    expect(tracker.getState().auto).toEqual({ step: 'retrying', attempt: 2, max: 4, reason: 'crashed', nextAt: 1_030_000 })

    // 每秒设一次，没变就不广播；拿出去的改了不影响里面
    const before = changes.length
    tracker.getState().auto!.attempt = 9
    tracker.setAuto({ step: 'retrying', attempt: 2, max: 4, reason: 'crashed', nextAt: 1_030_000 })
    expect(changes).toHaveLength(before)
    tracker.setAuto(undefined)
    expect(changes.at(-1)).not.toHaveProperty('auto')
  })

  it('RD-0078：空白快照 → 切罗盘重进恢复、断开重连清旧过期时间戳、切换视角清旧阻断态', () => {
    let clock = 8_000_000
    const tracker = createProductMetricsTracker({ now: () => clock })

    // 1. 首次打开达人版收到全空白快照（tab=unknown，0/0，口径 none）
    tracker.setScreenVariant('talent')
    tracker.setConnected(true)
    const blankState = tracker.ingestSample({
      at: clock,
      tab: 'unknown',
      columns: EMPTY_SCREEN_COLUMNS,
      rows: []
    })
    expect(blankState).toMatchObject({
      connected: true,
      screenVariant: 'talent',
      tab: 'unknown',
      totalRows: 0,
      ranking: [],
      conversionRateKind: 'none',
      lastSampleAt: clock
    })
    expect(blankState.lastNonEmptyAt).toBeUndefined()

    // 2. 切到商家罗盘：立即清空旧视角的 tab/lastSampleAt/blocked，确保新视角起步干净
    tracker.ingestSample({
      at: clock + 1_000,
      tab: 'cart',
      columns: EMPTY_SCREEN_COLUMNS,
      rows: [],
      blocked: true,
      blockedReason: 'roleMismatch'
    })
    expect(tracker.getState().blocked).toBe(true)
    tracker.setIsolatedShopSession(true)
    tracker.setScreenVariant('shop')
    expect(tracker.getState()).toMatchObject({
      connected: true,
      screenVariant: 'shop',
      isolatedShopSession: true,
      tab: 'unknown',
      totalRows: 0,
      ranking: []
    })
    expect(tracker.getState().blocked).toBeUndefined()
    expect(tracker.getState().blockedReason).toBeUndefined()
    expect(tracker.getState().lastSampleAt).toBeUndefined()

    // 3. 从罗盘进入大屏后恢复正常商品数据
    clock += 10_000
    const recovered = tracker.ingestSample(
      makeSample({
        at: clock,
        tab: 'cart',
        rows: [
          { cartIndex: 1, title: '主推鞋', clicks5m: 30, clickRatePct: 14, clickConvertRatePct: 3.8 }
        ]
      })
    )
    expect(recovered).toMatchObject({
      connected: true,
      tab: 'cart',
      totalRows: 1,
      conversionRateKind: 'click',
      lastSampleAt: clock,
      lastNonEmptyAt: clock
    })
    expect(recovered.ranking).toHaveLength(1)

    // 4. 断开后隔 5 分钟重新连接：断开时保留 lastSampleAt，重连瞬间清理旧 lastSampleAt 防止误报“已超 5 分钟未更新”
    tracker.setConnected(false)
    expect(tracker.getState().lastSampleAt).toBe(clock)
    clock += 5 * 60_000
    tracker.setConnected(true)
    expect(tracker.getState().connected).toBe(true)
    expect(tracker.getState().lastSampleAt).toBeUndefined()
  })

  it('RD-0082：动态切换 sortBy、collectFields（overview/gmv/stock/缺列提示）与 topN（3..10）无需新快照立即重算广播', () => {
    const broadcasts: ProductMetricsState[] = []
    const tracker = createProductMetricsTracker({
      now: () => 20_000_000,
      onChange: (s) => broadcasts.push(s)
    })

    tracker.setBackground(true)
    tracker.ingestSample(
      makeSample({
        at: 20_000_000,
        columns: {
          hasClicks5m: true,
          hasClickRate: false,
          hasClickConvertRate: false,
          hasExposureConvertRate: true
        },
        overview: {
          onlineCount: 1560,
          productClicks: 4200,
          orderCount: 215,
          gmvYuan: 68420.5
        },
        rows: [
          { cartIndex: 1, title: '点击高', clicks5m: 50, clickRatePct: 8.0, exposureConvertRatePct: 0.4, gmvYuan: 12000, stock: 300 },
          { cartIndex: 2, title: '点击率高', clicks5m: 20, clickRatePct: 18.5, exposureConvertRatePct: 0.9, gmvYuan: 9500, stock: 120 },
          { cartIndex: 3, title: '转化率高', clicks5m: 15, clickRatePct: 10.0, exposureConvertRatePct: 2.6, gmvYuan: 18000, stock: 80 },
          { cartIndex: 4, title: 'GMV高', clicks5m: 12, clickRatePct: 7.5, exposureConvertRatePct: 1.1, gmvYuan: 45000, stock: 45 },
          { cartIndex: 5, title: '仅库存', stock: 999 }
        ]
      })
    )

    // 默认配置：sortBy=clicks5m，overview=true，gmv=false，stock=false
    const initial = tracker.getState()
    expect(initial.background).toBe(true)
    expect(initial.sortBy).toBe('clicks5m')
    expect(initial.collectFields).toEqual(DEFAULT_PRODUCT_COLLECT_FIELDS)
    expect(initial.overview).toEqual({
      onlineCount: 1560,
      productClicks: 4200,
      orderCount: 215,
      gmvYuan: 68420.5
    })
    expect(initial.ranking.map((r) => r.cartIndex)).toEqual([1, 2, 3, 4])
    expect(initial.ranking[0]?.gmvYuan).toBeUndefined()
    expect(initial.ranking[0]?.stock).toBeUndefined()
    // 有点击率数值但缺少点击-成交转化率列 → 提示缺点击-成交转化率
    expect(initial.missingColumnHint).toContain('点击-成交转化率')

    const countBeforeSwitch = broadcasts.length

    // 1. 切换 sortBy='clickRate' → 立即重算并广播
    tracker.setConfig({ sortBy: 'clickRate' })
    expect(broadcasts.length).toBe(countBeforeSwitch + 1)
    expect(tracker.getState().sortBy).toBe('clickRate')
    expect(tracker.getState().ranking.map((r) => r.cartIndex)).toEqual([2, 3, 1, 4])

    // 2. 切换 sortBy='conversionRate'
    tracker.setConfig({ sortBy: 'conversionRate' })
    expect(tracker.getState().ranking.map((r) => r.cartIndex)).toEqual([3, 4, 2, 1])

    // 3. 切换 sortBy='gmv' 并开启 gmv + stock，同时关闭 overview
    tracker.setConfig({
      sortBy: 'gmv',
      collectFields: {
        ...DEFAULT_PRODUCT_COLLECT_FIELDS,
        gmv: true,
        stock: true,
        overview: false
      }
    })
    const gmvState = tracker.getState()
    expect(gmvState.overview).toBeUndefined()
    // 开启 stock 后，仅含 stock 的 5 号商品也能进入排行（排在有 GMV 的 4 个品之后）
    expect(gmvState.ranking.map((r) => r.cartIndex)).toEqual([4, 3, 1, 2, 5])
    expect(gmvState.ranking[0]).toMatchObject({ cartIndex: 4, gmvYuan: 45000, stock: 45 })
    expect(gmvState.ranking[4]).toMatchObject({ cartIndex: 5, stock: 999 })

    // 重新打开 overview：直接从内存 currentOverview 立即恢复，无需等新快照
    tracker.setConfig({ collectFields: { ...gmvState.collectFields!, overview: true } })
    expect(tracker.getState().overview).toEqual({
      onlineCount: 1560,
      productClicks: 4200,
      orderCount: 215,
      gmvYuan: 68420.5
    })

    // 4. 关闭 conversionRate 与 clickRate 收集后，不再输出对应缺列提示且隐藏两列数值
    tracker.ingestSample(
      makeSample({
        at: 20_005_000,
        columns: {
          hasClicks5m: true,
          hasClickRate: false,
          hasClickConvertRate: false,
          hasExposureConvertRate: false
        },
        rows: [{ cartIndex: 1, title: '无转化率列商品', clicks5m: 30 }]
      })
    )
    expect(tracker.getState().missingColumnHint).toContain('曝光-点击转化率')
    expect(tracker.getState().missingColumnHint).toContain('点击-成交转化率')

    tracker.setConfig({
      collectFields: {
        ...DEFAULT_PRODUCT_COLLECT_FIELDS,
        clickRate: false,
        conversionRate: true
      }
    })
    expect(tracker.getState().missingColumnHint).not.toContain('曝光-点击转化率')
    expect(tracker.getState().missingColumnHint).toContain('点击-成交转化率')

    tracker.setConfig({
      collectFields: {
        ...DEFAULT_PRODUCT_COLLECT_FIELDS,
        clickRate: false,
        conversionRate: false
      }
    })
    expect(tracker.getState().missingColumnHint).toBeUndefined()

    // 5. 断开连接后清理 background 与 overview
    tracker.setConnected(false)
    expect(tracker.getState().background).toBeUndefined()
    expect(tracker.getState().overview).toBeUndefined()
  })

  it('RD-0082：sanitizeScreenSample 清洗异常 overview，createScreenSampleArbiter 保护大盘概况页不被空帧覆盖', () => {
    const cleaned = sanitizeScreenSample(
      {
        at: 30_000_000,
        tab: 'unknown',
        columns: EMPTY_SCREEN_COLUMNS,
        rows: [],
        overview: {
          onlineCount: 1200.6,
          productClicks: -5,
          orderCount: Number.NaN,
          gmvYuan: 12345.678
        }
      },
      30_000_000
    )
    expect(cleaned?.overview).toEqual({
      onlineCount: 1201,
      gmvYuan: 12345.68
    })

    const allBadOverview = sanitizeScreenSample(
      {
        at: 30_000_000,
        tab: 'unknown',
        columns: EMPTY_SCREEN_COLUMNS,
        rows: [],
        overview: { onlineCount: -1, gmvYuan: Number.POSITIVE_INFINITY }
      },
      30_000_000
    )
    expect(allBadOverview?.overview).toBeUndefined()

    let t = 40_000_000
    const arbiter = createScreenSampleArbiter({ now: () => t, activeWindowMs: 15_000 })
    const overviewSample = {
      at: t,
      tab: 'unknown' as const,
      columns: EMPTY_SCREEN_COLUMNS,
      rows: [],
      overview: { onlineCount: 888, gmvYuan: 15000 }
    }
    const emptySample = {
      at: t,
      tab: 'unknown' as const,
      columns: EMPTY_SCREEN_COLUMNS,
      rows: []
    }

    // 标签 1 上报纯大盘概况帧 → 放行并保护，不被标签 2 的空帧覆盖
    expect(arbiter.accept(1, overviewSample)).toBe(true)
    t += 2_000
    expect(arbiter.accept(2, { ...emptySample, at: t })).toBe(false)

    // 标签 2 上报有效商品行 → 放行，并此后保护有效商品行不被仅有 overview 的标签 1 覆盖
    t += 1_000
    expect(
      arbiter.accept(2, {
        ...emptySample,
        at: t,
        tab: 'cart',
        rows: [{ cartIndex: 1, title: '主推', clicks5m: 22 }]
      })
    ).toBe(true)
    t += 1_000
    expect(arbiter.accept(1, { ...overviewSample, at: t })).toBe(false)
  })
})
