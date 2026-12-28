/**
 * 罗盘直播大屏被动只读网络诊断模块（RD-0075）。
 *
 * 严格遵循 CLAUDE.md 安全红线：
 * - 100% 被动只读监听（仅 webRequest.onCompleted / onErrorOccurred，绝不拦截、修改、取消或重放请求）；
 * - 绝不读取或记录 Cookie、Header、URL 查询参数、请求体、响应体或账号信息；
 * - 仅汇总受信任罗盘/抖店域名下的脱敏路径（长数字 ID 自动脱敏为 :id）及 HTTP 状态码 / Chromium 网络错误码。
 */
import type { ScreenNetworkDiagnostic, ScreenNetworkErrorEntry } from '@shared/productMetrics'

const TRACKED_DOMAINS = [
  'jinritemai.com',
  'douyin.com',
  'douyinec.com',
  'bytedance.com',
  'snssdk.com',
  'zijieapi.com'
] as const

const STATIC_EXT_RE = /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav)$/i
const API_RESOURCE_TYPES = new Set(['xhr', 'fetch', 'websocket', 'webSocket', 'mainFrame', 'subFrame'])
const OK_COUNT_RESOURCE_TYPES = new Set(['xhr', 'fetch', 'websocket', 'webSocket'])
const IGNORED_NET_ERRORS = new Set(['net::ERR_ABORTED', 'net::ERR_CACHE_MISS'])
const MAX_RECENT_ERRORS = 5
const MAX_PATH_LEN = 120
/** 大屏卡在哪一步，看这三个接口最近成功过没有就知道：概况（页面活着）、成交数据（“数据”屏）、商品列表（“商品”屏） */
const KEY_API_RE = /\/(live_base_info|core_data|product_list)(?:_v\d+)?$/
const KEY_API = { live_base_info: 'base', core_data: 'core', product_list: 'products' } as const

function matchesTrackedDomain(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return TRACKED_DOMAINS.some((domain) => lower === domain || lower.endsWith('.' + domain))
}

/**
 * 脱敏化网络请求 URL：
 * - 仅允许受信任域名上的 https / wss 请求；
 * - 忽略静态资源（js/css/图片/字体等）；
 * - 彻底丢弃 query / hash / 凭据，并将 6 位及以上数字串脱敏为 :id。
 */
export function sanitizeDiagnosticUrl(raw: string): string | null {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:' && url.protocol !== 'wss:' && url.protocol !== 'ws:') {
      return null
    }
    if (!matchesTrackedDomain(url.hostname)) return null
    if (STATIC_EXT_RE.test(url.pathname)) return null
    const cleanPath = url.pathname
      .replace(/\d{6,}/g, ':id')
      .replace(/\/{2,}/g, '/')
    const combined = `${url.hostname.toLowerCase()}${cleanPath || '/'}`
    return combined.length > MAX_PATH_LEN ? combined.slice(0, MAX_PATH_LEN) : combined
  } catch {
    return null
  }
}

function normalizeResourceType(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const lower = raw.toLowerCase()
  if (lower === 'xhr') return 'xhr'
  if (lower === 'fetch') return 'fetch'
  if (lower === 'websocket') return 'websocket'
  if (lower === 'mainframe') return 'mainFrame'
  if (lower === 'subframe') return 'subFrame'
  return undefined
}

export interface ScreenNetworkDiagTrackerOptions {
  now?: () => number
  onChange?: (diag: ScreenNetworkDiagnostic | undefined) => void
}

export interface ScreenNetworkDiagTracker {
  recordCompleted(details: { url: string; statusCode: number; resourceType?: string; at?: number }): void
  recordError(details: { url: string; error: string; resourceType?: string; at?: number }): void
  getSnapshot(): ScreenNetworkDiagnostic | undefined
  reset(): void
}

function cloneDiagnostic(diag: ScreenNetworkDiagnostic): ScreenNetworkDiagnostic {
  return {
    okCount: diag.okCount,
    failCount: diag.failCount,
    ...(diag.lastAt !== undefined ? { lastAt: diag.lastAt } : {}),
    recentErrors: diag.recentErrors.map((e) => ({ ...e })),
    ...(diag.lastOk ? { lastOk: { ...diag.lastOk } } : {})
  }
}

export function createScreenNetworkDiagTracker(
  options: ScreenNetworkDiagTrackerOptions = {}
): ScreenNetworkDiagTracker {
  const now = options.now ?? Date.now
  const onChange = options.onChange

  let okCount = 0
  let failCount = 0
  let lastAt: number | undefined
  let lastOk: ScreenNetworkDiagnostic['lastOk']
  const errors = new Map<string, ScreenNetworkErrorEntry>()
  let lastEmittedFailCount = -1
  let lastEmittedOkBucket = -1

  const buildSnapshot = (): ScreenNetworkDiagnostic | undefined => {
    if (okCount === 0 && failCount === 0 && errors.size === 0) return undefined
    const recentErrors = [...errors.values()]
      .sort((a, b) => b.lastAt - a.lastAt)
      .slice(0, MAX_RECENT_ERRORS)
    return {
      okCount,
      failCount,
      ...(lastAt !== undefined ? { lastAt } : {}),
      recentErrors,
      ...(lastOk ? { lastOk } : {})
    }
  }

  const emitIfNeeded = (force: boolean): void => {
    const snap = buildSnapshot()
    if (!snap) {
      if (force) onChange?.(undefined)
      return
    }
    // 正常响应频繁到达时按节流桶通知（首次、第 5 次、此后每 10 次），异常每次必通知
    const okBucket = okCount === 0 ? 0 : okCount < 5 ? 1 : Math.floor(okCount / 10) + 2
    if (force || failCount !== lastEmittedFailCount || okBucket !== lastEmittedOkBucket) {
      lastEmittedFailCount = failCount
      lastEmittedOkBucket = okBucket
      onChange?.(cloneDiagnostic(snap))
    }
  }

  const upsertError = (entry: Omit<ScreenNetworkErrorEntry, 'count'>): void => {
    const key = `${entry.path}|${entry.statusCode ?? entry.netError ?? 'unknown'}`
    const prev = errors.get(key)
    if (prev) {
      prev.count += 1
      prev.lastAt = entry.lastAt
      if (entry.resourceType) prev.resourceType = entry.resourceType
    } else {
      errors.set(key, { ...entry, count: 1 })
      if (errors.size > MAX_RECENT_ERRORS * 4) {
        const sorted = [...errors.entries()].sort((a, b) => b[1].lastAt - a[1].lastAt)
        errors.clear()
        for (const [k, v] of sorted.slice(0, MAX_RECENT_ERRORS * 2)) {
          errors.set(k, v)
        }
      }
    }
  }

  return {
    recordCompleted({ url, statusCode, resourceType, at }): void {
      const normalizedType = normalizeResourceType(resourceType)
      if (resourceType && !API_RESOURCE_TYPES.has(resourceType) && !normalizedType) return
      const path = sanitizeDiagnosticUrl(url)
      if (!path) return
      const ts = at ?? now()

      if (statusCode >= 200 && statusCode < 400) {
        if (!resourceType || OK_COUNT_RESOURCE_TYPES.has(resourceType) || normalizedType === 'xhr' || normalizedType === 'fetch' || normalizedType === 'websocket') {
          okCount += 1
          lastAt = ts
          const key = KEY_API_RE.exec(path)?.[1] as keyof typeof KEY_API | undefined
          if (key) lastOk = { ...lastOk, [KEY_API[key]]: ts }
          emitIfNeeded(false)
        }
        return
      }

      if (statusCode >= 400) {
        failCount += 1
        lastAt = ts
        upsertError({
          path,
          statusCode,
          ...(normalizedType ? { resourceType: normalizedType } : {}),
          lastAt: ts
        })
        emitIfNeeded(true)
      }
    },

    recordError({ url, error, resourceType, at }): void {
      if (!error || IGNORED_NET_ERRORS.has(error)) return
      const normalizedType = normalizeResourceType(resourceType)
      if (resourceType && !API_RESOURCE_TYPES.has(resourceType) && !normalizedType) return
      const path = sanitizeDiagnosticUrl(url)
      if (!path) return
      const ts = at ?? now()
      failCount += 1
      lastAt = ts
      upsertError({
        path,
        netError: error.slice(0, 80),
        ...(normalizedType ? { resourceType: normalizedType } : {}),
        lastAt: ts
      })
      emitIfNeeded(true)
    },

    getSnapshot(): ScreenNetworkDiagnostic | undefined {
      const snap = buildSnapshot()
      return snap ? cloneDiagnostic(snap) : undefined
    },

    reset(): void {
      okCount = 0
      failCount = 0
      lastAt = undefined
      lastOk = undefined
      errors.clear()
      lastEmittedFailCount = -1
      lastEmittedOkBucket = -1
      onChange?.(undefined)
    }
  }
}

export interface PassiveWebRequestLike {
  onCompleted?: (
    filter: { urls: string[] },
    listener: ((details: { url: string; statusCode: number; resourceType?: string; webContentsId?: number }) => void) | null
  ) => void
  onErrorOccurred?: (
    filter: { urls: string[] },
    listener: ((details: { url: string; error: string; resourceType?: string; webContentsId?: number }) => void) | null
  ) => void
}

const COMPASS_DIAG_FILTER = {
  urls: [
    'https://*.jinritemai.com/*',
    'https://*.douyin.com/*',
    'https://*.douyinec.com/*',
    'https://*.bytedance.com/*',
    'https://*.snssdk.com/*',
    'https://*.zijieapi.com/*',
    'wss://*.jinritemai.com/*',
    'wss://*.douyin.com/*',
    'wss://*.douyinec.com/*',
    'wss://*.bytedance.com/*',
    'wss://*.snssdk.com/*',
    'wss://*.zijieapi.com/*'
  ]
}

/**
 * 在指定 Electron Session 上挂接被动只读的罗盘接口状态观测器，返回清理函数。
 * 仅对 `shouldTrack(webContentsId)` 返回 true 的大屏标签生效，绝不影响百应原页。
 */
export function attachSessionScreenNetworkDiag(
  webRequest: PassiveWebRequestLike | undefined,
  shouldTrack: (webContentsId: number | undefined) => boolean,
  tracker: ScreenNetworkDiagTracker
): () => void {
  if (!webRequest || typeof webRequest.onCompleted !== 'function' || typeof webRequest.onErrorOccurred !== 'function') {
    return () => undefined
  }
  let detached = false
  webRequest.onCompleted(COMPASS_DIAG_FILTER, (details) => {
    if (detached || !shouldTrack(details.webContentsId)) return
    tracker.recordCompleted({
      url: details.url,
      statusCode: details.statusCode,
      resourceType: details.resourceType
    })
  })
  webRequest.onErrorOccurred(COMPASS_DIAG_FILTER, (details) => {
    if (detached || !shouldTrack(details.webContentsId)) return
    tracker.recordError({
      url: details.url,
      error: details.error,
      resourceType: details.resourceType
    })
  })
  return () => {
    if (detached) return
    detached = true
    try {
      webRequest.onCompleted?.(COMPASS_DIAG_FILTER, null)
      webRequest.onErrorOccurred?.(COMPASS_DIAG_FILTER, null)
    } catch {
      // 会话已销毁时忽略清理异常
    }
  }
}
