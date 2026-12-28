/**
 * 直播大屏上的在线人数，给引擎当备用来源（RD-0027）：真实的百应中控台页面上没有实时在线人数。
 *
 * - 只在直播中用；开播、下播、换场、大屏断开都重新来。
 * - 数字在这一场里变过一次才用：换场后大屏要过一会儿才重新载入，在那之前还停在上一场，那个数是不动的。
 * - 大屏收在后台时在“数据”和“商品”两屏之间轮换，在线人数只有停在“数据”时才更新，别的屏上读到的不算。
 *   一段停不满 SETTLE_MS 就一直不会用，所以有在线人数规则时，轮换要按“数据”24 秒、“商品”6 秒来。
 * - 刚打开、刚切回“数据”的 SETTLE_MS 里，页面先显示“-”，再可能从 0 滚到真实的数：这时的变化不算“变过”，
 *   只要比原来低就先不用，停住 STILL_MS 才认。不能只挡低一大截的：时间轴看的是阈值的 90%，
 *   原来的数略低于阈值时，只低一点也会让规则重新待命，同一条规则会反复触发。
 * - 一份没读到先不清，超过 STALE_MS 没有新读数才清。STALE_MS 刚够盖住一次切屏（“商品”6 秒加前后各两三秒）：
 *   这段时间会算进时间轴的“连续 30 秒”，留得越长，真正看到的就越短。
 */
import type { ScreenSection } from '@shared/productMetrics'
import { realTimers, type Timers } from '../media/controller'
import { sanitizeScreenSample } from './productMetrics'

export const SCREEN_ONLINE_STALE_MS = 15_000
export const SCREEN_ONLINE_SETTLE_MS = 10_000
/** 两份快照可能只隔半秒，后台页面一秒才画一帧，所以看停了多久，不看连着几份一样；和下单提示的 BASE_STILL_MS 一样 */
const STILL_MS = 2_000
/** 停住时真实人数自己也会小幅上下，涨这么点不算还在滚 */
const still = (count: number, from: number): boolean => count <= from * 1.05 + 2
/** 切回来读到的低数还没认时，原来的数最多留这么久；要短于时间轴的 30 秒 */
const HOLD_MAX_MS = 20_000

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
  /** 这一段里先没用的低数：从 at 起停在 count 附近 */
  let dip: { count: number; at: number } | undefined
  let good: { count: number; at: number } | undefined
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
  const expireIn = (ms: number): void => {
    timers.clearTimeout(staleTimer)
    staleTimer = timers.setTimeout(() => {
      if (source) source.fresh = false
      send(undefined)
    }, ms)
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
      // 0 当还没加载出来：从它重新算这一段，后面滚上来的数也要防
      if (count === 0) since = at
      since ??= at
      if (at - since >= SCREEN_ONLINE_SETTLE_MS) {
        if (settled !== undefined && count !== settled) moved = true
        settled = count
      } else if (good && count < good.count) {
        // 滚动只会往上：停住一会儿没再涨，才是真的跌了
        if (!dip || !dip.count || !count || !still(count, dip.count)) dip = { count, at }
        if (at - dip.at < STILL_MS) {
          if (source.fresh) expireIn(good.at + HOLD_MAX_MS - at)
          return
        }
      } else dip = undefined
      good = { count, at }
      source.fresh = true
      expireIn(SCREEN_ONLINE_STALE_MS)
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
