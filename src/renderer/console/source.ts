/**
 * 控制台的数据来源：正式运行时读 window.wzk + 引擎状态；网址带 ?demo=1 时用演示模式的假状态。
 */
import { useEffect, useMemo, useState } from 'react'
import type { EngineState } from '@shared/types'
import { useEngineState } from '../useEngineState'
import { createDemo, type ConsoleActions } from './demo'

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
}

const liveActions: ConsoleActions = {
  takeover: () => void window.wzk.takeover(),
  resume: () => void window.wzk.resume(),
  confirm: (id) => void window.wzk.confirm(id),
  cancel: (id) => void window.wzk.cancel(id),
  skipUpcoming: (id) => void window.wzk.skipUpcoming(id),
  openWindow: (name) => void window.wzk.openWindow(name),
  setLiveElapsedMinutes: (minutes) => void window.wzk.setLiveElapsedMinutes(minutes)
}

export function useLiveSource(): ConsoleSource {
  return { state: useEngineState(), actions: liveActions }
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
  return { state, actions }
}
