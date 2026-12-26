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
import { readLiveScreenSample } from './screen/reader'

const POLL_INTERVAL_MS = 2_500
const MUTATION_DEBOUNCE_MS = 400
const MIN_EMIT_INTERVAL_MS = 500

if (window.top === window) {
  let disposed = false
  let started = false
  let lastSentAt = 0
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let observer: MutationObserver | undefined

  const emitSample = (): void => {
    if (disposed) return
    try {
      if (!observer && document.body) attachObserver()
      const now = Date.now()
      const sample = readLiveScreenSample(document, now)
      lastSentAt = now
      ipcRenderer.send(PRODUCT_METRICS_IPC.screenSample, sample)
    } catch {
      // 只读采样绝不向大屏宿主页面抛错
    }
  }

  const scheduleDebouncedEmit = (): void => {
    if (disposed) return
    if (debounceTimer !== undefined) clearTimeout(debounceTimer)
    const elapsed = Date.now() - lastSentAt
    const delay = Math.max(MUTATION_DEBOUNCE_MS, MIN_EMIT_INTERVAL_MS - elapsed)
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      emitSample()
    }, delay)
  }

  const attachObserver = (): void => {
    if (disposed || observer || !document.body || typeof MutationObserver === 'undefined') return
    observer = new MutationObserver(() => {
      scheduleDebouncedEmit()
    })
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    })
  }

  const start = (): void => {
    if (disposed || started) return
    started = true
    emitSample()
    attachObserver()
    pollTimer = setInterval(emitSample, POLL_INTERVAL_MS)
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
    }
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

  window.addEventListener('beforeunload', cleanup, { once: true })
  window.addEventListener('pagehide', cleanup, { once: true })
}
