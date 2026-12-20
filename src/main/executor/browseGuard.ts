import type { WebContents } from 'electron'
import type { PageRules } from '@shared/adapter'
import type { Engine } from '@shared/engine'
import { PAGE_EVENTS_EX, type PageSnapshotEx } from '../../preload/page/protocol'
import { createPageBridge } from './bridge'
import { liveKey } from './pairedExplain'

type Status = 'checking' | 'ready' | 'paused' | 'confirmable'
const identity = (s: PageSnapshotEx) => JSON.stringify(s.observedIdentity ?? s.liveIdentity)
const live = (s?: PageSnapshotEx) => s?.page === 'liveConsole' && s.loggedIn && s.live && !s.offline &&
  (s.url.startsWith('file:') || /^https:\/\/buyin\.jinritemai\.com\/dashboard\/live\/control\/?(?:\?[^#]*)?$/.test(s.url))

/** 副本只能阻止操作。评论、目标选择和确认点击结果始终只读原工作页。 */
export function browseGuard(home: WebContents, rules: PageRules, engine: Engine, read: () => Promise<PageSnapshotEx>, change: () => void, pause: (why: string) => void) {
  const events: NodeJS.EventEmitter = home
  let work: PageSnapshotEx | undefined
  let copy: WebContents | undefined
  let last: PageSnapshotEx | undefined
  let denied = false
  let confirmed = false
  let observer: ReturnType<typeof createPageBridge> | undefined
  let state: Status = 'checking'
  let cleanup: (() => void) | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let mismatch: ReturnType<typeof setTimeout> | undefined
  const status = (s: Status) => {
    if (s === state) return
    state = s
    if (copy && !copy.isDestroyed()) events.emit('wzk-browse-status', copy, s)
  }
  const stop = (why: string) => {
    if (!copy || denied) return
    denied = true
    clearTimeout(deadline)
    clearTimeout(mismatch)
    status('paused')
    pause(why)
  }
  function evaluate() {
    if (!copy || denied || !last || !work) return
    if (copy.isDestroyed() || !last.browsing || !live(last) || !live(work) ||
        copy.session !== home.session || copy.getURL() !== home.getURL() || last.url !== work.url) {
      stop('浏览页登录或直播状态已变化，请返回原页核对')
      return
    }
    const key = liveKey(work)
    const a = work.observedIdentity ?? work.liveIdentity
    const b = last.observedIdentity ?? last.liveIdentity
    for (const field of ['account', 'shop', 'room'] as const) {
      if (a?.[field] && b?.[field] && a[field] !== b[field]) return stop('浏览页与原页的账号、店铺或直播场次不同')
    }
    if (copy.isLoadingMainFrame() || home.isLoadingMainFrame()) return
    clearTimeout(deadline)
    const product = work.cart.find(r => r.explaining)?.productId
    if (product && last.currentProduct && product !== last.currentProduct) {
      status('checking')
      mismatch ??= setTimeout(() => stop('两页讲解状态没有同步'), 2500)
      return
    }
    clearTimeout(mismatch)
    mismatch = undefined
    status(confirmed || (key && key === liveKey(last)) ? 'ready' : 'confirmable')
  }
  function attach(wc: WebContents | null) {
    if (wc === copy) return
    change()
    cleanup?.()
    cleanup = undefined
    clearTimeout(deadline)
    clearTimeout(mismatch)
    mismatch = undefined
    copy = wc ?? undefined
    denied = confirmed = false
    observer = undefined
    state = 'paused'
    last = undefined
    if (!wc) return
    status('checking')
    if (wc === home || wc.isDestroyed() || wc.session !== home.session || !live(work)) return stop('无法核实浏览页来源')
    const bridge = observer = createPageBridge(wc, { rules })
    const navigate = () => { if (last) stop('浏览页已重新加载，请返回原页重新绑定') }
    const lost = () => stop('浏览页已断开，请返回原页核对')
    const manual = () => stop('已优先让人工操作，请核对原页同步结果')
    bridge.onSnapshot(s => {
      if (last && identity(last) !== identity(s)) return stop('浏览页账号或场次变化')
      if (!last && !s.live && s.loggedIn && !s.offline) return
      last = s
      evaluate()
    })
    bridge.onManualAction(action => {
      engine.noteManualAction(action.kind)
      manual()
    })
    wc.ipc.on(PAGE_EVENTS_EX.explainIntent, manual)
    wc.on('did-start-loading', navigate)
    wc.on('did-navigate-in-page', navigate)
    wc.on('render-process-gone', lost)
    wc.on('destroyed', lost)
    wc.on('did-finish-load', evaluate)
    deadline = setTimeout(() => stop('无法确认浏览页直播状态，请返回原页'), 12000)
    cleanup = () => {
      if (!wc.isDestroyed()) wc.ipc.removeListener(PAGE_EVENTS_EX.explainIntent, manual)
      wc.off('did-start-loading', navigate)
      wc.off('did-navigate-in-page', navigate)
      wc.off('render-process-gone', lost)
      wc.off('destroyed', lost)
      wc.off('did-finish-load', evaluate)
      bridge.dispose()
    }
  }
  const recheck = async () => {
    const pending = observer
    if (!pending) {
      if (copy) throw Error('浏览页已失效')
      return
    }
    const fresh = await pending.getSnapshot()
    if (pending !== observer || !last || denied) throw Error('浏览页已切换')
    if (identity(last) !== identity(fresh)) stop('浏览页账号或场次变化')
    last = fresh
    evaluate()
    if (state !== 'ready') throw Error('浏览页和原页状态待核对')
  }
  const confirm = (wc: WebContents) => {
    if (wc !== copy || denied || state !== 'confirmable' || !observer || !last || !work) return
    const pending = observer
    status('checking')
    void Promise.all([read(), pending.getSnapshot()]).then(([a, b]) => {
      if (wc !== copy || pending !== observer || denied || !work || !last) return
      if (identity(work) !== identity(a) || identity(last) !== identity(b) || !live(a) || !live(b) ||
          wc.isLoadingMainFrame() || home.isLoadingMainFrame()) return stop('核对期间直播页面已变化')
      work = a
      last = b
      confirmed = true
      evaluate()
    }).catch(() => { if (pending === observer) stop('两页无法重新核对') })
  }
  events.on('wzk-browse-confirm', confirm)
  events.on('wzk-browse-page', attach)
  return {
    recheck, attached: () => !!copy,
    allowed: () => !copy || (state === 'ready' && !copy.isDestroyed() && !copy.isLoadingMainFrame() && copy.getURL() === home.getURL()),
    observe(s?: PageSnapshotEx) {
      if (work && copy && (!s || identity(s) !== identity(work) || s.url !== work.url)) stop('原直播工作页已变化')
      const previous = work
      work = s
      if (!previous || !!live(previous) !== !!live(s)) events.emit('wzk-browse-ready', !!live(s))
      evaluate()
    },
    dispose() {
      events.off('wzk-browse-confirm', confirm)
      events.off('wzk-browse-page', attach)
      attach(null)
    }
  }
}
