/**
 * 控制台的数据来源：正式运行时读 window.wzk + 引擎状态；网址带 ?demo=1 时用演示模式的假状态。
 */
import { useEffect, useMemo, useState } from 'react'
import type { WzkApi } from '@shared/ipc'
import type { EngineState, LogEntry } from '@shared/types'
import { useEngineState } from '../useEngineState'
import { createDemo, demoMediaLogs, type ConsoleActions } from './demo'
import { isMediaLog } from './media'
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
  return { state: useEngineState(), actions: liveActions, mediaLogs: useMediaLogs() }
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
  return { state, actions, mediaLogs }
}
