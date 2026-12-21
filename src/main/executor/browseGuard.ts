import type { WebContents } from 'electron'
import type { PageRules } from '@shared/adapter'
import type { Engine } from '@shared/engine'
import { PAGE_EVENTS_EX, type PageSnapshotEx } from '../../preload/page/protocol'
import { createPageBridge } from './bridge'
import { liveKey } from './pairedExplain'
import { analyzeIdentity, type BrowseGuardInfo, type BrowseStatus } from './sameSessionGuard'

type Status = BrowseStatus
const identity = (s: PageSnapshotEx) => JSON.stringify(s.observedIdentity ?? s.liveIdentity)
const live = (s?: PageSnapshotEx) => s?.page === 'liveConsole' && s.loggedIn && s.live && !s.offline &&
  (s.url.startsWith('file:') || /^https:\/\/buyin\.jinritemai\.com\/dashboard\/live\/control\/?(?:\?[^#]*)?(?:#(?!\/|!\/).*)?$/.test(s.url))

/** 副本只能阻止操作。评论、目标选择和确认点击结果始终只读原工作页。 */
export function browseGuard(
  home: WebContents,
  rules: PageRules,
  engine: Engine,
  read: () => Promise<PageSnapshotEx>,
  change: (attached: boolean) => void,
  pause: (why: string) => void,
  onStatus?: (status: 'none' | Status) => void
) {
  const events: NodeJS.EventEmitter = home
  let work: PageSnapshotEx | undefined
  let copy: WebContents | undefined
  let last: PageSnapshotEx | undefined
  let denied = false
  let confirmed = false
  let conflict = false
  let stopReason: string | undefined
  let observer: ReturnType<typeof createPageBridge> | undefined
  let state: Status = 'checking'
  let cleanup: (() => void) | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let mismatch: ReturnType<typeof setTimeout> | undefined
  const status = (s: Status) => {
    if (s === state) return
    state = s
    if (copy && !copy.isDestroyed()) events.emit('wzk-browse-status', copy, s)
    onStatus?.(copy ? s : 'none')
  }
  const stop = (why: string, isConflict = false) => {
    if (!copy || denied) return
    denied = true
    stopReason = why
    if (isConflict) conflict = true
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
      if (a?.[field] && b?.[field] && a[field] !== b[field]) return stop('浏览页与原页的账号、店铺或直播场次不同', true)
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
    cleanup?.()
    cleanup = undefined
    clearTimeout(deadline)
    clearTimeout(mismatch)
    mismatch = undefined
    copy = wc ?? undefined
    denied = confirmed = conflict = false
    stopReason = undefined
    observer = undefined
    state = 'paused'
    last = undefined
    change(!!wc)
    if (!wc) {
      onStatus?.('none')
      return
    }
    status('checking')
    if (wc === home || wc.isDestroyed() || wc.session !== home.session || !live(work)) return stop('无法核实浏览页来源')
    const bridge = observer = createPageBridge(wc, { rules })
    const navigate = () => { if (last) stop('浏览页已重新加载，请返回原页重新绑定') }
    const onStartNav = (event: Electron.Event & { isMainFrame?: boolean; isSameDocument?: boolean }) => {
      if (event.isMainFrame === false || event.isSameDocument === true) return
      navigate()
    }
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
    wc.on('did-start-navigation', onStartNav)
    wc.on('did-navigate-in-page', navigate)
    wc.on('render-process-gone', lost)
    wc.on('destroyed', lost)
    wc.on('did-finish-load', evaluate)
    deadline = setTimeout(() => stop('无法确认浏览页直播状态，请返回原页'), 12000)
    cleanup = () => {
      if (!wc.isDestroyed()) wc.ipc.removeListener(PAGE_EVENTS_EX.explainIntent, manual)
      wc.off('did-start-navigation', onStartNav)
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
      const idA = a.observedIdentity ?? a.liveIdentity
      const idB = b.observedIdentity ?? b.liveIdentity
      for (const field of ['account', 'shop', 'room'] as const) {
        if (idA?.[field] && idB?.[field] && idA[field] !== idB[field]) return stop('核对期间发现两页账号、店铺或直播场次不同', true)
      }
      work = a
      last = b
      confirmed = true
      evaluate()
    }).catch(() => { if (pending === observer) stop('两页无法重新核对') })
  }
  let lastLoading = !home.isDestroyed() && home.isLoadingMainFrame()
  const queryReady = () => {
    events.emit('wzk-browse-ready', !!live(work))
  }
  events.on('wzk-browse-confirm', confirm)
  events.on('wzk-browse-page', attach)
  events.on('wzk-browse-query-ready', queryReady)
  const info = (): BrowseGuardInfo => {
    const idInfo = analyzeIdentity(work, conflict)
    const loading = !!copy && !copy.isDestroyed() && (copy.isLoadingMainFrame() || (!home.isDestroyed() && home.isLoadingMainFrame()))
    return {
      attached: !!copy,
      status: copy ? (copy.isDestroyed() ? 'paused' : state) : 'none',
      loading,
      conflict,
      ...(stopReason ? { stopReason } : {}),
      missingFields: idInfo.missingFields
    }
  }
  return {
    recheck, info, attached: () => !!copy,
    allowed: () => !copy || (state === 'ready' && !copy.isDestroyed() && !copy.isLoadingMainFrame() && copy.getURL() === home.getURL()),
    observe(s?: PageSnapshotEx) {
      if (work && copy && (!s || identity(s) !== identity(work) || s.url !== work.url)) stop('原直播工作页已变化')
      const previous = work
      work = s
      const nowLoading = !home.isDestroyed() && home.isLoadingMainFrame()
      const ready = !!live(s)
      if (!previous || !!live(previous) !== ready || (lastLoading && !nowLoading)) {
        events.emit('wzk-browse-ready', ready)
      }
      lastLoading = nowLoading
      evaluate()
    },
    dispose() {
      events.off('wzk-browse-confirm', confirm)
      events.off('wzk-browse-page', attach)
      events.off('wzk-browse-query-ready', queryReady)
      attach(null)
    }
  }
}
