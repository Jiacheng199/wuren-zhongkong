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
  let lastLiveStartedAt: number | undefined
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

    // 开播时间 = 现在 − 页面上显示的已开播时长。时长按秒跳，差 5 秒以内不重复上报
    let liveStartedAt = lastLiveStartedAt
    if (!snap.live) liveStartedAt = undefined
    else if (snap.liveElapsedSec !== undefined) {
      const computed = snap.at - snap.liveElapsedSec * 1000
      if (lastLiveStartedAt === undefined || Math.abs(computed - lastLiveStartedAt) > 5000) liveStartedAt = computed
    }

    const key = JSON.stringify([snap.onlineCount, currentExplain, liveStartedAt])
    if (key === lastReported) return
    lastReported = key
    lastLiveStartedAt = liveStartedAt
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
