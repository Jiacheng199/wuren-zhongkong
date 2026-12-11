/**
 * 我们自己的三个界面（控制台、配置页、提词屏）↔ 主进程的约定。
 * 界面里通过 window.wzk 调用（src/preload/console.ts 暴露）。
 */
import type { EngineState, LogEntry, SessionConfig } from './types'

export const IPC = {
  getState: 'engine:getState',
  stateChanged: 'engine:stateChanged',
  takeover: 'engine:takeover',
  resume: 'engine:resume',
  confirm: 'engine:confirm',
  cancel: 'engine:cancel',
  skipUpcoming: 'engine:skipUpcoming',
  getConfig: 'config:get',
  setConfig: 'config:set',
  configChanged: 'config:changed',
  importProducts: 'config:importProducts',
  recentLogs: 'log:recent',
  openWindow: 'app:openWindow'
} as const

export type WindowName = 'config' | 'prompter'

export interface WzkApi {
  getState(): Promise<EngineState>
  /** 返回取消订阅的函数 */
  onState(listener: (state: EngineState) => void): () => void
  takeover(): Promise<void>
  resume(): Promise<void>
  confirm(id: string): Promise<void>
  cancel(id: string): Promise<void>
  skipUpcoming(id: string): Promise<void>

  getConfig(): Promise<SessionConfig>
  setConfig(config: SessionConfig): Promise<void>
  onConfig(listener: (config: SessionConfig) => void): () => void
  /** 弹出文件选择框导入商品表（CSV / Excel），返回导入后的配置 */
  importProducts(): Promise<SessionConfig | null>

  recentLogs(limit: number): Promise<LogEntry[]>
  openWindow(name: WindowName): Promise<void>
}

declare global {
  interface Window {
    wzk: WzkApi
  }
}
