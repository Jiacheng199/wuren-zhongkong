/**
 * 控制台的数据来源：正式运行时读 window.wzk + 引擎状态；网址带 ?demo=1 时用演示模式的假状态。
 */
import { useEffect, useMemo, useState } from 'react'
import type { WzkApi } from '@shared/ipc'
import type { AppSettingsStatus, EngineState, LogEntry } from '@shared/types'
import { useEngineState } from '../useEngineState'
import { createDemo, demoMediaLogs, type ConsoleActions } from './demo'
import { isMediaLog } from './media'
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
}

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
    stopKeepExplain: () => void getApi().stopKeepExplain()
  }
}

const liveActions = createLiveActions(() => window.wzk)

export function useLiveSource(): ConsoleSource {
  return { state: useEngineState(), actions: liveActions, mediaLogs: useMediaLogs(), appSettings: useAppSettings(), config: useModeConfig() }
}

export function useDemoSource(): ConsoleSource {
  const demo = useMemo(() => createDemo(Date.now()), [])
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
  return { state, actions, mediaLogs, appSettings, config }
}
