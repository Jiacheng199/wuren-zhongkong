// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_PRODUCT_COLLECT_FIELDS,
  DEFAULT_PROMPTER_PRODUCT_RANK,
  EMPTY_SCREEN_COLUMNS,
  PRODUCT_METRICS_STALE_MS,
  type ProductMetricsState,
  type ScreenAutoState
} from '@shared/productMetrics'
import { DEFAULT_PROMPTER_SCREEN } from '@shared/prompterScreen'
import type { SessionConfig } from '@shared/types'
import {
  LIVE_SCREEN_BLANK_GRACE_MS,
  LiveScreenBar,
  deriveLiveScreenBarView,
  formatScreenOverviewLine
} from './LiveScreenBar'

const NOW = 1_700_000_000_000

function makeMetrics(overrides: Partial<ProductMetricsState> = {}): ProductMetricsState {
  return {
    connected: true,
    screenVariant: 'talent',
    tab: 'unknown',
    columns: { ...EMPTY_SCREEN_COLUMNS },
    conversionRateKind: 'none',
    ranking: [],
    totalRows: 0,
    staleAfterMs: PRODUCT_METRICS_STALE_MS,
    ...overrides
  }
}

describe('LiveScreenBar 状态判定与空白/0商品告警（RD-0078）', () => {
  it('未连接与刚打开大屏缓冲期内均为中性态，绝不显示绿色 ls-bar-ok', () => {
    const disconnected = deriveLiveScreenBarView(makeMetrics({ connected: false }), NOW)
    expect(disconnected.tone).toBe('neutral')
    expect(disconnected.btnLabel).toBe('打开直播大屏')

    const opening = deriveLiveScreenBarView(
      makeMetrics({ connected: true, lastSampleAt: undefined, totalRows: 0, ranking: [] }),
      NOW,
      NOW - 1_500
    )
    expect(opening.tone).toBe('neutral')
    expect(opening.title).toContain('正在打开')

    // 超过缓冲期仍无任何样本（页面卡死空白）：转黄色 warn，引导打开大屏看或刷新
    const stuckBlank = deriveLiveScreenBarView(
      makeMetrics({ connected: true, lastSampleAt: undefined, totalRows: 0, ranking: [] }),
      NOW,
      NOW - LIVE_SCREEN_BLANK_GRACE_MS
    )
    expect(stuckBlank.tone).toBe('warn')
    expect(stuckBlank.title).toContain('暂无商品数据')
    expect(stuckBlank.sub).toContain('刷新')
    expect(stuckBlank.btnLabel).toBe('查看大屏')
  })

  it('已连接但 0/0 商品（无论 tab=unknown 还是 tab=cart、口径 none）必须显示黄色告警而非绿色就绪态', () => {
    for (const tab of ['unknown', 'cart'] as const) {
      const view = deriveLiveScreenBarView(
        makeMetrics({
          connected: true,
          screenVariant: 'talent',
          tab,
          totalRows: 0,
          ranking: [],
          conversionRateKind: 'none',
          lastSampleAt: NOW - 2_000,
          lastNonEmptyAt: undefined
        }),
        NOW
      )
      expect(view.tone).toBe('warn')
      expect(view.title).toContain('暂无商品数据')
      expect(view.title).toContain('空白')
      expect(view.sub).toContain('刷新')
      expect(view.btnLabel).toBe('查看大屏')
      expect(view.primaryVariant).toBeUndefined()
      // 达人版没商品时不把人引去商家罗盘
      expect(JSON.stringify(view)).not.toContain('商家罗盘')
    }

    // 独立商家会话停在罗盘列表页（0/0）：同样为黄色提示，引导从列表点「直播大屏」进入并切「商品」页
    const shopEmpty = deriveLiveScreenBarView(
      makeMetrics({
        connected: true,
        screenVariant: 'shop',
        isolatedShopSession: true,
        tab: 'unknown',
        totalRows: 0,
        ranking: [],
        lastSampleAt: NOW - 1_000
      }),
      NOW
    )
    expect(shopEmpty.tone).toBe('warn')
    expect(shopEmpty.sub).toContain('直播大屏')
    expect(shopEmpty.sub).toContain('刷新')
    expect(shopEmpty.btnLabel).toBe('查看大屏')
    expect(shopEmpty.secondaryBtn).toEqual({ label: '切达人版', variant: 'talent' })
  })

  it('仅当真正同步到商品排行（ranking.length > 0 且无告警/缺列）时才显示绿色 ls-bar-ok', () => {
    const ready = deriveLiveScreenBarView(
      makeMetrics({
        connected: true,
        tab: 'cart',
        conversionRateKind: 'click',
        totalRows: 50,
        lastSampleAt: NOW - 1_000,
        lastNonEmptyAt: NOW - 1_000,
        ranking: [
          {
            rank: 1,
            cartIndex: 5,
            title: '德训鞋',
            explaining: true,
            clicks5m: 26,
            clickRatePct: 12.5,
            conversionRatePct: 3.4,
            conversionRateKind: 'click'
          }
        ]
      }),
      NOW
    )
    expect(ready.tone).toBe('ok')
    expect(ready.title).toContain('实时同步 Top 1（点击转化）')
  })

  it('React 渲染：0/0 空白态渲染 ls-bar-warn（绝无 ls-bar-ok），「查看大屏」正常触发 IPC', async () => {
    const openLiveScreen = vi.fn(async () => ({ ok: true }))
    let pushMetrics: ((s: ProductMetricsState) => void) | undefined
    const host = document.createElement('div')
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('wzk', {
      getProductMetrics: async () =>
        makeMetrics({
          connected: true,
          screenVariant: 'talent',
          tab: 'unknown',
          totalRows: 0,
          ranking: [],
          conversionRateKind: 'none',
          lastSampleAt: NOW - 1_000
        }),
      onProductMetrics: (cb: (s: ProductMetricsState) => void) => {
        pushMetrics = cb
        return () => {}
      },
      openLiveScreen
    })

    try {
      await act(async () => root.render(createElement(LiveScreenBar, { enabled: true, now: NOW })))
      const bar = host.querySelector('[data-testid="console-live-screen-bar"]')!
      expect(bar.className).toContain('ls-bar-warn')
      expect(bar.className).not.toContain('ls-bar-ok')
      expect(bar.textContent).toContain('大屏暂无商品数据')
      expect(bar.textContent).not.toContain('商家罗盘')

      // 主按钮「查看大屏」聚焦当前大屏标签
      await act(async () => {
        ;(host.querySelector('[data-testid="console-open-live-screen"]') as HTMLButtonElement).click()
      })
      expect(openLiveScreen).toHaveBeenLastCalledWith(undefined)

      // 换到商家罗盘进大屏后恢复 5/50 商品：自动切换为绿色 ls-bar-ok
      await act(async () => {
        pushMetrics?.(
          makeMetrics({
            connected: true,
            screenVariant: 'shop',
            isolatedShopSession: true,
            tab: 'cart',
            totalRows: 50,
            conversionRateKind: 'click',
            lastSampleAt: NOW,
            lastNonEmptyAt: NOW,
            ranking: [
              {
                rank: 1,
                cartIndex: 1,
                title: '爆款鞋',
                explaining: false,
                clicks5m: 20,
                conversionRatePct: 3.1,
                conversionRateKind: 'click'
              }
            ]
          })
        )
      })
      expect(bar.className).toContain('ls-bar-ok')
      expect(bar.className).not.toContain('ls-bar-warn')
      expect(bar.textContent).toContain('实时同步 Top 1')
    } finally {
      act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  })
})

function makeConfig(rankOverrides: Partial<NonNullable<SessionConfig['prompterProductRank']>> = {}): SessionConfig {
  return {
    products: [],
    timeline: [],
    levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
    limits: { autoCountdownSec: 5 },
    voiceDirectExplain: { enabled: false },
    keepExplain: { enabled: false, intervalSec: 30 },
    commentReply: { enabled: false, level: 'confirm', minIntervalSec: 30, maxPerSession: 60 },
    prompterProductRank: {
      ...DEFAULT_PROMPTER_PRODUCT_RANK,
      collectFields: { ...DEFAULT_PRODUCT_COLLECT_FIELDS },
      ...rankOverrides
    }
  } as unknown as SessionConfig
}

describe('LiveScreenBar 后台采集中、前后台切换与前置采集设置（RD-0082）', () => {
  it('formatScreenOverviewLine 按需格式化大盘概况并在关闭或空值时隐藏', () => {
    expect(
      formatScreenOverviewLine({ onlineCount: 1284, orderCount: 206, gmvYuan: 18450, productClicks: 3716 }, true)
    ).toBe('大盘：在线 1,284 · 成交 206 单 · ¥1.8万 · 点击 3,716')
    expect(formatScreenOverviewLine({ gmvYuan: 3980 }, true)).toBe('大盘：¥3,980')
    expect(formatScreenOverviewLine({ onlineCount: 1284 }, false)).toBeNull()
    expect(formatScreenOverviewLine({}, true)).toBeNull()
  })

  it('enabled=false 时默认返回 null（兼容旧行为），传入 allowDisabledBar 时保留紧凑重启条', async () => {
    const setConfig = vi.fn<(next: SessionConfig) => Promise<void>>(async () => undefined)
    const host = document.createElement('div')
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('wzk', {
      getProductMetrics: async () => makeMetrics({ connected: false }),
      onProductMetrics: () => () => {},
      openLiveScreen: vi.fn(async () => ({ ok: true })),
      setConfig
    })

    try {
      await act(async () => root.render(createElement(LiveScreenBar, { enabled: false, now: NOW })))
      expect(host.querySelector('[data-testid="console-live-screen-bar"]')).toBeNull()

      const cfg = makeConfig({ enabled: false })
      await act(async () =>
        root.render(createElement(LiveScreenBar, { enabled: false, allowDisabledBar: true, config: cfg, now: NOW }))
      )
      const bar = host.querySelector('[data-testid="console-live-screen-bar"]')!
      expect(bar.textContent).toContain('已暂停采集')

      await act(async () => {
        ;(host.querySelector('[data-testid="console-screen-enable"]') as HTMLButtonElement).click()
      })
      expect(setConfig).toHaveBeenCalledTimes(1)
      expect(setConfig.mock.calls[0]![0].prompterProductRank?.enabled).toBe(true)
    } finally {
      act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  })

  it('后台运行态显示「后台采集中」并支持「查看大屏」切前台；前台查看态支持「收至后台」', async () => {
    const openLiveScreen = vi.fn(async () => ({ ok: true }))
    let pushMetrics: ((s: ProductMetricsState) => void) | undefined
    const host = document.createElement('div')
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('wzk', {
      getProductMetrics: async () =>
        makeMetrics({
          connected: true,
          background: true,
          tab: 'cart',
          totalRows: 20,
          conversionRateKind: 'click',
          lastSampleAt: NOW - 1_000,
          lastNonEmptyAt: NOW - 1_000,
          overview: { onlineCount: 1284, orderCount: 206, gmvYuan: 18450, productClicks: 3716 },
          ranking: [
            {
              rank: 1,
              cartIndex: 1,
              title: '德训鞋',
              explaining: true,
              clicks5m: 32,
              clickRatePct: 14.2,
              conversionRatePct: 4.1,
              conversionRateKind: 'click'
            }
          ]
        }),
      onProductMetrics: (cb: (s: ProductMetricsState) => void) => {
        pushMetrics = cb
        return () => {}
      },
      openLiveScreen,
      setConfig: vi.fn(async () => undefined)
    })

    try {
      await act(async () =>
        root.render(createElement(LiveScreenBar, { enabled: true, allowDisabledBar: true, config: makeConfig(), now: NOW }))
      )
      const bar = host.querySelector('[data-testid="console-live-screen-bar"]')!
      expect(bar.textContent).toContain('后台采集中')
      expect(bar.textContent).toContain('后台运行中')
      expect(host.querySelector('[data-testid="console-live-screen-overview"]')?.textContent).toContain('在线 1,284')
      expect(host.querySelector('[data-testid="console-live-screen-overview"]')?.textContent).toContain('成交 206 单')

      await act(async () => {
        ;(host.querySelector('[data-testid="console-open-live-screen"]') as HTMLButtonElement).click()
      })
      expect(openLiveScreen).toHaveBeenLastCalledWith(undefined, { background: false })

      // 切到前台查看大屏：主按钮变为「收至后台」
      await act(async () => {
        pushMetrics?.(
          makeMetrics({
            connected: true,
            background: false,
            tab: 'cart',
            totalRows: 20,
            conversionRateKind: 'click',
            lastSampleAt: NOW,
            lastNonEmptyAt: NOW,
            ranking: [
              {
                rank: 1,
                cartIndex: 1,
                title: '德训鞋',
                explaining: true,
                clicks5m: 32,
                conversionRateKind: 'click'
              }
            ]
          })
        )
      })
      const hideBtn = host.querySelector('[data-testid="console-screen-hide-bg"]') as HTMLButtonElement
      expect(hideBtn.textContent).toBe('收至后台')
      await act(async () => {
        hideBtn.click()
      })
      expect(openLiveScreen).toHaveBeenLastCalledWith(undefined, { hide: true })
    } finally {
      act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  })

  it('展开「采集设置」可实时修改自动后台、数据源视角、收集内容、排序口径、条数与信号高亮并防全关', async () => {
    const openLiveScreen = vi.fn(async () => ({ ok: true }))
    const setConfig = vi.fn<(next: SessionConfig) => Promise<void>>(async () => undefined)
    const host = document.createElement('div')
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('wzk', {
      getProductMetrics: async () => makeMetrics({ connected: true, background: true }),
      onProductMetrics: () => () => {},
      openLiveScreen,
      setConfig
    })

    try {
      await act(async () =>
        root.render(
          createElement(LiveScreenBar, {
            enabled: true,
            allowDisabledBar: true,
            config: makeConfig(),
            now: NOW
          })
        )
      )

      // 默认收起
      expect(host.querySelector('[data-testid="console-screen-settings-panel"]')).toBeNull()

      await act(async () => {
        ;(host.querySelector('[data-testid="console-screen-settings-toggle"]') as HTMLButtonElement).click()
      })
      expect(host.querySelector('[data-testid="console-screen-settings-panel"]')).not.toBeNull()

      // 勾选成交额
      await act(async () => {
        ;(host.querySelector('[data-testid="console-screen-field-gmv"]') as HTMLButtonElement).click()
      })
      expect(setConfig.mock.calls.at(-1)![0].prompterProductRank?.collectFields?.gmv).toBe(true)

      // 切换排序为成交额
      await act(async () => {
        ;(host.querySelector('[data-testid="console-screen-sort-gmv"]') as HTMLButtonElement).click()
      })
      expect(setConfig.mock.calls.at(-1)![0].prompterProductRank?.sortBy).toBe('gmv')

      // 切换条数为 8
      await act(async () => {
        ;(host.querySelector('[data-testid="console-screen-topn-8"]') as HTMLButtonElement).click()
      })
      expect(setConfig.mock.calls.at(-1)![0].prompterProductRank?.topN).toBe(8)

      // 关闭自动后台采集
      await act(async () => {
        const cb = host.querySelector('[data-testid="console-screen-auto-connect"]') as HTMLInputElement
        cb.click()
      })
      expect(setConfig.mock.calls.at(-1)![0].prompterProductRank?.autoConnect).toBe(false)

      // 关闭信号高亮
      await act(async () => {
        const cb = host.querySelector('[data-testid="console-screen-highlight-signals"]') as HTMLInputElement
        cb.click()
      })
      expect(setConfig.mock.calls.at(-1)![0].prompterProductRank?.highlightSignals).toBe(false)

      // 切换数据源到商家罗盘：同时调用 setConfig 与 openLiveScreen('shop', { background: true })
      await act(async () => {
        ;(host.querySelector('[data-testid="console-screen-variant-shop"]') as HTMLButtonElement).click()
      })
      expect(setConfig.mock.calls.at(-1)![0].prompterProductRank?.sourceVariant).toBe('shop')
      expect(openLiveScreen).toHaveBeenLastCalledWith('shop', { background: true })

      // 只剩一项收集内容时禁用取消，防止全关变空
      await act(async () => {
        root.render(
          createElement(LiveScreenBar, {
            enabled: true,
            allowDisabledBar: true,
            config: makeConfig({
              collectFields: {
                clicks5m: true,
                clickRate: false,
                conversionRate: false,
                gmv: false,
                stock: false,
                overview: false
              }
            }),
            now: NOW
          })
        )
      })
      const lastBtn = host.querySelector('[data-testid="console-screen-field-clicks5m"]') as HTMLButtonElement
      expect(lastBtn.disabled).toBe(true)
    } finally {
      act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  })
})

describe('采集设置连着点几下', () => {
  it('前一次保存的回传晚到，不能把后面点的冲掉', async () => {
    const saves: Array<{ next: SessionConfig; done: () => void }> = []
    const host = document.createElement('div')
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('wzk', {
      getProductMetrics: async () => makeMetrics({ background: true }),
      onProductMetrics: () => () => {},
      openLiveScreen: vi.fn(async () => ({ ok: true })),
      setConfig: (next: SessionConfig) => new Promise<void>((done) => saves.push({ next, done }))
    })
    const render = (config: SessionConfig) => act(async () => root.render(createElement(LiveScreenBar, { enabled: true, allowDisabledBar: true, config, now: NOW })))
    const click = (id: string) => act(async () => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click())
    try {
      await render(makeConfig())
      await click('console-screen-settings-toggle')
      await click('console-screen-field-gmv')
      await click('console-screen-sort-gmv')
      // 主进程这时才把第一次保存的配置推回来
      await render(saves[0]!.next)
      await act(async () => saves[0]!.done())
      await click('console-screen-topn-3')
      expect(saves[2]!.next.prompterProductRank).toMatchObject({ sortBy: 'gmv', topN: 3, collectFields: { gmv: true } })

      // 都存完以后跟着配置走，别处改的看得到
      await render(saves[2]!.next)
      await act(async () => saves.forEach((s) => s.done()))
      await render(makeConfig({ topN: 10 }))
      expect(host.querySelector('[data-testid="console-screen-topn-10"]')?.getAttribute('aria-pressed')).toBe('true')
    } finally {
      act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  })
})

describe('软件自己连大屏走到哪一步（RD-0082 返工）', () => {
  const auto = (patch: Partial<ScreenAutoState>): ScreenAutoState => ({ step: 'waitLive', attempt: 0, max: 4, ...patch })
  /** 大屏没开时 */
  const closed = (patch: Partial<ScreenAutoState>) => deriveLiveScreenBarView(makeMetrics({ connected: false, screenVariant: undefined, auto: auto(patch) }), NOW)
  const rank = [{ rank: 1, cartIndex: 5, title: '德训鞋', explaining: true, clicks5m: 26, conversionRateKind: 'click' as const }]

  it('等开播、等场次号、正在连，都不当成出错', () => {
    const waitLive = closed({ step: 'waitLive' })
    expect(waitLive).toMatchObject({ tone: 'neutral', sub: '开播后自动连大屏', btnLabel: '打开直播大屏' })
    expect(closed({ step: 'waitRoom' }).tone).toBe('neutral')
    for (const step of ['opening', 'transit'] as const) expect(closed({ step, attempt: 1 })).toMatchObject({ tone: 'neutral', title: '提词屏商品榜 · 正在自动连大屏…' })
    // 连上了、商品还没读到：在后台软件会自己切，不报“没有商品”；运营正看着时软件不切页，也要说清楚
    for (const step of ['landed', 'ok'] as const) {
      const at = (background: boolean) =>
        deriveLiveScreenBarView(
          makeMetrics({ background, lastSampleAt: NOW - 500, overview: { orderCount: 206 }, auto: auto({ step, attempt: 1 }) }),
          NOW
        )
      expect(at(true)).toMatchObject({ tone: 'neutral', title: '提词屏商品榜 · 大屏已连上，正在切到商品', btnLabel: '查看大屏', primaryOptions: { background: false } })
      expect(at(false)).toMatchObject({ tone: 'neutral', title: '提词屏商品榜 · 大屏已连上，还没读到商品', btnLabel: '收至后台', primaryOptions: { hide: true } })
    }
  })

  it('运营正看着的大屏是空的、跳走了：说明收到后台才会重连', () => {
    const blank = deriveLiveScreenBarView(
      makeMetrics({ background: false, lastSampleAt: NOW - 500, auto: auto({ step: 'landed', attempt: 1, reason: 'blank' }) }),
      NOW
    )
    expect(blank).toMatchObject({ tone: 'warn', btnLabel: '收至后台' })
    expect(blank.sub).toContain('收到后台后会自己重新连')
    expect(closed({ step: 'landed', attempt: 1, reason: 'left' }).sub).toContain('跳到别的页面')
  })

  it('没读到场次号：告诉运营点一次“直播大屏”', () => {
    const view = closed({ step: 'waitRoom', reason: 'noRoom' })
    expect(view.tone).toBe('warn')
    expect(view.sub).toBe('没读到这场的编号，请在百应页面点一次「直播大屏」，后面会自己切到商品')
  })

  it('重试中写第几次、几秒后再试；停下时写原因，按钮是“重新连大屏”', () => {
    expect(closed({ step: 'retrying', attempt: 2, reason: 'crashed', nextAt: NOW + 30_400 })).toMatchObject({
      tone: 'warn',
      sub: '大屏页面崩溃了。第 2/4 次，30 秒后再试'
    })
    expect(closed({ step: 'retrying', attempt: 2, reason: 'crashed', nextAt: NOW - 1 }).sub).toContain('马上再试')
    // 刚关掉又重新开启：不是没连上，只是两次打开之间要隔一会儿
    expect(closed({ step: 'retrying', attempt: 1, nextAt: NOW + 12_000 })).toMatchObject({ tone: 'neutral', sub: '刚打开过一次，12 秒后再试' })

    const gaveUp = closed({ step: 'gaveUp', attempt: 4, reason: 'transitStuck' })
    expect(gaveUp).toMatchObject({ tone: 'warn', btnLabel: '重新连大屏', primaryVariant: 'talent', primaryOptions: { background: true } })
    expect(gaveUp.sub).toContain('不再自己试')
    expect(gaveUp.sub).toContain('登录跳转')

    // 标签还开着、一直空白：也能重新连，另外留一个“查看大屏”
    const blank = deriveLiveScreenBarView(
      makeMetrics({ background: true, lastSampleAt: NOW - 500, auto: auto({ step: 'gaveUp', attempt: 4, reason: 'blank' }) }),
      NOW
    )
    expect(blank).toMatchObject({ btnLabel: '重新连大屏', secondaryBtn: { label: '查看大屏', options: { background: false } } })
    expect(blank.sub).toContain('一直没有数据')

    // 一小时内断了好几次：软件过一会儿还会再试，不能说“不再自己试”
    const later = closed({ step: 'gaveUp', attempt: 1, reason: 'crashed', nextAt: NOW + 20 * 60_000 }).sub
    expect(later).toContain('20 分钟后再自动连')
    expect(later).not.toContain('不再自己试')
  })

  it('运营自己关掉的：说明这一场不再自己打开；关掉以后不再说“数据超过几分钟没更新”', () => {
    const view = deriveLiveScreenBarView(
      makeMetrics({ connected: false, lastSampleAt: NOW - 600_000, auto: auto({ step: 'userClosed' }) }),
      NOW
    )
    expect(view).toMatchObject({ tone: 'neutral', title: '提词屏商品榜 · 大屏已被关掉', btnLabel: '打开直播大屏' })
  })

  it('读到商品以后以数据为准，不管自动连停在哪一步', () => {
    for (const step of ['landed', 'ok', 'gaveUp'] as const) {
      const view = deriveLiveScreenBarView(
        makeMetrics({ background: true, tab: 'cart', conversionRateKind: 'click', totalRows: 50, lastSampleAt: NOW, ranking: rank, auto: auto({ step, attempt: 1 }) }),
        NOW
      )
      expect(view).toMatchObject({ tone: 'ok', btnLabel: '查看大屏' })
      expect(view.title).toContain('后台采集中 Top 1')
    }
  })

  it('有大盘没商品：如实写列表是空的，不亮绿灯，也不引去商家罗盘', () => {
    const view = deriveLiveScreenBarView(
      makeMetrics({ background: true, tab: 'cart', lastSampleAt: NOW, overview: { orderCount: 206 }, auto: auto({ step: 'landed', attempt: 1, reason: 'noProducts' }) }),
      NOW
    )
    expect(view).toMatchObject({ tone: 'warn', title: '提词屏商品榜 · 大屏已连上，商品列表是空的', btnLabel: '查看大屏' })
    expect(JSON.stringify(view)).not.toContain('商家罗盘')
  })

  it('商品区要人工验证：让运营去大屏点，大盘照样显示', () => {
    const view = deriveLiveScreenBarView(
      makeMetrics({ background: true, lastSampleAt: NOW, productsLocked: true, overview: { orderCount: 206 }, auto: auto({ step: 'landed', reason: 'locked' }) }),
      NOW
    )
    // 遮罩只盖在“商品”那一屏，打开时多半停在“数据”，不说清楚就找不到按钮
    expect(view).toMatchObject({ tone: 'warn', sub: '请打开大屏，切到左边的「商品」，点「立即验证」', btnLabel: '查看大屏', overviewLine: '大盘：成交 206 单' })
    // 已经在看大屏了：不再叫人“打开大屏”，“查看大屏”这时点了也没反应
    const front = deriveLiveScreenBarView(makeMetrics({ background: false, lastSampleAt: NOW, productsLocked: true, auto: auto({ step: 'landed', reason: 'locked' }) }), NOW)
    expect(front).toMatchObject({ tone: 'warn', sub: '请切到大屏左边的「商品」，点「立即验证」', btnLabel: '收至后台', primaryOptions: { hide: true }, primaryTestId: 'console-screen-hide-bg' })
    expect(front.secondaryBtn).toBeUndefined()
  })

  it('掉登录、被弹窗挡住时先说这个，按钮不换成“重新连大屏”', () => {
    const view = deriveLiveScreenBarView(
      makeMetrics({ lastSampleAt: NOW, blocked: true, blockedReason: 'loginRequired', auto: auto({ step: 'gaveUp', reason: 'login' }) }),
      NOW
    )
    expect(view).toMatchObject({ title: '提词屏商品榜 · 大屏登录已失效', btnLabel: '去登录大屏' })
  })

  it('达人版身份不符、加载失败，软件在重试或已停下：写第几次和“重新连大屏”，不引去商家罗盘', () => {
    for (const [blockedReason, reason, why] of [
      ['loadFailed', 'loadFailed', '没打开'],
      ['roleMismatch', 'role', '身份不符']
    ] as const) {
      const at = (patch: Partial<ScreenAutoState>, more: Partial<ProductMetricsState> = {}) =>
        deriveLiveScreenBarView(makeMetrics({ background: true, lastSampleAt: NOW - 500, blocked: true, blockedReason, auto: auto(patch), ...more }), NOW)
      const retrying = at({ step: 'retrying', attempt: 2, reason, nextAt: NOW + 30_000 })
      expect(retrying).toMatchObject({ tone: 'warn', btnLabel: '查看大屏', primaryOptions: { background: false } })
      expect(retrying.sub).toContain(why)
      expect(retrying.sub).toContain('第 2/4 次，30 秒后再试')
      const gaveUp = at({ step: 'gaveUp', attempt: 4, reason })
      expect(gaveUp).toMatchObject({ tone: 'warn', btnLabel: '重新连大屏', primaryVariant: 'talent', primaryOptions: { background: true }, secondaryBtn: { label: '查看大屏' } })
      expect(gaveUp.sub).toContain(why)
      expect(gaveUp.sub).toContain('不再自己试')
      // 正在重开：页面上还是上一次的提示和榜单，不能照着说
      const rows = { totalRows: 50, ranking: rank, productsLocked: true }
      expect(at({ step: 'opening', attempt: 2 }, rows)).toMatchObject({ tone: 'neutral', title: '提词屏商品榜 · 正在自动连大屏…' })
      expect(JSON.stringify([retrying, gaveUp])).not.toContain('商家罗盘')
    }
    // 没在自动重试时，加载失败也不引去商家罗盘
    expect(JSON.stringify(deriveLiveScreenBarView(makeMetrics({ lastSampleAt: NOW, blocked: true, blockedReason: 'loadFailed' }), NOW))).not.toContain('商家罗盘')
  })

  it('大屏没有新数、软件在重试或已停下：不只说“几分钟没更新”，给“重新连大屏”', () => {
    for (const options of [undefined, { enabled: false, orderAlert: true }]) {
      const at = (patch: Partial<ScreenAutoState>) =>
        deriveLiveScreenBarView(makeMetrics({ background: true, totalRows: 50, ranking: rank, lastSampleAt: NOW - 480_000, auto: auto(patch) }), NOW, undefined, options)
      expect(at({ step: 'retrying', attempt: 2, reason: 'blank', nextAt: NOW + 30_000 }).sub).toContain('第 2/4 次，30 秒后再试')
      expect(at({ step: 'gaveUp', attempt: 4, reason: 'blank' })).toMatchObject({ tone: 'warn', btnLabel: '重新连大屏', secondaryBtn: { label: '查看大屏' } })
      // 还没轮到重试：照旧说多久没更新
      expect(at({ step: 'ok', attempt: 1 }).title).toContain('数据已超过 8 分钟未更新')
    }
  })

  it('数据源是商家罗盘、大屏没开着：按钮都打开商家罗盘，不说会自己切到商品', () => {
    const shop = (patch?: Partial<ScreenAutoState>) =>
      deriveLiveScreenBarView(makeMetrics({ connected: false, screenVariant: undefined, ...(patch ? { auto: auto(patch) } : {}) }), NOW, undefined, { sourceVariant: 'shop' })
    for (const view of [
      shop(),
      shop({ step: 'waitLive' }),
      shop({ step: 'opening', attempt: 1 }),
      shop({ step: 'retrying', attempt: 2, reason: 'crashed', nextAt: NOW + 30_000 }),
      shop({ step: 'userClosed' })
    ]) {
      expect(view).toMatchObject({ btnLabel: '打开商家罗盘', primaryVariant: 'shop' })
      expect(view.sub).not.toMatch(/打开直播大屏|切到商品|不用点/)
    }
    expect(shop().secondaryBtn).toEqual({ label: '达人版', variant: 'talent' })
    expect(shop({ step: 'userClosed' }).sub).toContain('「打开商家罗盘」')
    expect(shop({ step: 'gaveUp', attempt: 4, reason: 'crashed' })).toMatchObject({ btnLabel: '重新连大屏', primaryVariant: 'shop', primaryOptions: { background: true } })
    // 开着的是哪一版就重新连哪一版，不看配置
    const open = deriveLiveScreenBarView(makeMetrics({ background: true, lastSampleAt: NOW, auto: auto({ step: 'gaveUp', attempt: 4, reason: 'blank' }) }), NOW, undefined, { sourceVariant: 'shop' })
    expect(open.primaryVariant).toBe('talent')
  })

  it('React 渲染：配置里选了商家罗盘，点主按钮打开的就是商家罗盘', async () => {
    const openLiveScreen = vi.fn(async () => ({ ok: true }))
    const host = document.createElement('div')
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('wzk', {
      getProductMetrics: async () => makeMetrics({ connected: false, screenVariant: undefined, auto: auto({ step: 'userClosed' }) }),
      onProductMetrics: () => () => {},
      openLiveScreen
    })
    try {
      await act(async () => root.render(createElement(LiveScreenBar, { enabled: true, config: makeConfig({ sourceVariant: 'shop' }), now: NOW })))
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="console-open-live-screen"]')!.click())
      expect(openLiveScreen).toHaveBeenLastCalledWith('shop')
    } finally {
      act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  })
})

describe('商品榜关着、下单提示开着：大屏照样在用（RD-0089）', () => {
  const only = { enabled: false, orderAlert: true }

  it('已连接时说清楚还在读，留着大盘；0 个商品、缺商品列不变黄', () => {
    const view = deriveLiveScreenBarView(
      makeMetrics({ background: true, tab: 'cart', lastSampleAt: NOW, overview: { orderCount: 206 }, missingColumnHint: '大屏未勾选“曝光-点击转化率”' }),
      NOW,
      undefined,
      only
    )
    expect(view).toMatchObject({
      tone: 'neutral',
      title: '商品榜已关 · 下单提示还在读直播大屏',
      btnLabel: '查看大屏',
      primaryOptions: { background: false },
      overviewLine: '大盘：成交 206 单'
    })
    expect(view.sub).toContain('「提词屏」')
    expect(deriveLiveScreenBarView(makeMetrics({ background: false, lastSampleAt: NOW }), NOW, undefined, only)).toMatchObject({
      btnLabel: '收至后台',
      primaryOptions: { hide: true }
    })
  })

  it('商品榜、下单提示都关，只有在线人数规则在用：不说“已暂停采集”，说清谁在用、去哪停；连不上能重连', () => {
    const options = { enabled: false, orderAlert: false, onlineRule: true }
    const on = deriveLiveScreenBarView(makeMetrics({ background: true, tab: 'cart', lastSampleAt: NOW, overview: { onlineCount: 88 } }), NOW, undefined, options)
    expect(on.title).toBe('商品榜已关 · 在线人数规则还在读直播大屏')
    expect(on.sub).toContain('「直播脚本」')
    const stopped = deriveLiveScreenBarView(makeMetrics({ connected: false, auto: { step: 'gaveUp', attempt: 4, max: 4, reason: 'blank' } }), NOW, undefined, options)
    expect(stopped.btnLabel).toBe('重新连大屏')
    expect(deriveLiveScreenBarView(null, NOW, undefined, { enabled: false }).title).toContain('已暂停采集')
  })

  it('要重新登录：按钮是“去登录大屏”，切到前台', () => {
    const view = deriveLiveScreenBarView(makeMetrics({ connected: false, auto: { step: 'gaveUp', attempt: 1, max: 4, reason: 'login' } }), NOW, undefined, {})
    expect(view).toMatchObject({ title: expect.stringContaining('大屏要重新登录'), btnLabel: '去登录大屏', primaryOptions: { background: false } })
  })

  it('大屏开着、还没读到场次号：不说“还在读”，提醒一直在', () => {
    const at = (reason?: 'noRoom') =>
      deriveLiveScreenBarView(
        makeMetrics({ background: false, lastSampleAt: NOW - 500, auto: { step: 'waitRoom', attempt: 0, max: 4, ...(reason ? { reason } : {}) } }),
        NOW,
        undefined,
        only
      )
    expect(at('noRoom')).toMatchObject({
      tone: 'warn',
      title: '商品榜已关 · 下单提示要连直播大屏',
      sub: '没读到这场的编号，请在百应页面点一次「直播大屏」',
      btnLabel: '收至后台'
    })
    expect(at()).toMatchObject({ tone: 'neutral', title: '商品榜已关 · 下单提示要连直播大屏' })
  })

  it('掉登录、卡住照样提醒，标题不提商品榜', () => {
    expect(
      deriveLiveScreenBarView(makeMetrics({ lastSampleAt: NOW, blocked: true, blockedReason: 'loginRequired' }), NOW, undefined, only)
    ).toMatchObject({ tone: 'warn', title: '直播大屏 · 大屏登录已失效', btnLabel: '去登录大屏' })
    expect(deriveLiveScreenBarView(makeMetrics({ lastSampleAt: NOW - 120_000 }), NOW, undefined, only)).toMatchObject({
      tone: 'warn',
      title: '直播大屏 · 数据已超过 2 分钟未更新'
    })
  })

  it('没连接：会自己连、不会自己连、连不上，三种说法', () => {
    const off = (o: object, m: Partial<ProductMetricsState> = {}) => deriveLiveScreenBarView(makeMetrics({ connected: false, ...m }), NOW, undefined, { ...only, ...o })
    expect(off({ autoConnect: true })).toMatchObject({ tone: 'neutral', title: '商品榜已关 · 下单提示要连直播大屏', btnLabel: '打开直播大屏' })
    expect(off({ autoConnect: true }).sub).toContain('在后台打开大屏')
    expect(off({ autoConnect: false }).sub).toContain('软件不会自己连')
    const gaveUp = off({}, { auto: { step: 'gaveUp', attempt: 4, max: 4, reason: 'crashed' } })
    expect(gaveUp).toMatchObject({ tone: 'warn', btnLabel: '重新连大屏' })
    expect(gaveUp.sub).toContain('崩溃')
    expect(off({}, { auto: { step: 'waitRoom', attempt: 0, max: 4, reason: 'noRoom' } }).sub).not.toContain('商品')
  })

  it('两样都关仍是“已暂停采集”', () => {
    expect(deriveLiveScreenBarView(makeMetrics({}), NOW, undefined, { enabled: false, orderAlert: false }).title).toContain('已暂停采集')
  })

  it('React 渲染：订阅大屏状态，留“重新开启商品榜”，设置里写“关掉商品榜”', async () => {
    const getProductMetrics = vi.fn(async () => makeMetrics({ background: true, lastSampleAt: NOW, overview: { orderCount: 206 } }))
    const setConfig = vi.fn<(next: SessionConfig) => Promise<void>>(async () => undefined)
    const host = document.createElement('div')
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('wzk', { getProductMetrics, onProductMetrics: () => () => {}, openLiveScreen: vi.fn(async () => ({ ok: true })), setConfig })
    const button = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
    const render = (enabled: boolean, orderAlert: boolean) =>
      act(async () =>
        root.render(
          createElement(LiveScreenBar, {
            enabled,
            allowDisabledBar: true,
            config: { ...makeConfig({ enabled }), prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, orderAlert: { enabled: orderAlert } } },
            now: NOW
          })
        )
      )
    try {
      await render(false, false)
      expect(getProductMetrics).not.toHaveBeenCalled()
      expect(button('console-screen-enable')?.textContent).toBe('重新开启')

      await render(false, true)
      const bar = host.querySelector('[data-testid="console-live-screen-bar"]')!
      expect(bar.className).not.toContain('ls-bar-disabled')
      expect(bar.textContent).toContain('后台')
      expect(bar.textContent).toContain('下单提示还在读直播大屏')
      expect(bar.textContent).toContain('成交 206 单')
      expect(button('console-open-live-screen')?.textContent).toBe('查看大屏')
      expect(button('console-screen-enable')?.textContent).toBe('重新开启商品榜')
      await act(async () => button('console-screen-enable')!.click())
      expect(setConfig.mock.calls[0]![0].prompterProductRank?.enabled).toBe(true)

      await render(true, true)
      expect(button('console-screen-enable')).toBeNull()
      await act(async () => button('console-screen-settings-toggle')!.click())
      expect(button('console-screen-pause')?.textContent).toBe('关掉商品榜')
      await render(true, false)
      expect(button('console-screen-pause')?.textContent).toBe('暂停采集')
    } finally {
      act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  })
})
