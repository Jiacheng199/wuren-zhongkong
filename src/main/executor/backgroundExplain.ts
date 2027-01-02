import { app, BaseWindow, WebContentsView, type WebContents } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Engine, ExecResult } from '@shared/engine'
import type { ActionRecord } from '@shared/types'
import type { PageRules } from '@shared/adapter'
import { PAGE_EVENTS_EX, type PageSnapshotEx } from '../../preload/page/protocol'
import { createPageBridge, type PageBridgeEx } from './bridge'
import { createCartCatalog, type CartCatalog } from './cartCatalog'
import { canRead, hiddenHint, hiddenWorkPage, originalExplain, unreadableHint, workPageFault } from './hiddenWorkPage'
import { isModalBlockedReason } from './blockerMessage'
import { browseGuard } from './browseGuard'
import { COMMENT_INPUT, YIELD_TO_EXPLAIN } from './reply'
import type { ExecutorOptions } from './executor'
import { assertDrawn, ButtonMovedError, coveredAtLast, PageNotReadyError } from './pageNotReady'
import { liveKey, pairedBridge, sessionKey, settleExplain } from './pairedExplain'
import { createRenderWatch } from './renderWatch'
import {
  analyzeIdentity,
  buildSameSessionDiag,
  classifyBackgroundGuard,
  createDiagnosticLog,
  identityChanged,
  STALLED_KEY,
  type BackgroundExplainState,
  type GuardVerdict
} from './sameSessionGuard'

/** 运营在控制台手动发的回复（RD-0026） */
const isOperatorReply = (r: ActionRecord): boolean => r.kind === 'replyComment' && r.reason.type === 'comment' && r.reason.byOperator === true

/** 续弹时页面没就绪，连着这么多次以内只跳过，再多就算失败（和执行器里页面点不了时一样） */
const NOT_READY_SKIP_LIMIT = 6

/**
 * 判断后台动作失败原因是否属于必须暂停并 reset 的致命会话/安全故障（RD-0081）。
 * 只是一下没读全、没就绪的不能写进来（RD-0087）：抛 PageNotReadyError，只算这一次没成。
 */
export function isFatalBackgroundReason(reason: string): boolean {
  if (!reason) return false
  if (isModalBlockedReason(reason)) return true
  return (
    reason.includes('后台讲解按钮被遮挡') ||
    reason.includes('登录已失效') ||
    reason.includes('登录失效') ||
    reason.includes('登录状态') ||
    reason.includes('网络已断开') ||
    reason.includes('不在直播中控台') ||
    reason.includes('直播工作页已变化') ||
    reason.includes('直播工作页登录、网络或场次已变化') ||
    reason.includes('两页账号、店铺或直播场次') ||
    reason.includes('账号或场次变化') ||
    reason.includes('直播场次变化') ||
    reason.includes('已下播') ||
    reason.includes('已重新加载') ||
    reason.includes('后台讲解页停止刷新') ||
    reason.includes('非联调页面') ||
    reason.includes('无法核实直播中控台网址') ||
    reason.includes('未找到百应主窗口') ||
    reason.includes('浏览页已失效') ||
    reason.includes('浏览页已切换')
  )
}

function isTargetNotExplainingReason(reason: string): boolean {
  return reason.includes('不在讲解中') || reason.includes('等待期间前台已切换讲解商品')
}

export function isLiveControlUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.username || url.password || url.port) return false
    return url.origin + url.pathname.replace(/\/$/, '') === 'https://buyin.jinritemai.com/dashboard/live/control' &&
      !/^#!?\//.test(url.hash)
  } catch {
    return false
  }
}

/** 同一主窗最底层的离屏视图。未挂载时视口是 0，不可用隐藏标签代替。 */
function openPage(host: BaseWindow, front: WebContents, rules: PageRules, key: string, lost: (reason: string) => void) {
  const url = new URL(front.getURL())
  if (!app.isPackaged && process.env['WZK_MOCK'] === '1') {
    if (url.protocol !== 'file:' || url.pathname !== pathToFileURL(join(__dirname, '../../mock/zhongkong/index.html')).pathname) throw Error('非联调页面')
  } else if (!isLiveControlUrl(url.href)) throw Error('无法核实直播中控台网址')
  const view = new WebContentsView({ webPreferences: {
    session: front.session, preload: join(__dirname, '../preload/page.js'), sandbox: true, contextIsolation: true,
    offscreen: true, backgroundThrottling: false, additionalArguments: ['--wzk-explain-only']
  } })
  const wc = view.webContents
  host.contentView.addChildView(view, 0)
  view.setBounds({ x: -1600, y: -1000, width: 1500, height: 900 })
  wc.on('paint', () => {}) // 订阅绘制以维持离屏虚拟列表刷新，不保存画面。
  wc.setFrameRate(10)
  wc.setAudioMuted(true)
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  const bridge = createPageBridge(wc, { rules })
  const watch = createRenderWatch({ webContents: wc, bridge, onStalled: () => lost('后台讲解页停止刷新') })
  const navigate = (e: Electron.Event) => { e.preventDefault(); lost('后台讲解页发生跳转') }
  wc.on('will-navigate', navigate)
  wc.on('will-redirect', navigate)
  wc.once('render-process-gone', () => lost('后台讲解页异常退出'))
  wc.once('destroyed', () => lost('后台讲解页关闭'))
  bridge.onSnapshot(snap => {
    if (snap.offline) lost('后台网络已断开')
    else if (sessionKey(snap) !== key) lost('后台讲解页已下播、登录失效或场次变化')
  })
  void wc.loadURL(url.href).catch(() => lost('后台讲解页加载失败'))
  const close = () => {
    watch.dispose()
    bridge.dispose()
    if (!host.isDestroyed()) host.contentView.removeChildView(view)
    if (!wc.isDestroyed()) wc.close()
  }
  return { key, bridge, watch, close }
}

export function installBackgroundExplain(
  front: WebContents,
  source: PageBridgeEx,
  rules: PageRules,
  engine: Engine,
  catalog: CartCatalog,
  readOnly = false,
  onSummonOriginal?: () => void,
  overrideManualWhileRunning?: () => boolean,
  /** 原页停止刷新了：不点、不滚，等它恢复（RD-0026） */
  isStalled?: () => boolean
) {
  // 单页夹具只用于隔离联调的旧执行器用例，不能用于真实页面。
  if (!BaseWindow || (!app.isPackaged && process.env['WZK_MOCK'] === '1' && process.env['WZK_E2E_PIPE'] && process.env['WZK_E2E_SINGLE_PAGE'] === '1')) return
  const overrideManual = () => overrideManualWhileRunning ? overrideManualWhileRunning() : true
  const host = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v instanceof WebContentsView && v.webContents === front))
  let page: ReturnType<typeof openPage> | undefined
  let original = false
  let lastLive = false
  let blocked = false
  let lastMode = engine.getState().mode
  let lastSnap: PageSnapshotEx | undefined
  let lastPopGuardAlertKey: string | undefined
  let lastBlockKey: string | undefined
  const diags = createDiagnosticLog(50)
  // 前台列表变成虚拟列表时，补读目录会重建；双页复核仍需保留本场前台实际见过的商品。
  const seen = createCartCatalog()
  let catalogKey: string | undefined
  let active: AbortController | undefined
  let activeRecord: ActionRecord | undefined
  /** 正在发的回复已经开始往回复框里打字 */
  let typing = false
  /** 打了字以后运营点了讲解：发走就让路 */
  let yieldWanted = false
  let cutoff = -Infinity
  /** 运营点讲解的时间：在这之前排着的让路，运营手动发的回复除外 */
  let manualCutoff = -Infinity
  let lastManual: string | undefined
  let disposed = false
  /** 续弹连着几次没就绪 */
  let notReadyPops = 0
  /** 原因会写进回复的结果里给运营看，见 reply.ts */
  const interrupt = (why: string) => {
    cutoff = Date.now()
    active?.abort(why)
  }
  const onExplainIntent = () => {
    if (!overrideManual()) interrupt('运营在百应页面上操作了')
  }
  const work = hiddenWorkPage(host, front, source, visible => {
    if (visible && (original || !page)) interrupt('百应页面切到了前面')
    if (!visible) {
      lastPopGuardAlertKey = undefined
      lastBlockKey = undefined
      engine.clearAlert('backgroundUnavailable')
      // 运营切走时鼠标可能正停在左边的菜单上，藏起来的页面收不到“鼠标离开”，菜单会一直开着挡住回复框（RD-0104）。
      // 暂停中不动页面：恢复以后真被挡着时，动手之前会再说一次
      const at = work.state()
      if (!readOnly && engine.getState().mode === 'running' && (at === 'ready' || at === 'focused')) source.leaveMouse?.()
    }
  })
  const reset = (reason?: string) => {
    const old = page
    page = undefined
    lastPopGuardAlertKey = undefined
    lastBlockKey = undefined
    interrupt(reason ?? '软件正在退出')
    seen.clear()
    work.invalidate()
    old?.close()
    if (!reason || disposed) return
    blocked = engine.getState().pausedBy !== 'startup' && !readOnly
    if (!blocked) return
    if (engine.getState().mode === 'running') engine.takeover('pageSummoned')
    engine.raiseAlert({ code: 'pageActionFailed', feature: 'F2', message: reason + '，已暂停。请核对百应后手动恢复' })
    if (isModalBlockedReason(reason)) {
      try {
        onSummonOriginal?.()
      } catch (e) {
        console.error('[background-explain] onSummonOriginal 出错:', e)
      }
    }
  }
  let bound = false
  const browser = browseGuard(front, rules, engine, (attached) => {
    bound = attached
    interrupt(attached ? '打开了浏览页' : '关掉了浏览页')
    const old = page
    page = undefined
    old?.close()
    if (!attached) {
      lastPopGuardAlertKey = undefined
      lastBlockKey = undefined
      engine.clearAlert('backgroundUnavailable')
    }
  }, reset, (status) => {
    if (status === 'ready') {
      lastPopGuardAlertKey = undefined
      lastBlockKey = undefined
      engine.clearAlert('backgroundUnavailable')
    }
  }, { overrideManualWhileRunning: overrideManual })
  // 上一次没读全账号、店铺、场次，这次补上了，不算换场（RD-0083）；已经读到的换了值或又读不到，仍然算。
  // 商品序号暂时断开时 liveKey 也读不到，那不是换场（RD-0087）。
  const sceneChanged = (snap: PageSnapshotEx) =>
    liveKey(snap) !== catalogKey && (!lastLive || identityChanged(lastSnap, snap))
  const originalOnly = () => bound || (!page && work.allowed())
  const stalled = () => isStalled?.() === true && originalOnly()
  const describeGuard = (snap?: PageSnapshotEx): GuardVerdict | undefined => classifyBackgroundGuard({
    snap: snap ?? lastSnap,
    workState: work.state(),
    browse: browser.info(),
    hasIndependentPage: !!page,
    blocked,
    readOnly,
    stalled: stalled()
  })
  /** 现在为什么不能在页面上操作，和 execute 开头拦下的条件一致；能操作返回 undefined。只问不告警。只读由引擎说 */
  const whyNotAct = (): string | undefined => {
    if (readOnly) return
    const needsHidden = !lastSnap || !liveKey(lastSnap) || originalOnly()
    if (!blocked && !stalled() && browser.allowed() && (!needsHidden || (!page && work.allowed()))) return
    const guard = describeGuard()
    if (guard && !guard.blockKey.startsWith('work:visible')) return guard.actionMessage
    return `百应页面正在前面显示着，软件不会去点。切到别的标签，或者点“${browser.attached() ? '返回浏览页' : '后台运行'}”以后再发`
  }
  const getState = (): BackgroundExplainState => {
    const browse = browser.info()
    const idInfo = analyzeIdentity(lastSnap, browse.conflict)
    const missingFields = browse.missingFields.length > 0 && idInfo.missingFields.length === 0 ? browse.missingFields : idInfo.missingFields
    return {
      workState: work.state(),
      browse,
      hasIndependentPage: !!page,
      blocked,
      readOnly,
      snapLive: lastLive,
      identityState: idInfo.state,
      missingFields,
      ...(lastBlockKey ? { lastBlockKey } : {})
    }
  }
  const open = (key: string) => {
    if (!page) {
      if (!host || host.isDestroyed()) throw Error('未找到百应主窗口')
      const current = openPage(host, front, rules, key, reason => {
        if (page === current) reset(reason)
      })
      page = current
    }
    return page
  }
  let navigation = 0
  // 单页应用的历史返回可能不触发 DOM 变化，重新核实当前文档，不能沿用旧确认。
  const refresh = () => {
    const token = navigation
    void source.getSnapshot().then(s => {
      if (!disposed && navigation === token && !front.isDestroyed() && s.url === front.getURL() && !s.missing.includes('rules')) browser.observe(s)
    }).catch(() => {})
  }
  const onNavigation = () => {
    navigation++
    if (lastLive || page || active || catalogKey) reset('百应页面已重新加载')
    browser.observe()
    bound = browser.attached()
    lastLive = false
    catalogKey = undefined
  }
  const onStartNavigation = (event: Electron.Event & { isMainFrame?: boolean; isSameDocument?: boolean }) => {
    if (event.isMainFrame === false || event.isSameDocument === true) return
    onNavigation()
  }
  const onNavigateInPage = (_event: Electron.Event, url: string, isMainFrame: boolean) => {
    if (!isMainFrame || disposed) return
    let sameLiveRoute = false
    try {
      sameLiveRoute = (!app.isPackaged && process.env['WZK_MOCK'] === '1')
        ? (url.startsWith('file:') && !/^#!?\//.test(new URL(url).hash))
        : isLiveControlUrl(url)
    } catch {
      sameLiveRoute = false
    }
    if (!sameLiveRoute) {
      onNavigation()
      return
    }
    refresh()
  }
  const off = [
    // 规则热更新、退回以后，已经开着的浏览副本和独立后台页也换；以后新开的用新规则
    source.onRules?.(next => {
      rules = next
      browser.setRules(next)
      void page?.bridge.setRules(next).catch(() => undefined)
    }) ?? (() => {}),
    engine.subscribe(state => {
      if (state.mode !== lastMode) {
        lastMode = state.mode
        if (state.mode === 'running') {
          blocked = false
          lastPopGuardAlertKey = undefined
          lastBlockKey = undefined
        } else interrupt('一键接管')
      }
      const manual = state.recent[0]
      if (manual?.status !== 'executing' || manual.reason.type !== 'manual' || manual.id === lastManual ||
          (manual.kind !== 'explain' && manual.kind !== 'explainPop')) return
      lastManual = manual.id
      manualCutoff = manual.createdAt - 1
      // 运营手动发的、已经开始打字的回复不掐：停在半路会把字留在回复框里，后面的回复就都发不出去；讲解排在它后面，晚一两秒
      if (!activeRecord || isOperatorReply(activeRecord)) return
      if (typing) yieldWanted = true
      else active?.abort(YIELD_TO_EXPLAIN)
    }),
    source.onSnapshot(snap => {
      const changed = sceneChanged(snap)
      lastSnap = snap
      browser.observe(snap)
      const key = liveKey(snap)
      if (lastLive && (changed || !snap.live || snap.offline || !snap.loggedIn || snap.page !== 'liveConsole')) {
        reset(snap.offline ? '直播工作页网络已断开' : '前台已下播、登录失效或场次变化')
      }
      lastLive = snap.live && !snap.offline && snap.loggedIn && snap.page === 'liveConsole'
      catalogKey = key
      if (key && canRead(snap)) seen.ingest(snap)
      else seen.clear()
      if (!readOnly && !blocked && key && !originalOnly() && !page && !disposed && engine.getState().mode === 'running') {
        try { open(key) } catch { reset('无法建立独立后台讲解页') }
      }
    }),
    source.onManualAction(action => {
      if (!overrideManual() && (action.kind === 'explain' || action.kind === 'explainPop' || action.kind === 'replyComment')) interrupt('运营在百应页面上操作了')
    })
  ]
  const execute: NonNullable<ExecutorOptions['backgroundAction']> = async (record, parent, run) => {
    const cancelled = { ok: false, verified: false, skipped: true, detail: '后台操作已取消，未补发' }
    const isAutoPop = record.kind === 'explainPop' && record.reason.type === 'keepExplain'
    const recordDiag = (
      snap: PageSnapshotEx | undefined,
      inputSent: boolean,
      readbackResult: 'none' | 'verified' | 'mismatch' | 'unchanged' | 'error',
      cancelReason?: string
    ) => {
      diags.push(buildSameSessionDiag({
        at: Date.now(),
        record,
        snap: snap ?? lastSnap,
        workState: work.state(),
        browse: browser.info(),
        inputSent,
        readbackResult,
        cancelReason
      }))
    }
    const blockWithGuard = (snap: PageSnapshotEx | undefined, fallbackKey: string, fallbackMessage: string): ExecResult => {
      const verdict = describeGuard(snap)
      const blockKey = verdict?.blockKey ?? fallbackKey
      const message = verdict?.actionMessage ?? fallbackMessage
      lastBlockKey = blockKey
      recordDiag(snap, false, 'none', blockKey)
      // 停止刷新的告警由主进程统一发，这里不重复
      if (blockKey !== 'guard:blocked' && blockKey !== 'guard:readOnly' && blockKey !== STALLED_KEY) {
        if (!isAutoPop || lastPopGuardAlertKey !== blockKey) {
          engine.raiseAlert({ code: 'backgroundUnavailable', message })
        }
        if (isAutoPop) lastPopGuardAlertKey = blockKey
      }
      return { ...cancelled, detail: message, guardBlockKey: blockKey }
    }
    if (blocked || readOnly) return blockWithGuard(lastSnap, blocked ? 'guard:blocked' : 'guard:readOnly', cancelled.detail)
    if (!browser.allowed()) return blockWithGuard(lastSnap, 'browse:checking', '请先核实浏览页与原页同场，未执行')
    const reply = record.kind === 'replyComment'
    if (!reply && record.kind !== 'explain' && record.kind !== 'explainPop') {
      recordDiag(lastSnap, false, 'none', 'unsupportedKind')
      return { ...cancelled, detail: '后台无法安全核对改价或发放，请在百应手动操作' }
    }
    // 运营后来才点确认的卡片、后来才轮到的回复，按那时候算，不能因为卡片出得早就悄悄作废
    const since = reply || record.level === 'confirm' ? record.statusAt : record.createdAt
    if (disposed || parent.aborted || since <= cutoff || (since <= manualCutoff && !isOperatorReply(record))) {
      recordDiag(lastSnap, false, 'none', disposed ? 'disposed' : parent.aborted ? 'aborted' : 'staleBeforeCutoff')
      return cancelled
    }
    if (stalled()) return blockWithGuard(lastSnap, STALLED_KEY, '百应原页没有在刷新，没有操作')
    const before = engine.getState().currentExplain
    const previous = before?.productId && record.kind === 'explain' && before.cartIndex !== record.cartIndex
      ? seen.rows().find(r => r.cartIndex === before.cartIndex && r.productId === before.productId && r.title === before.title)
      : undefined
    const controller = new AbortController()
    active = controller
    activeRecord = record
    const signal = AbortSignal.any([controller.signal, parent])
    let inputSent = false
    let currentSnap: PageSnapshotEx | undefined = lastSnap
    try {
      let snap = await source.getSnapshot()
      currentSnap = snap
      if (signal.aborted) {
        recordDiag(snap, false, 'none', 'aborted')
        return cancelled
      }
      const key = liveKey(snap)
      if (!snap.live || snap.offline || !snap.loggedIn || snap.page !== 'liveConsole' || sceneChanged(snap)) throw Error('直播工作页登录、网络或场次已变化')
      const useWork = !key || originalOnly()
      const catalogRows = catalog.rows()
      const target = (useWork ? catalogRows : seen.rows()).find(r => r.cartIndex === record.cartIndex)
      const row = target ?? catalogRows.find(r => r.cartIndex === record.cartIndex)
      const previousExplain = useWork && before && record.kind === 'explain'
        ? (catalogRows.find(r =>
            r.cartIndex === before.cartIndex &&
            (!before.productId || r.productId === before.productId) &&
            (!before.title || r.title === before.title)
          ) ?? {
            cartIndex: before.cartIndex,
            ...(before.productId ? { productId: before.productId } : {}),
            title: before.title ?? ''
          })
        : undefined
      let lease: (() => boolean) | undefined
      if (useWork) {
        if (page || !work.allowed()) {
          return blockWithGuard(snap, 'work:visible:missing', hiddenHint)
        }
        original = true
        lease = await work.lease()
      }
      const current = useWork ? undefined : open(key!)
      const until = Date.now() + 4500
      while (current && current.watch.getStatus() === 'unknown' && Date.now() < until && !signal.aborted) await sleep(50)
      if (signal.aborted) {
        recordDiag(snap, false, 'none', 'aborted')
        return cancelled
      }
      const check = () => {
        if (signal.aborted || blocked || !browser.allowed() || engine.getState().mode !== 'running') {
          throw new PageNotReadyError('后台工作页尚未就绪')
        }
        if (lease) {
          if (!lease()) throw new PageNotReadyError('后台工作页尚未就绪')
        } else if (!current || page !== current || current.watch.getStatus() !== 'ok') {
          if (current && page === current && current.watch.getStatus() === 'stalled') throw Error('后台讲解页停止刷新')
          throw new PageNotReadyError('独立后台页还在加载，没有就绪')
        }
      }
      check()
      lastPopGuardAlertKey = undefined
      lastBlockKey = undefined
      const back = current?.bridge ?? source
      const markInput = () => { inputSent = true }
      if (reply) {
        const verify = async () => {
          await browser.recheck()
          const a = await source.getSnapshot()
          const b = useWork ? a : await back.getSnapshot()
          check()
          if (!a.live || !a.loggedIn || a.offline || a.page !== 'liveConsole' || a.url !== snap.url ||
              identityChanged(snap, a) || (!useWork && sessionKey(b) !== key)) throw Error('直播场次变化，已停止回复')
          if (!useWork) {
            const draft = await source.readInput(COMMENT_INPUT)
            if (!draft.found || draft.value || draft.focused) throw Error('前台回复框正在使用或无法核对，未自动回复')
          }
          check()
        }
        await verify()
        const locate = () => back.locate({ type: 'input', key: COMMENT_INPUT, passive: true })
        let entered = false
        let gone = false
        /** 字发走以后已经读过一遍评论列表 */
        let looked = false
        let over = false
        const replyResult = await run({
          getSnapshot: back.getSnapshot, locate,
          leaveMouse: () => { check(); back.leaveMouse?.() },
          readComments: async () => {
            // 已经有了第一次的结果、正在接着看：页面不刷新时看到的是旧列表，不能据此说没发出去。独立后台页一停就关掉了，本来就读不到
            if (over && !current && stalled()) throw new PageNotReadyError('百应页面没有在刷新')
            const comments = await back.readComments()
            looked = gone
            return comments
          },
          watchTips: back.watchTips,
          readInput: async (key) => {
            // 字已经发走，看了一遍列表还没出现，剩下的只是等：运营点的讲解先走
            if (looked && yieldWanted) controller.abort(YIELD_TO_EXPLAIN)
            const box = await back.readInput(key)
            if (entered && key === COMMENT_INPUT && box.found && !box.value) gone = true
            return box
          },
          clickAt: (rect, s) => back.clickAt(rect, s, async () => {
            await verify()
            const hit = await locate()
            check()
            if (hit.found && !hit.visible && hit.hidden === 'covered') {
              throw coveredAtLast(hit.blockerKind, '评论回复框')
            }
            assertDrawn(hit)
            if (!hit.visible || !hit.rect || hit.rect.x !== rect.x || hit.rect.y !== rect.y ||
                hit.rect.width !== rect.width || hit.rect.height !== rect.height) throw new ButtonMovedError('评论回复框的位置有变化')
            markInput()
          }),
          verifyReplyInput: verify,
          insertText: (text, s) => { check(); typing = true; markInput(); return back.insertText(text, s) },
          pressEnter: async (s, recheck) => {
            await back.pressEnter(s, async () => {
              await verify()
              if (recheck) await recheck()
              check()
              markInput()
            })
            entered = true
          },
          pressKey: (key, n, s, recheck) => {
            check()
            return back.pressKey(key, n, s, async () => {
              await recheck?.()
              check()
              markInput()
            })
          }
        }, signal)
        over = true
        const reason = replyResult.ok ? undefined : replyResult.replyBlocked ? 'replyBlocked' : 'replyFailed'
        recordDiag(snap, inputSent, replyResult.ok && replyResult.verified ? 'verified' : replyResult.ok ? 'mismatch' : inputSent ? 'unchanged' : 'none', reason)
        return replyResult
      }
      if (useWork && !canRead(snap)) {
        const first = snap
        snap = await settleExplain(async () => {
          check()
          const s = await source.getSnapshot()
          check()
          const fault = workPageFault(first, s)
          if (fault) throw Error(fault)
          return s
        }, s => !canRead(s))(signal)
        currentSnap = snap
        if (!canRead(snap)) throw new PageNotReadyError(unreadableHint(snap) + '，没有点')
      }
      const result = await run(
        useWork
          ? originalExplain(source, snap, record, row, check, browser.recheck, markInput, {
              previousExplain,
              catalogRows,
              overrideManualWhileRunning: overrideManual
            })
          : pairedBridge(source, back, key!, record, row, check, snap, previous, markInput, overrideManual),
        signal
      )
      if (signal.aborted) {
        recordDiag(snap, inputSent, 'none', 'aborted')
        return cancelled
      }
      recordDiag(snap, inputSent, result.ok && result.verified ? 'verified' : result.ok ? 'mismatch' : inputSent ? 'unchanged' : 'none', result.ok ? undefined : result.skipped ? 'skipped' : 'execFailed')
      if (result.ok) notReadyPops = 0
      if (!result.ok && !result.skipped) {
        const reason = result.detail || '后台讲解未能确认结果'
        if (!overrideManual() || isFatalBackgroundReason(reason)) {
          reset(reason)
        } else if (record.kind === 'explainPop' && isTargetNotExplainingReason(reason)) {
          return { ...result, skipped: true }
        }
      }
      return result
    } catch (e) {
      recordDiag(currentSnap, inputSent, 'error', signal.aborted ? 'aborted' : 'exception')
      if (!signal.aborted) {
        const reason = e instanceof Error ? e.message : '后台讲解不可用'
        if (!overrideManual() || isFatalBackgroundReason(reason)) {
          reset(reason)
          return cancelled
        }
        if (record.kind === 'explainPop' && isTargetNotExplainingReason(reason)) {
          return { ok: false, verified: false, skipped: true, detail: reason }
        }
        if (e instanceof PageNotReadyError && !inputSent) {
          if (record.kind !== 'explainPop') return { ok: false, verified: false, pageBusy: true, detail: reason }
          return { ok: false, verified: false, ...(++notReadyPops <= NOT_READY_SKIP_LIMIT ? { skipped: true } : {}), detail: reason }
        }
        return { ok: false, verified: false, detail: reason }
      }
      return cancelled
    } finally {
      original = false
      active = undefined
      activeRecord = undefined
      typing = false
      yieldWanted = false
    }
  }
  function dispose() {
    if (disposed) return
    disposed = true
    browser.dispose()
    work.dispose()
    host?.removeListener('closed', dispose)
    front.off('did-start-navigation', onStartNavigation)
    front.off('did-navigate-in-page', onNavigateInPage)
    front.off('did-stop-loading', refresh)
    front.off('destroyed', dispose)
    if (!front.isDestroyed()) front.ipc.removeListener(PAGE_EVENTS_EX.explainIntent, onExplainIntent)
    off.forEach(unsubscribe => unsubscribe())
    reset()
  }
  front.on('did-start-navigation', onStartNavigation)
  front.on('did-navigate-in-page', onNavigateInPage)
  front.on('did-stop-loading', refresh)
  front.ipc.on(PAGE_EVENTS_EX.explainIntent, onExplainIntent)
  front.once('destroyed', dispose)
  host?.once('closed', dispose)
  return {
    execute, dispose,
    work, originalOnly, describeGuard, whyNotAct, getState,
    diagnostics: diags.recent,
    ready: () => browser.allowed() && !blocked && !disposed && !stalled() && (!engine.getState().pausedAt || engine.getState().mode === 'running' || engine.getState().pausedBy === 'startup'),
    reader(key: string) {
      if (disposed || blocked || catalogKey !== key || active) throw Error('正在等待同场后台页')
      return open(key).bridge
    },
    current: (bridge: PageBridgeEx) => page?.bridge === bridge,
    onNavigation: (fn: () => void) => {
      const listener = (event: Electron.Event & { isMainFrame?: boolean; isSameDocument?: boolean }) => {
        if (event.isMainFrame === false || event.isSameDocument === true) return
        fn()
      }
      front.on('did-start-navigation', listener)
      return () => { front.off('did-start-navigation', listener) }
    }
  }
}
