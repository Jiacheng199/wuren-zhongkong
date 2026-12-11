/**
 * 接线：把页面桥上报的东西转给引擎。src/main/index.ts 归集成会话管，这里只提供函数。
 *
 * 集成时在 src/main/index.ts 里（createMainWindow 之后）加：
 *
 *   import { installPageAdapter, MOCK_RULES, BAIYING_RULES_DRAFT } from './executor'
 *   const adapter = installPageAdapter({
 *     webContents: main.page.webContents,
 *     engine,
 *     rules: process.env['WZK_MOCK'] === '1' ? MOCK_RULES : BAIYING_RULES_DRAFT
 *   })
 *   // 规则以后从配置 / 远程下发时：adapter.bridge.setRules(newRules)
 *   // 评论助手（L 路）：adapter.bridge.onComment(...)
 *   // 开播自检（J 路）：adapter.bridge.getSnapshot() 看 loggedIn / missing
 */
import type { PageRules } from '@shared/adapter'
import type { Engine } from '@shared/engine'
import type { ManualActionPayload, PageSnapshotEx } from '../../preload/page/protocol'
import { createPageBridge, type PageBridgeEx, type PageWebContents } from './bridge'
import { createExecutor, type ExecutorOptions } from './executor'

export type EnginePort = Pick<Engine, 'reportPage' | 'noteManualAction' | 'raiseAlert' | 'clearAlert'>

const MISSING_NAMES: Record<string, string> = {
  rules: '页面规则',
  cart: '购物车列表',
  'cart.index': '购物车里的商品序号',
  'cart.editPrice': '商品的改价入口',
  luckyBag: '福袋列表',
  'luckyBag.name': '福袋名称',
  coupon: '优惠券列表',
  'coupon.name': '优惠券名称',
  onlineCount: '在线人数',
  comments: '评论列表'
}

/** 页面上的时长按秒跳，同一场直播每次估出来的开播时间会有不到 1 秒的抖动；差在这个范围内不算变化 */
const LIVE_JITTER_MS = 2000
/** 估计比原来晚了这么多、并且页面上的时长倒退了，才算“新的一场” */
const NEW_SESSION_MS = 3 * 60 * 1000

/**
 * 从页面读数推算开播时间。每次读数给出一个估计：读到的时刻 − 页面上显示的已开播时长。
 *
 * 页面上的时长显示会滞后（窗口不可见时定时器被降频、页面卡顿、平台自己的计时停住），
 * 滞后只会让估计偏晚，不会偏早。所以同一场直播里只取最早的一次估计，偏晚的一律不理——
 * 否则开播时间往后一跳，下游会当成新的一场直播：脚本重新触发、单场发放次数清零。
 *
 * 只有这些情况才换开播时间：
 * - 页面先变成“没开播”，再开播；
 * - 新估计比原来早了 2 秒以上（之前那次读数是滞后的，这次更准）；
 * - 新估计比原来晚了 3 分钟以上，并且页面上的时长比上次读到的小（计时从头开始了 = 新的一场）。
 */
export function createLiveClock(): { update(snap: Pick<PageSnapshotEx, 'at' | 'live' | 'liveElapsedSec'>): number | undefined } {
  let startedAt: number | undefined
  let lastElapsedSec: number | undefined
  return {
    update(snap) {
      if (!snap.live) {
        startedAt = undefined
        lastElapsedSec = undefined
        return undefined
      }
      const elapsed = snap.liveElapsedSec
      if (elapsed === undefined) return startedAt
      const estimate = snap.at - elapsed * 1000
      const wentBack = lastElapsedSec !== undefined && elapsed < lastElapsedSec
      if (startedAt === undefined) startedAt = estimate
      else if (estimate < startedAt - LIVE_JITTER_MS) startedAt = estimate
      else if (estimate > startedAt + NEW_SESSION_MS && wentBack) startedAt = estimate
      lastElapsedSec = elapsed
      return startedAt
    }
  }
}

export interface ConnectOptions {
  /** 登录失效、元素找不到时要不要由这里发告警（开播自检接手后可以关掉）。默认开 */
  alerts?: boolean
}

/**
 * 页面状态 → engine.reportPage；运营手动点击 → engine.noteManualAction；
 * 登录失效 / 必需元素找不到 → engine.raiseAlert（恢复后 clearAlert）。
 * 返回取消接线的函数。
 */
export function connectPageToEngine(bridge: Pick<PageBridgeEx, 'onSnapshot' | 'onManualAction'>, engine: EnginePort, options: ConnectOptions = {}): () => void {
  const alerts = options.alerts ?? true
  let lastReported = ''
  const liveClock = createLiveClock()
  let loginAlert = false
  let missingAlert = ''

  const onSnapshot = (snap: PageSnapshotEx): void => {
    if (alerts) {
      const expired = snap.page === 'login' || !snap.loggedIn
      if (expired && !loginAlert) engine.raiseAlert({ code: 'loginExpired', message: '百应登录已失效，请在左边的页面里重新登录', feature: 'F5' })
      if (!expired && loginAlert) engine.clearAlert('loginExpired')
      loginAlert = expired

      const missing = snap.page === 'liveConsole' ? snap.missing : []
      const key = missing.join(',')
      if (key !== missingAlert) {
        if (key) engine.raiseAlert({ code: 'elementMissing', message: `在中控台页面上找不到：${missing.map((m) => MISSING_NAMES[m] ?? m).join('、')}。相关的自动操作不要用，可能是平台改版了` })
        else engine.clearAlert('elementMissing')
        missingAlert = key
      }
    }

    if (snap.page !== 'liveConsole') return
    const item = snap.currentExplainCartIndex === undefined ? undefined : snap.cart.find((c) => c.cartIndex === snap.currentExplainCartIndex)
    const currentExplain = item ? { cartIndex: item.cartIndex, title: item.title, ...(item.productId ? { productId: item.productId } : {}) } : undefined

    const liveStartedAt = liveClock.update(snap)

    const key = JSON.stringify([snap.onlineCount, currentExplain, liveStartedAt])
    if (key === lastReported) return
    lastReported = key
    // 明确写出 undefined：没有人在讲解 / 没开播时，要把引擎里的旧值清掉
    engine.reportPage({ onlineCount: snap.onlineCount, currentExplain, liveStartedAt })
  }

  const onManual = (action: ManualActionPayload): void => engine.noteManualAction(action.kind)

  const off = [bridge.onSnapshot(onSnapshot), bridge.onManualAction(onManual)]
  return () => off.forEach((f) => f())
}

export interface InstallOptions {
  webContents: PageWebContents
  engine: EnginePort & Pick<Engine, 'setExecutor'>
  rules: PageRules
  executor?: Omit<ExecutorOptions, 'bridge'>
  connect?: ConnectOptions
}

/** 一步到位：建页面桥、下发规则、建执行器并交给引擎、把页面上报接到引擎 */
export function installPageAdapter(options: InstallOptions): { bridge: PageBridgeEx; dispose(): void } {
  const bridge = createPageBridge(options.webContents, {
    rules: options.rules,
    onRuleErrors: (errors) => options.engine.raiseAlert({ code: 'other', message: `页面规则有 ${errors.length} 处写错了，已忽略：${errors.slice(0, 3).join('；')}` })
  })
  options.engine.setExecutor(createExecutor({ ...options.executor, bridge }))
  const disconnect = connectPageToEngine(bridge, options.engine, options.connect)
  // 页面可能已经加载完了（ready 早就发过）：主动下发一次规则。页面还没准备好时会超时，等它 ready 后自动重发
  void bridge.setRules(options.rules).catch(() => undefined)
  return {
    bridge,
    dispose() {
      disconnect()
      bridge.dispose()
    }
  }
}
