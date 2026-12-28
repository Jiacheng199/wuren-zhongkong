/**
 * 直播大屏上的在线人数，给引擎当备用来源（RD-0027）：真实的百应中控台页面上没有实时在线人数。
 *
 * - 只在直播中用；开播、下播、换场、大屏断开都重新来。
 * - 数字在这一场里变过一次才用：换场后大屏要过一会儿才重新载入，在那之前还停在上一场，那个数是不动的。
 * - 大屏收在后台时在“数据”和“商品”两屏之间轮换，在线人数只有停在“数据”时才更新，别的屏上读到的不算。
 * - 刚打开、刚切回“数据”的 SETTLE_MS 里，页面先显示“-”，再可能从 0 滚到真实的数：这时的变化不算“变过”，
 *   比原来低一大截的也先不用。不然每切回来一次，时间轴都当成人数跌下去又涨回来，同一条规则会反复触发。
 * - 一份没读到先不清，超过 STALE_MS 没有新读数才清。STALE_MS 要比轮换时停在“商品”的 6 秒长得多，
 *   又要比时间轴“连续 30 秒”短，否则断开前的最后一个数就能撑满 30 秒。
 */
import type { ScreenSection } from '@shared/productMetrics'
import { realTimers, type Timers } from '../media/controller'
import { sanitizeScreenSample } from './productMetrics'

export const SCREEN_ONLINE_STALE_MS = 25_000
export const SCREEN_ONLINE_SETTLE_MS = 10_000
/** 低到原来的这个比例以下算“低一大截”；和时间轴“跌回阈值 90% 以下才能再触发”对应 */
const DIP_RATIO = 0.9

export interface ScreenOnline {
  /** 一帧大屏快照（来自页面，按不可信数据校验）。sourceId 是哪个大屏标签，section 是它这时停在哪一屏 */
  ingest(raw: unknown, sourceId: number, section?: ScreenSection | 'other'): void
  /** 大屏断开、换了版本、换了一场 */
  reset(): void
  setLive(liveStartedAt: number | undefined): void
}

export function createScreenOnline(options: { onChange(count: number | undefined): void; timers?: Timers }): ScreenOnline {
  const timers = options.timers ?? realTimers
  let live = false
  /** 现在认哪个大屏标签；它停了以后别的才能接手 */
  let source: { id: number; fresh: boolean } | undefined
  /** 这一段连着读到数，从什么时候开始；读不到、切走就断 */
  let since: number | undefined
  /** 这一段里数字停稳以后的上一个数 */
  let settled: number | undefined
  /** 这一段里先没用的低数 */
  let dip: number | undefined
  let good: number | undefined
  let moved = false
  let sent: number | undefined
  let staleTimer: unknown

  const send = (count: number | undefined): void => {
    if (count === sent) return
    sent = count
    try {
      options.onChange(count)
    } catch (e) {
      console.error('[metrics] 大屏在线人数推送出错:', e)
    }
  }
  const lose = (): void => {
    since = undefined
    settled = undefined
    dip = undefined
  }
  const reset = (): void => {
    timers.clearTimeout(staleTimer)
    source = undefined
    lose()
    good = undefined
    moved = false
    send(undefined)
  }

  return {
    ingest(raw, sourceId, section = 'data') {
      if (!live) return
      const at = timers.now()
      const sample = section === 'data' ? sanitizeScreenSample(raw, at) : null
      // 被弹窗挡住、掉登录时页面上的数不更新了，当没读到
      const count = sample?.blocked ? undefined : sample?.overview?.onlineCount
      if (count === undefined) {
        if (source?.id === sourceId) lose()
        return
      }
      if (source && source.id !== sourceId) {
        if (source.fresh) return
        reset()
      }
      source ??= { id: sourceId, fresh: true }
      since ??= at
      if (at - since >= SCREEN_ONLINE_SETTLE_MS) {
        if (settled !== undefined && count !== settled) moved = true
        settled = count
      } else if (good !== undefined && count < good * DIP_RATIO) {
        // 滚动只会往上：连着两份没再涨（0 是还没加载出来，不算）就是真的跌了
        const falling = dip !== undefined && dip > 0 && count <= dip
        dip = count
        if (!falling) return
      }
      good = count
      source.fresh = true
      timers.clearTimeout(staleTimer)
      staleTimer = timers.setTimeout(() => {
        if (source) source.fresh = false
        send(undefined)
      }, SCREEN_ONLINE_STALE_MS)
      if (moved) send(count)
    },
    reset,
    setLive(liveStartedAt) {
      const next = liveStartedAt !== undefined
      if (next === live) return
      live = next
      reset()
    }
  }
}
