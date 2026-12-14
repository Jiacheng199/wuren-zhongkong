/**
 * 控制台的数据来源：正式运行时读 window.wzk + 引擎状态；网址带 ?demo=1 时用演示模式的假状态。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { WzkApi } from '@shared/ipc'
import type { AppSettingsStatus, CartReadStatus, EngineState, LogEntry, PageWindowState } from '@shared/types'
import { useEngineState } from '../useEngineState'
import { createDemo, createDemoCartRead, createDemoPageWindow, demoMediaLogs, type ConsoleActions } from './demo'
import { cartReadPollMs, hasCartReadApi, loadCartRead, readAllCart, readAllMessage } from './cartRead'
import { PAGE_WINDOW_POLL_MS, loadPageWindowState, togglePageWindow } from './pageWindow'
import { isMediaLog } from './media'
import { dismissAlert as dismissAlertCall } from './alerts'
import type { ModeConfig } from './direct'
import { hasMediaApi } from './MediaSection'

export type { ConsoleActions } from './demo'

export function isDemoMode(search: string = window.location.search): boolean {
  return new URLSearchParams(search).get('demo') === '1'
}

/** 每 intervalMs 刷新一次的当前时间，给倒数和“还有多久”用 */
export function useNow(intervalMs = 200): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs)
    return () => window.clearInterval(timer)
  }, [intervalMs])
  return now
}

export interface ConsoleSource {
  state: EngineState | null
  actions: ConsoleActions
  /** 操作日志里的播放素材记录（kind 'mediaCue'）。它们不进引擎的 recent，要另外取 */
  mediaLogs: LogEntry[]
  /** 本机设置（只读模式、要不要重开）。取不到（演示、没有接口）为 null，界面就不显示相关提示 */
  appSettings: AppSettingsStatus | null
  /** 本场配置里跟“软件自己执行”有关的两项（直接讲解、评论自动发送），状态区据此常驻标记。取不到为 null */
  config: ModeConfig | null
  /** 百应页面窗口（独立窗口试验模式）。页面嵌在主窗口里、没有接口时 state 为 null，界面不显示 */
  pageWindow: PageWindowControl
  /** 操作台：商品列表读到哪了、读全部商品。没有接口（旧版本）时 available 为 false，整块不显示 */
  cartRead: CartReadControl
}

export interface CartReadControl {
  available: boolean
  status: CartReadStatus | null
  /** 运营点了“读全部商品”，还没返回 */
  busy: boolean
  /** 上一次“读全部商品”的结果 */
  result: { text: string; tone: 'info' | 'warn' } | null
  readAll(): void
}

type CartReadApi = Partial<Pick<WzkApi, 'getCartRead' | 'readAllCart'>>

/** 平时每 2.5 秒读一次“商品列表读到哪了”；正在读时每 1 秒读一次 */
function useCartRead(getApi: () => CartReadApi | undefined): CartReadControl {
  const [status, setStatus] = useState<CartReadStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<CartReadControl['result']>(null)
  const available = hasCartReadApi(getApi())
  const pollMs = cartReadPollMs(status, busy)
  useEffect(() => {
    if (!available) return
    let alive = true
    const load = (): void => {
      void loadCartRead(getApi()).then((s) => {
        if (alive) setStatus(s)
      })
    }
    load()
    const timer = window.setInterval(load, pollMs)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [getApi, available, pollMs])
  const readAll = useCallback((): void => {
    setBusy(true)
    setResult(null)
    void readAllCart(getApi()).then((r) => {
      if (r.status) setStatus(r.status)
      setResult(readAllMessage(r))
      setBusy(false)
    })
  }, [getApi])
  return { available, status, busy, result, readAll }
}

export interface PageWindowControl {
  state: PageWindowState | null
  /** 上一次操作失败的说明；成功或重新读到状态后清空 */
  error: string | null
  busy: boolean
  toggle(target: boolean): void
}

type PageWindowApi = Partial<Pick<WzkApi, 'getPageWindowState' | 'setPageSummoned'>>

/** 每 2 秒读一次百应页面窗口的状态，按钮操作后立刻用返回的状态更新 */
function usePageWindow(getApi: () => PageWindowApi | undefined): PageWindowControl {
  const [state, setState] = useState<PageWindowState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let alive = true
    const load = (): void => {
      void loadPageWindowState(getApi()).then((s) => {
        if (alive) setState(s)
      })
    }
    load()
    const timer = window.setInterval(load, PAGE_WINDOW_POLL_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [getApi])
  const toggle = useCallback(
    (target: boolean): void => {
      setBusy(true)
      void togglePageWindow(getApi(), target).then((r) => {
        if (r.state) setState(r.state)
        setError(r.error ?? null)
        setBusy(false)
      })
    },
    [getApi]
  )
  return { state, error, busy, toggle }
}

const getLiveApi = (): PageWindowApi | undefined => window.wzk
const getLiveCartApi = (): CartReadApi | undefined => window.wzk

/** 订阅本场配置：启动时取一次，配置一变就更新；没有接口或出错为 null */
function useModeConfig(): ModeConfig | null {
  const [config, setConfig] = useState<ModeConfig | null>(null)
  useEffect(() => {
    const api = window.wzk
    if (!api || typeof api.getConfig !== 'function') return
    let alive = true
    void api
      .getConfig()
      .then((c) => alive && setConfig(c))
      .catch(() => undefined)
    const off = typeof api.onConfig === 'function' ? api.onConfig(setConfig) : undefined
    return () => {
      alive = false
      off?.()
    }
  }, [])
  return config
}

/** 演示模式：直接讲解和评论自动发送都开着，方便看标记；网址带 modes=off 时都关 */
export function demoModeConfig(search: string): ModeConfig {
  const off = new URLSearchParams(search).get('modes') === 'off'
  return {
    voiceDirectExplain: { enabled: !off },
    keepExplain: { enabled: true, intervalSec: 30 },
    commentReply: { enabled: true, level: off ? 'confirm' : 'auto', minIntervalSec: 30, maxPerSession: 60 }
  }
}

/** 取本机设置；没有 window.wzk、没有这个接口、调用出错都返回 null，不报错 */
export async function loadAppSettings(api: Partial<Pick<WzkApi, 'getAppSettings'>> | undefined): Promise<AppSettingsStatus | null> {
  if (!api || typeof api.getAppSettings !== 'function') return null
  try {
    return (await api.getAppSettings()) ?? null
  } catch {
    return null
  }
}

/** 是不是只读一次运行内不变；“要不要重开”运营在开播配置里改了会变，所以隔一会儿、窗口回到前台时再取 */
const APP_SETTINGS_POLL_MS = 5000

function useAppSettings(): AppSettingsStatus | null {
  const [status, setStatus] = useState<AppSettingsStatus | null>(null)
  useEffect(() => {
    let alive = true
    const load = (): void => {
      void loadAppSettings(window.wzk).then((s) => {
        if (alive && s) setStatus(s)
      })
    }
    load()
    const timer = window.setInterval(load, APP_SETTINGS_POLL_MS)
    window.addEventListener('focus', load)
    return () => {
      alive = false
      window.clearInterval(timer)
      window.removeEventListener('focus', load)
    }
  }, [])
  return status
}

/** 演示模式：网址带 readonly=1（只读）或 readonly=restart（只读、已改设置待重开）时模拟，方便截图；默认不模拟 */
export function demoAppSettings(search: string): AppSettingsStatus | null {
  const v = new URLSearchParams(search).get('readonly')
  if (!v) return null
  const restart = v === 'restart'
  return { allowPageActions: restart, pageActionsActive: false, hasAsrKey: false, asrKeySource: 'none', canStoreKey: true, needsRestart: restart }
}

const MEDIA_LOG_POLL_MS = 3000

/** 定时取操作日志里的播放记录；素材播放状态一变也马上取一次 */
function useMediaLogs(): LogEntry[] {
  const [logs, setLogs] = useState<LogEntry[]>([])
  useEffect(() => {
    let alive = true
    const load = (): void => {
      void window.wzk
        .recentLogs(100)
        .then((all) => {
          if (alive) setLogs(all.filter(isMediaLog))
        })
        .catch(() => undefined)
    }
    load()
    const timer = window.setInterval(load, MEDIA_LOG_POLL_MS)
    const off = hasMediaApi() ? window.wzkMedia.onStatus(() => window.setTimeout(load, 300)) : undefined
    return () => {
      alive = false
      window.clearInterval(timer)
      off?.()
    }
  }, [])
  return logs
}

/** 正式运行时的动作：都转给 window.wzk。getApi 延迟取，方便单元测试传假的 */
export function createLiveActions(getApi: () => WzkApi): ConsoleActions {
  return {
    takeover: () => void getApi().takeover(),
    resume: () => void getApi().resume(),
    confirm: (id) => void getApi().confirm(id),
    cancel: (id) => void getApi().cancel(id),
    skipUpcoming: (id) => void getApi().skipUpcoming(id),
    openWindow: (name) => void getApi().openWindow(name),
    setLiveElapsedMinutes: (minutes) => void getApi().setLiveElapsedMinutes(minutes),
    stopKeepExplain: () => void getApi().stopKeepExplain(),
    dismissAlert: (id) => dismissAlertCall(getApi(), id),
    explainNow: async (cartIndex) => {
      const api = getApi()
      if (typeof api?.explainNow !== 'function') return { ok: false, message: '这个版本还不支持操作台代点讲解' }
      try {
        return await api.explainNow(cartIndex)
      } catch (e) {
        return { ok: false, message: `没点成：${e instanceof Error ? e.message : String(e)}` }
      }
    }
  }
}

const liveActions = createLiveActions(() => window.wzk)

export function useLiveSource(): ConsoleSource {
  return { state: useEngineState(), actions: liveActions, mediaLogs: useMediaLogs(), appSettings: useAppSettings(), config: useModeConfig(), pageWindow: usePageWindow(getLiveApi), cartRead: useCartRead(getLiveCartApi) }
}

export function useDemoSource(): ConsoleSource {
  // 网址带 stale=1 时商品列表一直不更新，演示“可能不是最新”
  const demo = useMemo(() => createDemo(Date.now(), { cartStale: new URLSearchParams(window.location.search).get('stale') === '1' }), [])
  const [state, setState] = useState<EngineState>(() => demo.getState())
  useEffect(() => {
    const off = demo.subscribe(setState)
    const timer = window.setInterval(() => demo.tick(Date.now()), 250)
    return () => {
      off()
      window.clearInterval(timer)
    }
  }, [demo])
  const actions = useMemo(() => demo.actions(Date.now), [demo])
  const mediaLogs = useMemo(() => demoMediaLogs(Date.now()), [])
  const appSettings = useMemo(() => demoAppSettings(window.location.search), [])
  const config = useMemo(() => demoModeConfig(window.location.search), [])
  // 演示默认模拟百应页面在独立窗口里（能看到操作台）；网址带 pagewin=0 时不模拟，stalled=1 时模拟后台页面停止刷新
  const demoPage = useMemo(() => {
    const q = new URLSearchParams(window.location.search)
    return q.get('pagewin') === '0' ? undefined : createDemoPageWindow(demo, Date.now, q.get('stalled') === '1' ? 'stalled' : 'ok')
  }, [demo])
  const getDemoPageApi = useCallback(() => demoPage, [demoPage])
  const pageWindow = usePageWindow(getDemoPageApi)
  const demoCartRead = useMemo(() => createDemoCartRead(demo), [demo])
  const getDemoCartApi = useCallback(() => demoCartRead, [demoCartRead])
  const cartRead = useCartRead(getDemoCartApi)
  return { state, actions, mediaLogs, appSettings, config, pageWindow, cartRead }
}
