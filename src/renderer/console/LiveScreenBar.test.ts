// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { EMPTY_SCREEN_COLUMNS, PRODUCT_METRICS_STALE_MS, type ProductMetricsState } from '@shared/productMetrics'
import {
  LIVE_SCREEN_BLANK_GRACE_MS,
  LiveScreenBar,
  deriveLiveScreenBarView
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

    // 超过缓冲期仍无任何样本（页面卡死空白）：转黄色 warn，引导点「商家罗盘」或刷新
    const stuckBlank = deriveLiveScreenBarView(
      makeMetrics({ connected: true, lastSampleAt: undefined, totalRows: 0, ranking: [] }),
      NOW,
      NOW - LIVE_SCREEN_BLANK_GRACE_MS
    )
    expect(stuckBlank.tone).toBe('warn')
    expect(stuckBlank.title).toContain('暂无商品数据')
    expect(stuckBlank.sub).toContain('商家罗盘')
    expect(stuckBlank.sub).toContain('刷新')
    expect(stuckBlank.primaryVariant).toBe('shop')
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
      expect(view.sub).toContain('商家罗盘')
      expect(view.sub).toContain('直播大屏')
      expect(view.sub).toContain('刷新')
      expect(view.btnLabel).toBe('商家罗盘')
      expect(view.primaryVariant).toBe('shop')
      expect(view.secondaryBtn?.label).toBe('查看大屏')
      expect(view.secondaryBtn?.variant).toBeUndefined()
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

  it('React 渲染：0/0 空白态渲染 ls-bar-warn（绝无 ls-bar-ok），一键切「商家罗盘」与「查看大屏」正常触发 IPC', async () => {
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
      expect(bar.textContent).toContain('商家罗盘')

      // 主按钮一键切「商家罗盘」
      await act(async () => {
        ;(host.querySelector('[data-testid="console-open-live-screen"]') as HTMLButtonElement).click()
      })
      expect(openLiveScreen).toHaveBeenLastCalledWith('shop')

      // 次按钮一键「查看大屏」聚焦当前大屏标签
      await act(async () => {
        ;(host.querySelector('[data-testid="console-open-live-screen-view"]') as HTMLButtonElement).click()
      })
      expect(openLiveScreen).toHaveBeenLastCalledWith(undefined)

      // 从罗盘进入大屏后恢复 5/50 商品：自动切换为绿色 ls-bar-ok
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
