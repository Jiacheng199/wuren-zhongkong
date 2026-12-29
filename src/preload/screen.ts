/**
 * 直播大屏独立沙箱预加载脚本（RD-0068）。
 *
 * 严格遵循 CLAUDE.md 安全红线：
 * - 100% 纯只读采集：绝不调用 element.click()，绝不修改 DOM；
 * - 绝不向 window 暴露任何全局属性（不调用 contextBridge），保持页面隔离；
 * - 仅依赖 electron.ipcRenderer 与纯 DOM 只读解析器，不引入任何 node:* 模块。
 */
import { ipcRenderer } from 'electron'
import { PRODUCT_METRICS_IPC } from '@shared/productMetrics'
import { detectProductsLocked } from './screen/productsLocked'
import { findShopLiveScreenHref, readLiveScreenSample } from './screen/reader'

const POLL_INTERVAL_MS = 2_500
const MUTATION_DEBOUNCE_MS = 400
const MIN_EMIT_INTERVAL_MS = 500

if (window.top === window) {
  let disposed = false
  let started = false
  let lastSentAt = 0
  let lastOrders: number | undefined
  let lastYuan: number | undefined
  let lastAutoFollowHref = ''
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let observer: MutationObserver | undefined
  let observedTarget: Node | undefined

  const resolveObserveTarget = (): Node | undefined => document.body ?? document.documentElement ?? undefined

  const attachObserver = (): void => {
    if (disposed || typeof MutationObserver === 'undefined') return
    const target = resolveObserveTarget()
    if (!target) return
    if (observer && observedTarget === target) return
    if (observer) {
      observer.disconnect()
      observer = undefined
      observedTarget = undefined
    }
    observer = new MutationObserver(() => {
      scheduleDebouncedEmit()
    })
    observer.observe(target, {
      childList: true,
      subtree: true,
      characterData: true
    })
    observedTarget = target
  }

  const emitSample = (): void => {
    if (disposed) return
    try {
      attachObserver()
      const now = Date.now()
      const sample = readLiveScreenSample(document, now)
      if (detectProductsLocked(document, sample.rows.length)) sample.productsLocked = true
      lastSentAt = now
      ipcRenderer.send(PRODUCT_METRICS_IPC.screenSample, sample)
      // 成交数涨了就再读一次确认，不等下一次轮询。刚加载、弹窗挡住时不追读。
      const { orderCount, gmvYuan } = sample.blocked ? {} : sample.overview ?? {}
      if ((orderCount ?? 0) > (lastOrders ?? Infinity) || (gmvYuan ?? 0) > (lastYuan ?? Infinity)) scheduleDebouncedEmit()
      lastOrders = orderCount ?? lastOrders
      lastYuan = gmvYuan ?? lastYuan
      // 商家罗盘 /shop/live-list 纯只读扫描：若页面已出现带参数的直播大屏链接，通知 webTabs 平滑跟随进入（绝不点击任何按钮）
      const followHref = findShopLiveScreenHref(document, window.location.href)
      if (followHref && followHref !== lastAutoFollowHref) {
        lastAutoFollowHref = followHref
        ipcRenderer.send('wzk-screen:auto-follow', followHref)
      }
    } catch {
      // 只读采样绝不向大屏宿主页面抛错
    }
  }

  const scheduleDebouncedEmit = (): void => {
    if (disposed || debounceTimer !== undefined) return
    const elapsed = Date.now() - lastSentAt
    const delay = Math.max(MUTATION_DEBOUNCE_MS, MIN_EMIT_INTERVAL_MS - elapsed)
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      emitSample()
    }, delay)
  }

  const onRouteOrVisibility = (): void => {
    if (disposed) return
    attachObserver()
    scheduleDebouncedEmit()
  }

  const onVisibilityChange = (): void => {
    if (!document.hidden) onRouteOrVisibility()
  }

  const start = (): void => {
    if (disposed || started) return
    started = true
    attachObserver()
    emitSample()
    pollTimer = setInterval(emitSample, POLL_INTERVAL_MS)
    window.addEventListener('popstate', onRouteOrVisibility)
    window.addEventListener('hashchange', onRouteOrVisibility)
    document.addEventListener('visibilitychange', onVisibilityChange)
  }

  const cleanup = (): void => {
    if (disposed) return
    disposed = true
    if (pollTimer !== undefined) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
    if (observer) {
      observer.disconnect()
      observer = undefined
      observedTarget = undefined
    }
    window.removeEventListener('popstate', onRouteOrVisibility)
    window.removeEventListener('hashchange', onRouteOrVisibility)
    document.removeEventListener('visibilitychange', onVisibilityChange)
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', start, { once: true })
  } else {
    start()
  }

  window.addEventListener('load', () => {
    if (!started) start()
    else {
      attachObserver()
      emitSample()
    }
  }, { once: true })

  window.addEventListener('pageshow', (event) => {
    if (event.persisted && !disposed) {
      attachObserver()
      emitSample()
    }
  })

  window.addEventListener('beforeunload', cleanup, { once: true })
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) cleanup()
  })
}
