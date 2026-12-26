import type { WebContents } from 'electron'
import type { PageRules } from '@shared/adapter'
import type { Engine } from '@shared/engine'
import type { BrowseProbeStage } from '@shared/types'
import { PAGE_EVENTS_EX, type PageSnapshotEx } from '../../preload/page/protocol'
import { createPageBridge } from './bridge'
import { liveKey } from './pairedExplain'
import { analyzeIdentity, type BrowseGuardInfo, type BrowseStatus } from './sameSessionGuard'

export interface BrowseGuardOptions {
  checkTimeoutMs?: number
  probeIntervalMs?: number
  /** 接管中是否允许软件覆盖运营手动操作且不因讲解状态暂未同步退出接管，默认 true（RD-0081） */
  overrideManualWhileRunning?: () => boolean
}

type Status = BrowseStatus
const DEFAULT_CHECK_TIMEOUT_MS = 30_000
const DEFAULT_PROBE_INTERVAL_MS = 1500
const BRIDGE_REQUEST_TIMEOUT_MS = 8000

const PROBE_STAGE_HINT: Record<BrowseProbeStage, string> = {
  waitingReady: '浏览页尚未就绪，请返回原页重试',
  rulesPending: '页面规则尚未生效，请返回原页重试',
  loginPage: '浏览页需要重新登录，请返回原页核对',
  pageOther: '浏览页未停留在直播中控台，请返回原页核对',
  notLiveYet: '浏览页尚未识别到“直播中”，请返回原页核对',
  browsingFlagMissing: '浏览页只读标记缺失，请返回原页重试',
  urlMismatch: '浏览页与原页地址不一致，请返回原页核对',
  mainFrameLoading: '浏览页仍在加载中，请返回原页重试',
  homeLoading: '原直播页仍在加载中，请稍候返回原页重试',
  syncMismatch: '两页讲解状态暂未同步，请返回原页核对',
  ok: '请返回原页重试'
}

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
  onStatus?: (status: 'none' | Status) => void,
  options?: BrowseGuardOptions
) {
  const events: NodeJS.EventEmitter = home
  const checkTimeoutMs = options?.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS
  const probeIntervalMs = options?.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS
  const overrideManual = () => options?.overrideManualWhileRunning ? options.overrideManualWhileRunning() : true
  let work: PageSnapshotEx | undefined
  let copy: WebContents | undefined
  let last: PageSnapshotEx | undefined
  let lastObservedSnap: PageSnapshotEx | undefined
  let denied = false
  let confirmed = false
  let conflict = false
  let copyNavigating = false
  let readyReceived = false
  let rulesAcked = false
  let probing = false
  let probeQueued = false
  let stopReason: string | undefined
  let observer: ReturnType<typeof createPageBridge> | undefined
  let state: Status = 'checking'
  let cleanup: (() => void) | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let mismatch: ReturnType<typeof setTimeout> | undefined
  let probeTimer: ReturnType<typeof setInterval> | undefined

  const clearProbeTimer = () => {
    if (probeTimer !== undefined) {
      clearInterval(probeTimer)
      probeTimer = undefined
    }
  }
  const clearDeadline = () => {
    if (deadline !== undefined) {
      clearTimeout(deadline)
      deadline = undefined
    }
  }
  const status = (s: Status) => {
    if (s !== 'checking') clearProbeTimer()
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
    clearDeadline()
    clearProbeTimer()
    clearTimeout(mismatch)
    mismatch = undefined
    status('paused')
    pause(why)
  }
  const computeProbeStage = (): BrowseProbeStage | undefined => {
    if (!copy) return undefined
    if (state === 'ready' || state === 'confirmable') return 'ok'
    const snap = last ?? lastObservedSnap
    if (!snap) {
      if (!readyReceived) return copyNavigating ? 'mainFrameLoading' : 'waitingReady'
      if (!rulesAcked) return 'rulesPending'
      if (copyNavigating) return 'mainFrameLoading'
      if (!home.isDestroyed() && home.isLoadingMainFrame()) return 'homeLoading'
      return 'waitingReady'
    }
    if (snap.missing?.includes('rules') || (!last && !rulesAcked)) return 'rulesPending'
    if (snap.page === 'login' || !snap.loggedIn) return 'loginPage'
    if (snap.page !== 'liveConsole') return 'pageOther'
    if (!snap.live || snap.offline) return 'notLiveYet'
    if (!snap.browsing) return 'browsingFlagMissing'
    if ((!copy.isDestroyed() && !home.isDestroyed() && copy.getURL() !== home.getURL()) ||
        (work && snap.url !== work.url) || !live(snap)) {
      return 'urlMismatch'
    }
    if (copyNavigating) return 'mainFrameLoading'
    if (!home.isDestroyed() && home.isLoadingMainFrame()) return 'homeLoading'
    const product = work?.cart.find(r => r.explaining)?.productId
    if (!overrideManual() && (mismatch !== undefined || (product && snap.currentProduct && product !== snap.currentProduct))) {
      return 'syncMismatch'
    }
    return 'ok'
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
    if (copyNavigating || home.isLoadingMainFrame()) return
    clearDeadline()
    clearProbeTimer()
    const product = work.cart.find(r => r.explaining)?.productId
    if (!overrideManual() && product && last.currentProduct && product !== last.currentProduct) {
      status('checking')
      if (!mismatch) {
        mismatch = setTimeout(() => stop('两页讲解状态没有同步'), 2500)
        mismatch.unref?.()
      }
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
    clearDeadline()
    clearProbeTimer()
    clearTimeout(mismatch)
    mismatch = undefined
    copy = wc ?? undefined
    denied = confirmed = conflict = false
    copyNavigating = false
    readyReceived = false
    rulesAcked = false
    probing = false
    probeQueued = false
    stopReason = undefined
    observer = undefined
    state = 'paused'
    last = undefined
    lastObservedSnap = undefined
    change(!!wc)
    if (!wc) {
      onStatus?.('none')
      return
    }
    copyNavigating = !wc.isDestroyed() && wc.isLoadingMainFrame()
    status('checking')
    if (wc === home || wc.isDestroyed() || wc.session !== home.session || !live(work)) return stop('无法核实浏览页来源')
    const bridge = observer = createPageBridge(wc, { rules, requestTimeoutMs: BRIDGE_REQUEST_TIMEOUT_MS })
    const ingestSnapshot = (s: PageSnapshotEx) => {
      if (copy !== wc || observer !== bridge || denied) return
      lastObservedSnap = s
      if (s.missing?.includes('rules')) {
        rulesAcked = false
        return
      }
      rulesAcked = true
      if (s.browsing && live(s) && !wc.isDestroyed() && !home.isDestroyed() &&
          wc.getURL() === home.getURL() && work && s.url === work.url) {
        copyNavigating = false
      }
      if (last && identity(last) !== identity(s)) return stop('浏览页账号或场次变化')
      if (!last && !s.live && s.loggedIn && !s.offline) return
      last = s
      evaluate()
    }
    const probeCopy = async (queueIfBusy = false) => {
      if (copy !== wc || observer !== bridge || denied || state !== 'checking' || wc.isDestroyed()) return
      if (probing) {
        if (queueIfBusy) probeQueued = true
        return
      }
      probing = true
      try {
        if (!rulesAcked) {
          await bridge.setRules(rules)
          if (copy !== wc || observer !== bridge || denied || state !== 'checking' || wc.isDestroyed()) return
          rulesAcked = true
        }
        const snap = await bridge.getSnapshot()
        if (copy !== wc || observer !== bridge || denied || state !== 'checking' || wc.isDestroyed()) return
        if (snap.missing?.includes('rules')) {
          rulesAcked = false
          lastObservedSnap = snap
          return
        }
        rulesAcked = true
        ingestSnapshot(snap)
      } catch {
        // 忽略超时或页面重载过程中的瞬时通信异常，等待后续事件或定时轮询重试。
      } finally {
        if (observer === bridge) {
          probing = false
          if (probeQueued) {
            probeQueued = false
            if (copy === wc && !denied && state === 'checking' && !wc.isDestroyed()) {
              void probeCopy(false)
            }
          }
        }
      }
    }
    const navigate = () => { if (last) stop('浏览页已重新加载，请返回原页重新绑定') }
    const onStartNav = (event: Electron.Event & { isMainFrame?: boolean; isSameDocument?: boolean }) => {
      if (event.isMainFrame === false || event.isSameDocument === true) return
      copyNavigating = true
      rulesAcked = false
      if (!last) {
        readyReceived = false
        lastObservedSnap = undefined
      }
      navigate()
    }
    const onNavigateInPage = (_event?: Electron.Event, url?: string, isMainFrame?: boolean) => {
      if (isMainFrame === false) return
      if (!last) {
        if (state === 'checking') void probeCopy(true)
        return
      }
      const nextUrl = typeof url === 'string' ? url : (wc.isDestroyed() ? '' : wc.getURL())
      if (nextUrl && !home.isDestroyed() && nextUrl === home.getURL() && live({ ...last, url: nextUrl })) {
        last = { ...last, url: nextUrl }
        lastObservedSnap = last
        evaluate()
        void bridge.getSnapshot().then(s => ingestSnapshot(s)).catch(() => undefined)
        return
      }
      navigate()
    }
    const onDocReady = () => {
      if (copy !== wc || observer !== bridge || denied || wc.isDestroyed()) return
      copyNavigating = false
      evaluate()
      if (state === 'checking') void probeCopy(true)
    }
    const onHomeLoaded = () => { evaluate() }
    const lost = () => stop('浏览页已断开，请返回原页核对')
    const manual = () => {
      if (copy !== wc || observer !== bridge || denied) return
      if (overrideManual()) return
      stop('已优先让人工操作，请核对原页同步结果')
    }
    bridge.onReady(() => {
      if (copy !== wc || observer !== bridge || denied) return
      readyReceived = true
      rulesAcked = false
      if (state === 'checking') void probeCopy(true)
    })
    bridge.onSnapshot(ingestSnapshot)
    bridge.onManualAction(action => {
      if (copy !== wc || observer !== bridge || denied) return
      engine.noteManualAction(action.kind)
      manual()
    })
    wc.ipc.on(PAGE_EVENTS_EX.explainIntent, manual)
    wc.on('did-start-navigation', onStartNav)
    wc.on('did-navigate-in-page', onNavigateInPage)
    wc.on('render-process-gone', lost)
    wc.on('destroyed', lost)
    wc.on('dom-ready', onDocReady)
    wc.on('did-finish-load', onDocReady)
    wc.on('did-stop-loading', onDocReady)
    home.on('did-finish-load', onHomeLoaded)
    home.on('did-stop-loading', onHomeLoaded)
    probeTimer = setInterval(() => {
      if (copy !== wc || observer !== bridge || denied || state !== 'checking' || wc.isDestroyed()) {
        clearProbeTimer()
        return
      }
      void probeCopy(false)
    }, probeIntervalMs)
    probeTimer.unref?.()
    deadline = setTimeout(() => {
      const stage = computeProbeStage() ?? 'waitingReady'
      stop(`无法确认浏览页直播状态（${PROBE_STAGE_HINT[stage]}）`)
    }, checkTimeoutMs)
    deadline.unref?.()
    cleanup = () => {
      clearProbeTimer()
      clearDeadline()
      if (!wc.isDestroyed()) wc.ipc.removeListener(PAGE_EVENTS_EX.explainIntent, manual)
      wc.off('did-start-navigation', onStartNav)
      wc.off('did-navigate-in-page', onNavigateInPage)
      wc.off('render-process-gone', lost)
      wc.off('destroyed', lost)
      wc.off('dom-ready', onDocReady)
      wc.off('did-finish-load', onDocReady)
      wc.off('did-stop-loading', onDocReady)
      home.off('did-finish-load', onHomeLoaded)
      home.off('did-stop-loading', onHomeLoaded)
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
    lastObservedSnap = fresh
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
      lastObservedSnap = b
      if (identity(work) !== identity(a) || identity(last) !== identity(b) || !live(a) || !live(b) ||
          copyNavigating || home.isLoadingMainFrame()) return stop('核对期间直播页面已变化')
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
    const loading = !!copy && !copy.isDestroyed() && (copyNavigating || (!home.isDestroyed() && home.isLoadingMainFrame()))
    const probeStage = computeProbeStage()
    return {
      attached: !!copy,
      status: copy ? (copy.isDestroyed() ? 'paused' : state) : 'none',
      loading,
      conflict,
      ...(stopReason ? { stopReason } : {}),
      ...(probeStage ? { probeStage } : {}),
      missingFields: idInfo.missingFields
    }
  }
  return {
    recheck, info, attached: () => !!copy,
    allowed: () => !copy || (state === 'ready' && !copy.isDestroyed() && !copyNavigating && copy.getURL() === home.getURL()),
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
