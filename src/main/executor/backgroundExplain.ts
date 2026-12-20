import { app, BaseWindow, WebContentsView, type WebContents } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Engine } from '@shared/engine'
import type { PageRules } from '@shared/adapter'
import { PAGE_EVENTS_EX } from '../../preload/page/protocol'
import { createPageBridge, type PageBridgeEx } from './bridge'
import { createCartCatalog } from './cartCatalog'
import type { ExecutorOptions } from './executor'
import { liveKey, pairedBridge } from './pairedExplain'
import { createRenderWatch } from './renderWatch'

/** 同一主窗最底层的离屏视图。未挂载时视口是 0，不可用隐藏标签代替。 */
function openPage(host: BaseWindow, front: WebContents, rules: PageRules, key: string, lost: (reason: string) => void) {
  const url = new URL(front.getURL())
  if (process.env['WZK_MOCK'] === '1') {
    if (url.protocol !== 'file:' || url.pathname !== pathToFileURL(join(__dirname, '../../mock/zhongkong/index.html')).pathname) throw Error('非联调页面')
  } else if (url.href !== 'https://buyin.jinritemai.com/dashboard/live/control') throw Error('无法核实直播中控台网址')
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
    if (liveKey(snap) !== key) lost('后台讲解页已下播、登录失效或场次变化')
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

export function installBackgroundExplain(front: WebContents, source: PageBridgeEx, rules: PageRules, engine: Engine, readOnly = false) {
  // 开发验证开关，未核实真实同场标识前安装版不启用。
  const explain = !readOnly && process.env['WZK_BACKGROUND_EXPLAIN'] === '1' && !app.isPackaged
  if (!front.ipc || !BaseWindow) return
  const host = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v instanceof WebContentsView && v.webContents === front))
  let page: ReturnType<typeof openPage> | undefined
  const catalog = createCartCatalog()
  let catalogKey: string | undefined
  let active: AbortController | undefined
  let cutoff = -Infinity
  let lastManual: string | undefined
  let disposed = false
  const interrupt = () => {
    cutoff = Date.now()
    active?.abort()
  }
  const reset = (reason?: string) => {
    const old = page
    page = undefined
    interrupt()
    catalog.clear()
    if (explain || !reason) catalogKey = undefined
    old?.close()
    if (!explain || !reason || disposed) return
    if (engine.getState().mode === 'running') engine.takeover('pageSummoned')
    engine.stopKeepExplain()
    engine.raiseAlert({ code: 'pageActionFailed', feature: 'F2', message: reason + '，已暂停。请核对百应后手动恢复' })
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
  const onNavigation = () => {
    if (page || active || catalogKey) reset('百应页面已重新加载')
    catalogKey = undefined
  }
  const off = [
    explain ? engine.subscribe(state => {
      const manual = state.recent[0]
      if (manual?.status !== 'executing' || manual.reason.type !== 'manual' || manual.id === lastManual ||
          (manual.kind !== 'explain' && manual.kind !== 'explainPop')) return
      lastManual = manual.id
      cutoff = Math.max(cutoff, manual.createdAt - 1)
      active?.abort()
    }) : () => {},
    source.onSnapshot(snap => {
      const key = liveKey(snap)
      if (catalogKey && catalogKey !== key) reset('前台已下播、登录失效或场次变化')
      if (!key || disposed) { catalogKey = undefined; return }
      catalogKey = key
      if (explain) catalog.ingest(snap)
      if (explain && !page && engine.getState().mode === 'running') {
        try { open(key) } catch { reset('无法建立独立后台讲解页') }
      }
    }),
    source.onManualAction(action => {
      if (action.kind === 'explain' || action.kind === 'explainPop') interrupt()
    })
  ]
  const execute: NonNullable<ExecutorOptions['backgroundExplain']> = async (record, parent, run) => {
    const cancelled = { ok: false, verified: false, skipped: true, detail: '讲解已取消，未补发' }
    if (disposed || parent.aborted || record.createdAt <= cutoff) return cancelled
    const controller = new AbortController()
    active = controller
    const signal = AbortSignal.any([controller.signal, parent])
    try {
      const snap = await source.getSnapshot()
      if (signal.aborted) return cancelled
      const key = liveKey(snap)
      if (!key || (catalogKey && key !== catalogKey)) throw Error('无法核实账号、店铺或直播场次，未执行后台讲解')
      catalogKey = key
      catalog.ingest(snap)
      const row = catalog.rows().find(r => r.cartIndex === record.cartIndex)
      const current = open(key)
      const until = Date.now() + 4500
      while (current.watch.getStatus() === 'unknown' && Date.now() < until && !signal.aborted) await sleep(50)
      if (signal.aborted) return cancelled
      const check = () => {
        if (signal.aborted || page !== current || current.watch.getStatus() !== 'ok' || engine.getState().mode !== 'running') throw Error('后台讲解页尚未就绪')
      }
      check()
      const result = await run(pairedBridge(source, current.bridge, key, record, row, check, snap), signal)
      if (signal.aborted) return cancelled
      if (!result.ok && !result.skipped) reset('后台讲解未能确认结果')
      return result
    } catch (e) {
      if (!signal.aborted) reset(e instanceof Error ? e.message : '后台讲解不可用')
      return cancelled
    } finally {
      active = undefined
    }
  }
  function dispose() {
    if (disposed) return
    disposed = true
    host?.removeListener('closed', dispose)
    front.off('did-start-loading', onNavigation)
    front.off('destroyed', dispose)
    if (!front.isDestroyed()) front.ipc.removeListener(PAGE_EVENTS_EX.explainIntent, interrupt)
    off.forEach(unsubscribe => unsubscribe())
    reset()
  }
  front.on('did-start-loading', onNavigation)
  front.ipc.on(PAGE_EVENTS_EX.explainIntent, interrupt)
  front.once('destroyed', dispose)
  host?.once('closed', dispose)
  return {
    execute: explain ? execute : undefined, dispose,
    reader(key: string) {
      if (disposed || catalogKey !== key || active) throw Error('正在等待同场后台页')
      return open(key).bridge
    },
    current: (bridge: PageBridgeEx) => page?.bridge === bridge,
    onNavigation: (fn: () => void) => {
      front.on('did-start-loading', fn)
      return () => { front.off('did-start-loading', fn) }
    }
  }
}
