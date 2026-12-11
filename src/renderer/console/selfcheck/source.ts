/**
 * 自检界面的数据来源。正式运行时走 window.wzk（集成会话在 src/preload/console.ts 里加 WzkSelfCheckApi 的三个方法）；
 * 演示模式用 ./demo。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { SelfCheckReport, WzkSelfCheckApi } from '../../../main/selfcheck/types'
import { createSelfCheckDemo } from './demo'

export interface SelfCheckSource {
  report: SelfCheckReport | null
  running: boolean
  /** 自检本身出错（主进程没接、通道不通）时给人看的一句话 */
  error?: string
  run(): void
}

/** window.wzk 上有没有自检的方法（集成前没有） */
export function getSelfCheckApi(win: { wzk?: unknown } = window as unknown as { wzk?: unknown }): WzkSelfCheckApi | undefined {
  const api = win.wzk as Partial<WzkSelfCheckApi> | undefined
  return api && typeof api.runSelfCheck === 'function' && typeof api.lastSelfCheck === 'function' && typeof api.onSelfCheck === 'function' ? (api as WzkSelfCheckApi) : undefined
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** 只要有 run() 就能用：正式版传 window.wzk 的方法，演示传 demo */
function useRunner(runner: { run(): Promise<SelfCheckReport> } | undefined, initial?: () => Promise<SelfCheckReport | null>, subscribe?: (fn: (r: SelfCheckReport) => void) => () => void): SelfCheckSource {
  const [report, setReport] = useState<SelfCheckReport | null>(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | undefined>(runner ? undefined : '开播自检还没接到主程序（等集成）')

  useEffect(() => {
    let alive = true
    initial?.().then((r) => alive && r && setReport(r), () => undefined)
    const off = subscribe?.((r) => alive && setReport(r))
    return () => {
      alive = false
      off?.()
    }
  }, [initial, subscribe])

  const run = useCallback(() => {
    if (!runner || running) return
    setRunning(true)
    setError(undefined)
    runner
      .run()
      .then(setReport, (err: unknown) => setError(`自检出错了：${message(err)}`))
      .finally(() => setRunning(false))
  }, [runner, running])

  return { report, running, ...(error ? { error } : {}), run }
}

export function useLiveSelfCheck(): SelfCheckSource {
  const api = useMemo(() => getSelfCheckApi(), [])
  const runner = useMemo(() => (api ? { run: () => api.runSelfCheck() } : undefined), [api])
  const initial = useMemo(() => (api ? () => api.lastSelfCheck() : undefined), [api])
  const subscribe = useMemo(() => (api ? (fn: (r: SelfCheckReport) => void) => api.onSelfCheck(fn) : undefined), [api])
  return useRunner(runner, initial, subscribe)
}

export function useDemoSelfCheck(): SelfCheckSource {
  const demo = useMemo(() => createSelfCheckDemo(), [])
  return useRunner(demo)
}
