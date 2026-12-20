import type { PageSnapshotEx } from '../../preload/page/protocol'
import type { TalkHistory } from '@shared/recap'

export function validTalks(value: unknown): value is TalkHistory {
  const h = value as TalkHistory
  let last = 0
  return typeof h?.interrupted === 'boolean' && Array.isArray(h.starts) && h.starts.every((s) => {
    if (!Number.isSafeInteger(s?.cartIndex) || s.cartIndex < 1 || !Number.isSafeInteger(s.from) || s.from < last) return false
    if (s.to !== undefined && (!Number.isSafeInteger(s.to) || s.to <= s.from)) return false
    last = s.to ?? s.from
    return true
  })
}

type Observation = Pick<PageSnapshotEx, 'at' | 'live' | 'page' | 'loggedIn' | 'cart' | 'missing'>

/** 只观察已有页面变化。停留在同一商品、重复回读和续弹均不新开一段。 */
export function createTalkTracker() {
  const history: TalkHistory = { starts: [], interrupted: false }
  let previous: Observation | undefined
  let observed = false
  let active: TalkHistory['starts'][number] | undefined
  const interrupt = () => {
    previous = undefined
    active = undefined
    history.interrupted = true
  }
  function observe(snap?: Observation): void {
    if (!snap?.live || !snap.loggedIn || snap.page !== 'liveConsole' || !snap.cart.length || !Number.isSafeInteger(snap.at) ||
        snap.missing.some((key) => key === 'cart' || key === 'cart.index' || key === 'cart.explaining')) return interrupt()
    if (previous && snap.at < previous.at) return interrupt()
    const rows = snap.cart.filter((row) => row.explaining)
    if (rows.length > 1 || snap.cart.some((row) => !Number.isSafeInteger(row.cartIndex) || row.cartIndex <= 0)) return interrupt()
    const current = rows[0]
    observed = true
    const before = previous?.cart.find((row) => row.explaining)
    const same = (a: Observation['cart'][number], b: Observation['cart'][number]) =>
      a.cartIndex === b.cartIndex && (a.productId && b.productId ? a.productId === b.productId : a.title === b.title)
    if (before && current && same(before, current)) {
      previous = snap
      return
    }
    if (active) {
      // 旧行滚出可视区不能当作停止。看见另一个商品讲解，或旧行明确停止，才能闭合。
      if (snap.at > active.from && (current || (before && snap.cart.some((row) => same(row, before))))) active.to = snap.at
      else history.interrupted = true
      active = undefined
    }
    if (current) {
      if (previous && (before || previous.cart.some((row) => same(row, current)))) {
        active = { cartIndex: current.cartIndex, from: snap.at }
        history.starts.push(active)
      } else history.interrupted = true
    }
    previous = snap
  }
  return { history, observe, result: () => observed || history.starts.length ? history : undefined }
}
