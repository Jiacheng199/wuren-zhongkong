/**
 * 开播自检（J 路）。检查逻辑在 ./checks（纯函数），这里负责取数据、关掉找不到元素的功能、告警、写操作日志。
 *
 * 集成时在 src/main/index.ts 里（installPage 之后，能拿到页面桥）：
 *
 *   import { createSelfCheck, registerSelfCheckIpc, asrStatusFromEnv } from './selfcheck'
 *   const selfCheck = createSelfCheck({
 *     engine, logStore,
 *     getConfig: () => config.get(),
 *     getSnapshot: () => bridge.getSnapshot(),
 *     getAsrStatus: () => asrStatusFromEnv(process.env, voice !== null),
 *     getHotkeyStatus: () => hotkeySelfCheck(hotkeys.getState()),
 *     getRuleKeys: () => Object.keys(当前下发的 PageRules.rules),
 *     getPageWindow: () => pageWindowState(),
 *     testAsr: voice?.testConnection   // 语音模块提供后再接；不接就不连识别服务
 *     onReport: (report) => broadcast(SELF_CHECK_IPC.changed, report)
 *   })
 *   registerSelfCheckIpc(ipcMain, selfCheck)
 *   // 配置一变就会 engine.setConfig(next)：要改成 engine.setConfig(selfCheck.withDisabled(next))，
 *   // 否则自检关掉的功能会被配置的档位重新打开
 */
import type { PageSnapshot } from '@shared/adapter'
import type { Engine, LogStore } from '@shared/engine'
import type { SessionProductsView } from '@shared/productCatalog'
import type { CartReadStatus, PageWindowState, SessionConfig } from '@shared/types'
import { FEATURE_NAMES, applyDisabled, runChecks } from './checks'
import { SELF_CHECK_IPC, type AsrStatus, type AsrTestResult, type HotkeyStatus, type LeveledFeature, type SelfCheckReport } from './types'

export * from './checks'
export * from './types'

export interface SelfCheckTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface SelfCheckOptions {
  engine: Pick<Engine, 'getState' | 'setConfig' | 'raiseAlert' | 'clearAlert'>
  getConfig: () => SessionConfig
  getSnapshot: () => Promise<PageSnapshot>
  getAsrStatus: () => AsrStatus
  getHotkeyStatus: () => HotkeyStatus
  /** 现在下发给页面的规则里有哪些 key，见 SelfCheckInput.ruleKeys。不传 = 按规则都写了算 */
  getRuleKeys?: () => readonly string[]
  /** 百应页面在哪、还在不在刷新。不传 = 嵌在主窗口左边 */
  getPageWindow?: () => PageWindowState
  /** 本场商品挂上了哪些产品信息，见 SelfCheckInput.sessionProducts */
  getSessionProducts?: () => SessionProductsView
  /** 页面商品列表读全了没有 */
  getCartRead?: () => CartReadStatus | undefined
  /**
   * 语音识别连接测试（可选，由语音模块提供）。只在运营点“开播自检”时调一次，语音识别配置好了才调。
   * 约定：没开播、识别没连着时，连一下、确认连上就断开，不上传音频；已经连着（直播中）就直接报现状，不另开连接。
   * signal 中止（超时）时必须马上断开。不传 = 不测，自检不连语音识别服务、不产生计费。
   */
  testAsr?: (signal: AbortSignal) => Promise<AsrTestResult>
  /** 连接测试最多等多久，毫秒。默认 8000 */
  asrTestTimeoutMs?: number
  logStore?: Pick<LogStore, 'append'>
  now?: () => number
  timers?: SelfCheckTimers
  /** 读页面最多等多久，毫秒。默认 5000 */
  snapshotTimeoutMs?: number
  onReport?: (report: SelfCheckReport) => void
}

export interface SelfCheck {
  /** 跑一次自检。正在跑时再调，返回同一次的结果。不会抛错 */
  run(): Promise<SelfCheckReport>
  last(): SelfCheckReport | null
  /** 把自检关掉的功能叠到配置上（档位设成 off）。配置变了交给引擎之前要过一遍 */
  withDisabled(config: SessionConfig): SessionConfig
}

const defaultTimers: SelfCheckTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

/** 自检关掉功能的告警单独一条：页面读取也会提、会收 elementMissing（见 executor/wire.ts），两边不互相清掉 */
const ALERT_KEY = 'selfCheck'

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** 语音识别有没有配置：和 src/main/voice/app.ts 选识别服务的规则一致 */
export function asrStatusFromEnv(env: Record<string, string | undefined>, voiceStarted = true): AsrStatus {
  if (!env['WZK_VOICE_REPLAY'] && !env['DASHSCOPE_API_KEY']) return { configured: false, detail: '还没填语音服务的密钥，到“开播配置 → 这台电脑”里填' }
  if (!voiceStarted) return { configured: false, detail: '语音模块没有启动（见告警里的原因）' }
  return { configured: true }
}

/** 写进操作日志的一句话 */
export function reportSummary(report: SelfCheckReport): string {
  const { fail, warn } = report.counts
  const offs = (Object.keys(report.disabled) as LeveledFeature[]).map((f) => FEATURE_NAMES[f])
  const parts = [fail ? `${fail} 项不通过` : '', warn ? `${warn} 项要注意` : '', offs.length ? `已关闭${offs.join('、')}` : ''].filter(Boolean)
  return `开播自检：${parts.length ? parts.join('，') : '全部通过'}`
}

/** 写进操作日志的详情：每个有问题的项一行 */
export function reportDetail(report: SelfCheckReport): string {
  return report.items
    .filter((i) => i.status === 'fail' || i.status === 'warn' || i.status === 'skip')
    .map((i) => `【${i.title}】${i.summary}${i.details.length ? `：${i.details.join('；')}` : ''}`)
    .join('\n')
}

export function createSelfCheck(options: SelfCheckOptions): SelfCheck {
  const now = options.now ?? Date.now
  const timers = options.timers ?? defaultTimers
  const timeoutMs = options.snapshotTimeoutMs ?? 5000
  const asrTimeoutMs = options.asrTestTimeoutMs ?? 8000
  let lastReport: SelfCheckReport | null = null
  let disabled: Partial<Record<LeveledFeature, string>> = {}
  let inFlight: Promise<SelfCheckReport> | null = null

  const withDisabled = (config: SessionConfig): SessionConfig =>
    Object.keys(disabled).length ? { ...config, levels: applyDisabled(config.levels, disabled) } : config

  const readSnapshot = (): Promise<{ snapshot?: PageSnapshot; error?: string }> =>
    new Promise((resolve) => {
      let done = false
      const finish = (v: { snapshot?: PageSnapshot; error?: string }): void => {
        if (done) return
        done = true
        timers.clearTimeout(handle)
        resolve(v)
      }
      const handle = timers.setTimeout(() => finish({ error: `等了 ${Math.round(timeoutMs / 1000)} 秒页面没有回应` }), timeoutMs)
      try {
        options.getSnapshot().then(
          (snapshot) => finish({ snapshot }),
          (err: unknown) => finish({ error: errorText(err) })
        )
      } catch (err) {
        finish({ error: errorText(err) })
      }
    })

  /** 跑一次语音识别连接测试；超时就中止（测试方要随之断开），出错算没通过 */
  const runAsrTest = (test: NonNullable<SelfCheckOptions['testAsr']>): Promise<AsrTestResult> =>
    new Promise((resolve) => {
      const controller = new AbortController()
      let done = false
      const finish = (v: AsrTestResult): void => {
        if (done) return
        done = true
        timers.clearTimeout(handle)
        resolve(v)
      }
      const handle = timers.setTimeout(() => {
        controller.abort()
        finish({ ok: false, detail: `等了 ${Math.round(asrTimeoutMs / 1000)} 秒没连上，已放弃并断开` })
      }, asrTimeoutMs)
      try {
        test(controller.signal).then(finish, (err: unknown) => finish({ ok: false, detail: errorText(err) }))
      } catch (err) {
        finish({ ok: false, detail: errorText(err) })
      }
    })

  const safe = <T>(fn: () => T, fallback: (err: unknown) => T): T => {
    try {
      return fn()
    } catch (err) {
      return fallback(err)
    }
  }

  const doRun = async (): Promise<SelfCheckReport> => {
    const asr = safe(options.getAsrStatus, (err): AsrStatus => ({ configured: false, detail: `读不到语音识别的状态：${errorText(err)}` }))
    // 读页面和语音连接测试同时做；没配置好就不测，不连服务
    const [{ snapshot, error }, asrTest] = await Promise.all([readSnapshot(), asr.configured && options.testAsr ? runAsrTest(options.testAsr) : Promise.resolve(undefined)])
    const config = options.getConfig()
    const ruleKeys = options.getRuleKeys ? safe(options.getRuleKeys, () => undefined) : undefined
    const pageWindow = options.getPageWindow ? safe(options.getPageWindow, () => undefined) : undefined
    const sessionProducts = options.getSessionProducts ? safe(options.getSessionProducts, () => undefined) : undefined
    const cartRead = options.getCartRead ? safe(options.getCartRead, () => undefined) : undefined
    const report = runChecks({
      now: now(),
      ...(snapshot ? { snapshot } : {}),
      ...(error ? { snapshotError: error } : {}),
      config,
      engine: options.engine.getState(),
      asr,
      hotkey: safe(options.getHotkeyStatus, () => ({ key: '一键接管快捷键', registered: false })),
      ...(ruleKeys ? { ruleKeys } : {}),
      ...(pageWindow ? { pageWindow } : {}),
      ...(sessionProducts ? { sessionProducts } : {}),
      ...(cartRead ? { cartRead } : {}),
      ...(asrTest ? { asrTest } : {})
    })

    // 找不到元素的功能关掉（档位设成 off），其余照常；这次找到了就按配置恢复
    const before = JSON.stringify(disabled)
    disabled = report.disabled
    const changed = before !== JSON.stringify(disabled)
    // 每次都重新交给引擎：防止中途配置变化把关掉的功能又打开
    if (changed || Object.keys(disabled).length) options.engine.setConfig(withDisabled(config))
    const offs = (Object.keys(disabled) as LeveledFeature[]).map((f) => `${FEATURE_NAMES[f]}（${disabled[f]}）`)
    if (offs.length) {
      if (changed) options.engine.raiseAlert({ code: 'elementMissing', feature: 'F0', key: ALERT_KEY, message: `开播自检：页面上找不到需要的元素，已关闭${offs.join('、')}，其余功能照常。请在中控台手动操作这些功能；页面正常后再点一次“开播自检”会重新打开` })
    } else if (before !== '{}') {
      options.engine.clearAlert('elementMissing', ALERT_KEY)
    }

    try {
      options.logStore?.append({ at: report.at, feature: 'F0', kind: 'selfCheck', summary: reportSummary(report), detail: reportDetail(report) })
    } catch {
      // 日志写不进去不影响自检结果（日志模块自己会告警）
    }
    lastReport = report
    try {
      options.onReport?.(report)
    } catch {
      // 广播失败（窗口关了）不影响结果
    }
    return report
  }

  return {
    run() {
      if (!inFlight) {
        inFlight = doRun().finally(() => {
          inFlight = null
        })
      }
      return inFlight
    },
    last: () => lastReport,
    withDisabled
  }
}

/** ipcMain 的最小形状，免得这里依赖 electron */
export interface IpcHandleLike {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void
}

export function registerSelfCheckIpc(ipc: IpcHandleLike, selfCheck: SelfCheck): void {
  ipc.handle(SELF_CHECK_IPC.run, () => selfCheck.run())
  ipc.handle(SELF_CHECK_IPC.last, () => selfCheck.last())
}
