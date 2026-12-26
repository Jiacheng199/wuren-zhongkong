import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PRODUCT_COLLECT_FIELDS,
  DEFAULT_PROMPTER_PRODUCT_RANK,
  PRODUCT_METRICS_STALE_MS,
  type ProductMetricsState,
  type RankedProductMetric
} from '@shared/productMetrics'
import type { SessionConfig } from '@shared/types'
import { DEMO_CONFIG, demoProductMetrics, demoState } from './demo'
import { Prompter } from './Prompter'
import {
  buildOverviewItems,
  buildProductRankView,
  conversionKindBadge,
  formatClicksDelta,
  formatFreshness,
  formatRatePct,
  formatStock,
  formatYuan,
  sortByBadgeLabel
} from './productRankLogic'

const NOW = 1_700_000_120_000

function makeRow(partial: Partial<RankedProductMetric> & Pick<RankedProductMetric, 'rank' | 'cartIndex'>): RankedProductMetric {
  return {
    title: `大屏标题-${partial.cartIndex}`,
    explaining: false,
    clicks5m: 20,
    conversionRateKind: 'click',
    ...partial
  }
}

function makeMetrics(partial: Partial<ProductMetricsState> = {}): ProductMetricsState {
  return {
    connected: true,
    tab: 'cart',
    lastSampleAt: NOW - 5_000,
    lastNonEmptyAt: NOW - 5_000,
    columns: {
      hasClicks5m: true,
      hasClickRate: true,
      hasClickConvertRate: true,
      hasExposureConvertRate: true
    },
    conversionRateKind: 'click',
    ranking: [
      makeRow({
        rank: 1,
        cartIndex: 3,
        title: '经典款百搭小白鞋 透气板鞋',
        clicks5m: 48,
        clicksDelta: 11,
        clicksTrend: 'up',
        clickRatePct: 12.4,
        conversionRatePct: 3.45,
        signal: { kind: 'surging', label: '正在起量', detail: '点击 ↑11' }
      }),
      makeRow({
        rank: 2,
        cartIndex: 5,
        title: '真皮通勤托特包 大容量',
        clicks5m: 39,
        clicksDelta: -3,
        clicksTrend: 'down',
        clickRatePct: 10.0,
        conversionRatePct: 0.62,
        signal: { kind: 'highClickLowConvert', label: '点高转化低', detail: '转化 0.62%' }
      }),
      makeRow({
        rank: 3,
        cartIndex: 1,
        clicks5m: 24,
        clicksDelta: 0,
        clicksTrend: 'flat',
        clickRatePct: 9.5,
        conversionRatePct: 2.1
      }),
      makeRow({
        rank: 4,
        cartIndex: 2,
        clicks5m: 15,
        clickRatePct: 8.12,
        conversionRatePct: 1.8
      }),
      makeRow({
        rank: 5,
        cartIndex: 4,
        clicks5m: 9
      })
    ],
    totalRows: 5,
    staleAfterMs: PRODUCT_METRICS_STALE_MS,
    ...partial
  }
}

function makeConfig(partial: Partial<Pick<SessionConfig, 'products' | 'prompterProductRank'>> = {}) {
  return {
    products: DEMO_CONFIG.products,
    prompterProductRank: { ...DEFAULT_PROMPTER_PRODUCT_RANK },
    ...partial
  }
}

describe('formatRatePct', () => {
  it('undefined 和非有限数返回 —', () => {
    expect(formatRatePct(undefined)).toBe('—')
    expect(formatRatePct(Number.NaN)).toBe('—')
    expect(formatRatePct(Number.POSITIVE_INFINITY)).toBe('—')
    expect(formatRatePct(Number.NEGATIVE_INFINITY)).toBe('—')
  })

  it('>= 10 保留 1 位小数，< 10 保留 2 位小数，统一带 %', () => {
    expect(formatRatePct(12.4)).toBe('12.4%')
    expect(formatRatePct(10)).toBe('10.0%')
    expect(formatRatePct(15.67)).toBe('15.7%')
    expect(formatRatePct(3.45)).toBe('3.45%')
    expect(formatRatePct(0.62)).toBe('0.62%')
    expect(formatRatePct(0)).toBe('0.00%')
    expect(formatRatePct(-0)).toBe('0.00%')
    expect(formatRatePct(-0.0001)).toBe('0.00%')
  })
})

describe('formatClicksDelta', () => {
  it('正确格式化上升、下降、持平与缺省值', () => {
    expect(formatClicksDelta(11, 'up')).toEqual({ text: '↑11', direction: 'up' })
    expect(formatClicksDelta(-3, 'down')).toEqual({ text: '↓3', direction: 'down' })
    expect(formatClicksDelta(3, 'down')).toEqual({ text: '↓3', direction: 'down' })
    expect(formatClicksDelta(0, 'flat')).toEqual({ text: '持平', direction: 'flat' })
    expect(formatClicksDelta(undefined, 'flat')).toEqual({ text: '持平', direction: 'flat' })
    expect(formatClicksDelta(0, 'up')).toEqual({ text: '持平', direction: 'flat' })
    expect(formatClicksDelta(undefined, undefined)).toBeNull()
    expect(formatClicksDelta(undefined, 'up')).toBeNull()
    expect(formatClicksDelta(5, undefined)).toEqual({ text: '↑5', direction: 'up' })
    expect(formatClicksDelta(-4, undefined)).toEqual({ text: '↓4', direction: 'down' })
  })
})

describe('conversionKindBadge', () => {
  it('区分点击转化、曝光转化回退与未勾选', () => {
    expect(conversionKindBadge('click')).toEqual({ label: '点击转化', isFallback: false })
    expect(conversionKindBadge('exposure')).toEqual({
      label: '曝光转化（大屏未勾点击转化）',
      isFallback: true
    })
    expect(conversionKindBadge('none')).toEqual({ label: '转化率未勾选', isFallback: false })
  })
})

describe('formatFreshness', () => {
  it('没收到样本时显示等待数据', () => {
    expect(formatFreshness(undefined, PRODUCT_METRICS_STALE_MS, NOW)).toEqual({
      stale: false,
      label: '等待数据'
    })
  })

  it('未过期：10 秒内显示刚刚，之后显示 N 秒前', () => {
    expect(formatFreshness(NOW - 3_000, PRODUCT_METRICS_STALE_MS, NOW)).toEqual({
      stale: false,
      label: '刚刚'
    })
    expect(formatFreshness(NOW - 9_999, PRODUCT_METRICS_STALE_MS, NOW)).toEqual({
      stale: false,
      label: '刚刚'
    })
    expect(formatFreshness(NOW - 10_000, PRODUCT_METRICS_STALE_MS, NOW)).toEqual({
      stale: false,
      label: '10 秒前'
    })
    expect(formatFreshness(NOW - 59_999, PRODUCT_METRICS_STALE_MS, NOW)).toEqual({
      stale: false,
      label: '59 秒前'
    })
  })

  it('超过 60 秒判定为过期', () => {
    expect(formatFreshness(NOW - 60_000, PRODUCT_METRICS_STALE_MS, NOW)).toEqual({
      stale: true,
      label: '数据已超过 1 分钟未更新'
    })
    expect(formatFreshness(NOW - 185_000, PRODUCT_METRICS_STALE_MS, NOW)).toEqual({
      stale: true,
      label: '数据已超过 3 分钟未更新'
    })
  })
})

describe('buildProductRankView', () => {
  it('配置关闭时隐藏商品榜', () => {
    const view = buildProductRankView(
      makeMetrics(),
      makeConfig({ prompterProductRank: { enabled: false, topN: 5, highlightSignals: true } }),
      3,
      NOW
    )
    expect(view).toEqual({ visible: false })
  })

  it('未连大屏时返回 disconnected', () => {
    expect(buildProductRankView(null, makeConfig(), undefined, NOW)).toMatchObject({
      visible: true,
      status: 'disconnected',
      freshness: { stale: false, label: '等待数据' }
    })
    expect(
      buildProductRankView(
        makeMetrics({ connected: false, lastSampleAt: undefined, ranking: [] }),
        makeConfig(),
        undefined,
        NOW
      )
    ).toMatchObject({
      visible: true,
      status: 'disconnected'
    })
  })

  it('遮挡时返回 blocked', () => {
    const view = buildProductRankView(makeMetrics({ blocked: true }), makeConfig(), 3, NOW)
    expect(view).toMatchObject({ visible: true, status: 'blocked' })
  })

  it('空数据时返回 empty', () => {
    const view = buildProductRankView(makeMetrics({ ranking: [], totalRows: 0 }), makeConfig(), 3, NOW)
    expect(view).toMatchObject({ visible: true, status: 'empty', items: [] })
  })

  it('过期时返回 stale，但保留上一帧 items 供参考且不显示缺列提示', () => {
    const view = buildProductRankView(
      makeMetrics({
        lastSampleAt: NOW - 125_000,
        missingColumnHint: '建议勾选点击-成交转化率'
      }),
      makeConfig(),
      3,
      NOW
    )
    expect(view.visible).toBe(true)
    if (!view.visible) return
    expect(view.status).toBe('stale')
    expect(view.freshness).toEqual({ stale: true, label: '数据已超过 2 分钟未更新' })
    expect(view.items).toHaveLength(5)
    expect(view.missingColumnHint).toBeUndefined()
  })

  it('优先展示本场商品短名，无短名回退配置标题，配置没有则回退大屏标题', () => {
    const view = buildProductRankView(
      makeMetrics({
        ranking: [
          makeRow({ rank: 1, cartIndex: 3, title: '大屏小白鞋全称' }),
          makeRow({ rank: 2, cartIndex: 4, title: '大屏冰袖全称' }),
          makeRow({ rank: 3, cartIndex: 99, title: '未导入商品标题' })
        ]
      }),
      makeConfig(),
      3,
      NOW
    )
    expect(view.visible).toBe(true)
    if (!view.visible) return
    expect(view.items.map((x) => x.name)).toEqual(['小白鞋', '防晒冰袖 两双装', '未导入商品标题'])
    expect(view.items[0]!.explaining).toBe(true)
    expect(view.items[1]!.explaining).toBe(false)
  })

  it('曝光转化回退口径正确标记', () => {
    const view = buildProductRankView(
      makeMetrics({
        conversionRateKind: 'exposure',
        ranking: [
          makeRow({
            rank: 1,
            cartIndex: 3,
            conversionRateKind: 'exposure',
            conversionRatePct: 0.62,
            exposureConvertRatePct: 0.62
          })
        ]
      }),
      makeConfig(),
      undefined,
      NOW
    )
    expect(view.visible).toBe(true)
    if (!view.visible) return
    expect(view.conversionBadge).toEqual({
      label: '曝光转化（大屏未勾点击转化）',
      isFallback: true
    })
    expect(view.items[0]!.conversionRateText).toBe('0.62%')
    expect(view.items[0]!.isConversionFallback).toBe(true)
  })

  it('Top N 切片并钳制在 3..10（RD-0082）', () => {
    const twelveRows = Array.from({ length: 12 }, (_, idx) =>
      makeRow({ rank: idx + 1, cartIndex: idx + 1, clicks5m: 50 - idx })
    )
    const bigMetrics = makeMetrics({ ranking: twelveRows, totalRows: 12 })

    const top3 = buildProductRankView(
      bigMetrics,
      makeConfig({ prompterProductRank: { enabled: true, topN: 3, highlightSignals: true } }),
      undefined,
      NOW
    )
    const tooSmall = buildProductRankView(
      bigMetrics,
      makeConfig({ prompterProductRank: { enabled: true, topN: 1, highlightSignals: true } }),
      undefined,
      NOW
    )
    const top8 = buildProductRankView(
      bigMetrics,
      makeConfig({ prompterProductRank: { enabled: true, topN: 8, highlightSignals: true } }),
      undefined,
      NOW
    )
    const tooLarge = buildProductRankView(
      bigMetrics,
      makeConfig({ prompterProductRank: { enabled: true, topN: 15, highlightSignals: true } }),
      undefined,
      NOW
    )
    expect(top3.visible && top3.items).toHaveLength(3)
    expect(tooSmall.visible && tooSmall.items).toHaveLength(3)
    expect(top8.visible && top8.items).toHaveLength(8)
    expect(tooLarge.visible && tooLarge.items).toHaveLength(10)
  })

  it('关闭 highlightSignals 时清空行高亮信号', () => {
    const view = buildProductRankView(
      makeMetrics(),
      makeConfig({ prompterProductRank: { enabled: true, topN: 5, highlightSignals: false } }),
      3,
      NOW
    )
    expect(view.visible).toBe(true)
    if (!view.visible) return
    expect(view.items.every((item) => item.signal === undefined)).toBe(true)
  })
})

describe('Prompter 渲染商品榜', () => {
  it('默认渲染演示商品榜、高亮胶囊、缺列提示与过期置灰 class', () => {
    const startedAt = NOW - 5_000
    const state = demoState(startedAt, NOW)
    const metrics = demoProductMetrics(startedAt, NOW)
    const html = renderToStaticMarkup(
      h(Prompter, {
        state,
        config: DEMO_CONFIG,
        comments: null,
        productMetrics: { ...metrics, missingColumnHint: '建议去配置列表勾选点击转化' },
        now: NOW
      })
    )
    expect(html).toContain('data-testid="prompter-product-rank"')
    expect(html).toContain('data-testid="prompter-rank-row"')
    expect(html).toContain('正在起量')
    expect(html).toContain('点高转化低')
    expect(html).toContain('data-testid="prompter-rank-hint"')

    const staleHtml = renderToStaticMarkup(
      h(Prompter, {
        state,
        config: DEMO_CONFIG,
        comments: null,
        productMetrics: { ...metrics, lastSampleAt: NOW - 90_000 },
        now: NOW
      })
    )
    expect(staleHtml).toContain('pp-rank-stale')
    expect(staleHtml).toContain('数据已超过 1 分钟未更新')

    const hiddenHtml = renderToStaticMarkup(
      h(Prompter, {
        state,
        config: {
          ...DEMO_CONFIG,
          prompterProductRank: { enabled: false, topN: 5, highlightSignals: true }
        },
        comments: null,
        productMetrics: metrics,
        now: NOW
      })
    )
    expect(hiddenHtml).not.toContain('data-testid="prompter-product-rank"')
    expect(hiddenHtml).toContain('pp-no-rank')
  })

  it('RD-0082：支持金额/库存/大盘概况格式化与动态列、排序口径联动展示', () => {
    expect(formatYuan(undefined)).toBe('—')
    expect(formatYuan(3980)).toBe('¥3,980')
    expect(formatYuan(18450)).toBe('¥1.8万')
    expect(formatYuan(10000)).toBe('¥1万')
    expect(formatStock(85)).toBe('85')
    expect(formatStock(undefined)).toBe('—')
    expect(sortByBadgeLabel('clicks5m')).toBeNull()
    expect(sortByBadgeLabel('clickRate')).toBe('按点击率')
    expect(sortByBadgeLabel('conversionRate')).toBe('按转化率')
    expect(sortByBadgeLabel('gmv')).toBe('按成交额')
    expect(buildOverviewItems({ onlineCount: 1284, orderCount: 206, productClicks: 3716, gmvYuan: 18450 }, false)).toEqual([])

    const startedAt = NOW - 5_000
    const state = demoState(startedAt, NOW)
    const baseMetrics = makeMetrics({
      overview: { onlineCount: 1284, productClicks: 3716, orderCount: 206, gmvYuan: 18450 },
      ranking: [
        makeRow({
          rank: 1,
          cartIndex: 3,
          title: '小白鞋',
          clicks5m: 48,
          clickRatePct: 12.4,
          conversionRatePct: 3.45,
          gmvYuan: 18450,
          stock: 85
        }),
        makeRow({
          rank: 2,
          cartIndex: 5,
          title: '托特包',
          clicks5m: 39,
          clickRatePct: 10.0,
          conversionRatePct: 2.1,
          gmvYuan: 3980,
          stock: 12
        })
      ]
    })

    // 默认配置：显示 3 列（clicks5m / clickRate / conversionRate）+ 大盘概况，不显示成交额/库存列与排序胶囊
    const defaultHtml = renderToStaticMarkup(
      h(Prompter, { state, config: DEMO_CONFIG, comments: null, productMetrics: baseMetrics, now: NOW })
    )
    expect(defaultHtml).toContain('data-testid="prompter-rank-overview"')
    expect(defaultHtml).toContain('1,284')
    expect(defaultHtml).toContain('3,716')
    expect(defaultHtml).toContain('206')
    expect(defaultHtml).toContain('¥1.8万')
    expect(defaultHtml).toContain('近 5 分钟商品榜')
    expect(defaultHtml).not.toContain('data-testid="prompter-rank-sort-badge"')
    expect(defaultHtml).not.toContain('data-testid="prompter-rank-col-gmv"')
    expect(defaultHtml).not.toContain('data-testid="prompter-rank-col-stock"')

    // 勾选成交额 + 库存，关闭点击率与大盘概况，排序切换为成交额
    const customHtml = renderToStaticMarkup(
      h(Prompter, {
        state,
        config: {
          ...DEMO_CONFIG,
          prompterProductRank: {
            enabled: true,
            topN: 5,
            highlightSignals: true,
            sortBy: 'gmv',
            collectFields: {
              ...DEFAULT_PRODUCT_COLLECT_FIELDS,
              clickRate: false,
              conversionRate: false,
              gmv: true,
              stock: true,
              overview: false
            }
          }
        },
        comments: null,
        productMetrics: baseMetrics,
        now: NOW
      })
    )
    expect(customHtml).not.toContain('data-testid="prompter-rank-overview"')
    expect(customHtml).not.toContain('data-testid="prompter-rank-col-clickRate"')
    expect(customHtml).not.toContain('data-testid="prompter-rank-col-conversionRate"')
    expect(customHtml).toContain('data-testid="prompter-rank-col-gmv"')
    expect(customHtml).toContain('data-testid="prompter-rank-col-stock"')
    expect(customHtml).toContain('data-testid="prompter-rank-sort-badge"')
    expect(customHtml).toContain('按成交额')
    expect(customHtml).toContain('¥1.8万')
    expect(customHtml).toContain('¥3,980')
    expect(customHtml).toContain('>85<')
    expect(customHtml).toContain('data-col-count="3"')
    expect(customHtml).toContain('实时商品榜')

    // 当大屏还在“数据”页（ranking 为空但已采到大盘概况）时仍展示大盘概况条
    const overviewOnlyHtml = renderToStaticMarkup(
      h(Prompter, {
        state,
        config: DEMO_CONFIG,
        comments: null,
        productMetrics: makeMetrics({
          ranking: [],
          totalRows: 0,
          overview: { onlineCount: 888, orderCount: 12 }
        }),
        now: NOW
      })
    )
    expect(overviewOnlyHtml).toContain('data-status="empty"')
    expect(overviewOnlyHtml).toContain('data-testid="prompter-rank-overview"')
    expect(overviewOnlyHtml).toContain('888')
    expect(overviewOnlyHtml).toContain('12')
  })
})
