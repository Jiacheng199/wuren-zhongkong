/**
 * 控制台的数据来源：正式运行时读 window.wzk + 引擎状态；网址带 ?demo=1 时用演示模式的假状态。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { WzkApi } from '@shared/ipc'
import type { MediaCue, MediaCueSettings, MediaStatus } from '../../main/media/types'
import { DEFAULT_PROMPTER_PRESETS } from '@shared/prompterMessage'
import type { AppSettingsStatus, CartReadStatus, EngineState, LogEntry, PageWindowState, SessionConfig } from '@shared/types'
import { useEngineState } from '../useEngineState'
import { usePrompterMessages } from '../usePrompterMessages'
import { useProductCard } from '../useProductCard'
import { createDemo, createDemoCartRead, createDemoPageWindow, createDemoProductCard, createDemoPrompterMessages, demoMediaLogs, type ConsoleActions, type DemoOptions } from './demo'
import { cartReadPollMs, hasCartReadApi, loadCartRead, readAllCart, readAllMessage, type ReadAllResult } from './cartRead'
import { PAGE_WINDOW_POLL_MS, closeBackgroundBrowse as closeBackgroundBrowseCall, enterBackgroundBrowse, loadPageWindowState, togglePageWindow } from './pageWindow'
import { recentMediaLogs } from './media'
import { dismissAlert as dismissAlertCall } from './alerts'
import type { ModeConfig } from './tiles'
import { hasMediaApi } from './media'
import type { PrompterMessageBarProps } from './PrompterMessageBar'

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
  /** 本场配置：状态区的格子据此显示每个功能现在的方式。取不到为 null */
  config: ModeConfig | null
  /** 完整本场配置（供前置 UI 快捷修改如大屏采集内容）。演示或未取到时为 null */
  sessionConfig?: SessionConfig | null
  /** 乐观更新完整本场配置（写回主进程仍由 window.wzk.setConfig 负责） */
  onConfigChange?: (next: SessionConfig) => void
  /** 语音播素材的设置和状态。没有接口（旧版本）时都是 null */
  media: MediaSource
  /** 百应渲染状态。没有接口时 state 为 null。 */
  pageWindow: PageWindowControl
  /** 操作台：商品列表读到哪了、读全部商品。没有接口（旧版本）时 available 为 false，整块不显示 */
  cartRead: CartReadControl
  /** 给主播发消息。没有接口（旧版本）时 state 为 null，整行不显示 */
  prompterMessages: Pick<PrompterMessageBarProps, 'state' | 'api' | 'presets'>
  /** 弹商品信息。没有接口（旧版本）时 state 为 null，不显示按钮 */
  productCard: NonNullable<PrompterMessageBarProps['card']>
}

export interface MediaSource {
  settings: Pick<MediaCueSettings, 'cues' | 'voiceTrigger'> | null
  status: Pick<MediaStatus, 'playing' | 'judging'> | null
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
  const [result, setResult] = useState<ReadAllResult | null>(null)
  const available = hasCartReadApi(getApi())
  const pollMs = cartReadPollMs(status, busy)
  useEffect(() => {
    if (!available) return
    let alive = true
    const load = (): void => {
      void loadCartRead(getApi()).then((s) => {
        if (!alive) return
        setStatus(s)
        // 上下架后，别在新数量下面继续显示上一次手动读取的旧数量。
        if (s) setResult((prev) => prev?.status && (prev.status.known !== s.known || prev.status.complete !== s.complete) ? null : prev)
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
      setResult(r)
      setBusy(false)
    })
  }, [getApi])
  return { available, status, busy, result: result && readAllMessage(result), readAll }
}

export interface PageWindowControl {
  state: PageWindowState | null
  /** 上一次操作失败的说明；成功或重新读到状态后清空 */
  error: string | null
  busy: boolean
  toggle(target: boolean): void
  enterBackground?: () => void
  closeBackgroundBrowse?: () => void
}

type PageWindowApi = Partial<Pick<WzkApi, 'getPageWindowState' | 'setPageSummoned' | 'enterBackgroundBrowse' | 'closeBackgroundBrowse'>>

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
  const enterBackground = useCallback((): void => {
    setBusy(true)
    void enterBackgroundBrowse(getApi()).then((r) => {
      if (r.state) setState(r.state)
      setError(r.error ?? null)
      setBusy(false)
    })
  }, [getApi])
  const closeBackgroundBrowse = useCallback((): void => {
    setBusy(true)
    setError(null)
    void closeBackgroundBrowseCall(getApi()).then(async (r) => {
      if (r.state) {
        setState(r.state)
      } else {
        const next = await loadPageWindowState(getApi())
        if (next) setState(next)
      }
      setError(r.error ?? null)
      setBusy(false)
    })
  }, [getApi])
  return { state, error, busy, toggle, enterBackground, closeBackgroundBrowse }
}

const getLiveApi = (): PageWindowApi | undefined => window.wzk
const getLiveCartApi = (): CartReadApi | undefined => window.wzk

/** 订阅本场配置：启动时取一次，配置一变就更新；没有接口或出错为 null */
function useSessionConfig(): [SessionConfig | null, (next: SessionConfig) => void] {
  const [config, setConfig] = useState<SessionConfig | null>(null)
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
  return [config, setConfig]
}

/** 演示模式：直接讲解和评论自动发送都开着，方便看状态区；网址带 modes=off 时都关，modes=countdown 时讲解是倒数自动 */
export function demoModeConfig(search: string): ModeConfig {
  const modes = new URLSearchParams(search).get('modes')
  const off = modes === 'off'
  return {
    voiceDirectExplain: { enabled: modes === null },
    keepExplain: { enabled: true, intervalSec: 30 },
    commentReply: { enabled: true, level: off ? 'confirm' : 'auto', minIntervalSec: 30, maxPerSession: 60 }
  }
}

/** 演示模式：两条启用的素材；网址带 modes=off 时没启用 */
export function demoMedia(search: string): MediaSource {
  const enabled = new URLSearchParams(search).get('modes') !== 'off'
  const cue = (id: string, name: string, trigger: string): MediaCue => ({ id, name, enabled, triggers: [trigger], source: { type: 'audio', file: `${id}.mp3`, originalName: `${name}.mp3` }, cooldownSec: 20, volume: 100 })
  return { settings: { voiceTrigger: true, cues: [cue('demo-open', '开场音效', '欢迎来到'), cue('demo-order', '下单提示', '怎么下单')] }, status: null }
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

/** 订阅素材的设置和播放状态；没有接口时都是 null */
function useMedia(): MediaSource {
  const [settings, setSettings] = useState<MediaCueSettings | null>(null)
  const [status, setStatus] = useState<MediaStatus | null>(null)
  useEffect(() => {
    if (!hasMediaApi()) return
    const api = window.wzkMedia
    let alive = true
    void api
      .getSettings()
      .then((s) => alive && setSettings(s))
      .catch(() => undefined)
    void api
      .getStatus()
      .then((s) => alive && setStatus(s))
      .catch(() => undefined)
    const off1 = api.onSettings(setSettings)
    const off2 = api.onStatus(setStatus)
    return () => {
      alive = false
      off1()
      off2()
    }
  }, [])
  return { settings, status }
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
          if (alive) setLogs(previous => recentMediaLogs(all, previous).slice(0, 25))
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
    openWindow: (name, section, focus) => void (focus ? getApi().openWindow(name, section, focus) : getApi().openWindow(name, section)),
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

/** 只有拿到过 state 才会显示发送按钮，那时接口一定在 */
const livePrompterMessages: ConsoleSource['prompterMessages']['api'] = {
  send: (input) => window.wzkPrompter!.messages!.send(input),
  withdraw: (id) => window.wzkPrompter!.messages!.withdraw(id)
}
const liveProductCard: ConsoleSource['productCard']['api'] = {
  show: () => window.wzkPrompter!.productCard!.show(),
  hide: () => window.wzkPrompter!.productCard!.hide()
}

export function useLiveSource(): ConsoleSource {
  const [sessionConfig, setSessionConfig] = useSessionConfig()
  return {
    state: useEngineState(),
    actions: liveActions,
    mediaLogs: useMediaLogs(),
    appSettings: useAppSettings(),
    config: sessionConfig,
    sessionConfig,
    onConfigChange: setSessionConfig,
    media: useMedia(),
    pageWindow: usePageWindow(getLiveApi),
    cartRead: useCartRead(getLiveCartApi),
    prompterMessages: { state: usePrompterMessages(), api: livePrompterMessages, presets: sessionConfig?.prompterScreen?.messages?.presets ?? DEFAULT_PROMPTER_PRESETS },
    productCard: { state: useProductCard(), api: liveProductCard }
  }
}

export function demoOptions(search: string): DemoOptions {
  const q = new URLSearchParams(search)
  const alerts = q.get('alerts')
  return { cartStale: q.get('stale') === '1', alerts: alerts === 'many' || alerts === 'none' ? alerts : undefined, usual: q.get('usual') === '1', explainAuto: q.get('modes') === 'countdown' }
}

export function useDemoSource(): ConsoleSource {
  // 网址带 stale=1：商品列表一直不更新，演示“可能不是最新”；alerts=many / alerts=none：告警很多 / 没有；
  // usual=1：改价、福袋和券只提示、脚本也没用到（平时的样子）；modes=countdown：讲解是倒数自动
  const demo = useMemo(() => createDemo(Date.now(), demoOptions(window.location.search)), [])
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
  const media = useMemo(() => demoMedia(window.location.search), [])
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
  const prompterMessages = useDemoPrompterMessages()
  const productCard = useDemoProductCard()
  return { state, actions, mediaLogs, appSettings, config, media, pageWindow, cartRead, prompterMessages, productCard }
}

/** 网址带 msg=closed 时提词屏没开；msg=empty 时预设删光了；msg=stuck 时发出去显示不出来 */
function useDemoPrompterMessages(): ConsoleSource['prompterMessages'] {
  const mode = useMemo(() => new URLSearchParams(window.location.search).get('msg'), [])
  const demo = useMemo(() => createDemoPrompterMessages({ open: mode !== 'closed', stuck: mode === 'stuck' }), [mode])
  const [state, setState] = useState(demo.getState)
  useEffect(() => demo.subscribe(setState), [demo])
  return { state, api: demo, presets: mode === 'empty' ? [] : DEFAULT_PROMPTER_PRESETS }
}

function useDemoProductCard(): ConsoleSource['productCard'] {
  const demo = useMemo(() => createDemoProductCard(new URLSearchParams(window.location.search).get('msg') !== 'closed'), [])
  const [state, setState] = useState(demo.getState)
  useEffect(() => demo.subscribe(setState), [demo])
  return { state, api: demo }
}
