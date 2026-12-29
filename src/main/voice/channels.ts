/**
 * 隐藏的麦克风采集窗口 ↔ 主进程的 IPC 通道。只在语音模块内部用，所以没放进 src/shared。
 * 预加载脚本 src/preload/voice.ts 也引用这里。
 */
export const VOICE_CHANNELS = {
  /** 主进程 → 采集窗口：开始采集。payload: { deviceId?: string } */
  start: 'voice:start',
  /** 主进程 → 采集窗口：停止采集 */
  stop: 'voice:stop',
  /** 主进程 → 采集窗口：列出输入设备。payload: reqId */
  listDevices: 'voice:listDevices',
  /** 采集窗口 → 主进程：设备列表。payload: reqId, MicDevice[] */
  devices: 'voice:devices',
  /** 采集窗口 → 主进程：一帧 16k 单声道 16 位 PCM（ArrayBuffer，约 100 毫秒） */
  frame: 'voice:frame',
  /** 采集窗口 → 主进程：采集出错（没权限、设备被占用、拔掉等）。payload: { name, message } */
  error: 'voice:error',
  /** 采集窗口 → 主进程：页面准备好了 */
  ready: 'voice:ready'
} as const

import type { MicChoice } from './devices'

export type { MicChoice }

/**
 * 采集页报上来的采集状态（RD-0036 排查和自动重连用）。
 * 现在借 error 通道发：name 为 MIC_STATUS_NAME、message 为这个对象的 JSON，免得改预加载脚本；
 * 以后集成会话可以在 src/preload/voice.ts 加一个专门的 sendStatus（见汇报）。
 */
export interface MicStatusReport {
  /** started 接上了，ended 断了，mute / unmute 被系统静音或恢复，context AudioContext 状态变了，devicechange 设备插拔，heartbeat 定时报 */
  event: 'started' | 'ended' | 'mute' | 'unmute' | 'context' | 'devicechange' | 'heartbeat'
  /** track.label（设备名） */
  label?: string
  /** track.readyState：live / ended */
  trackState?: string
  muted?: boolean
  /** AudioContext.state：running / suspended / closed / interrupted */
  audioContext?: string
}

export const MIC_STATUS_NAME = 'MicStatus'

export interface MicDevice {
  deviceId: string
  label: string
}

/** 麦克风来源。Electron 实现见 electronMic.ts；测试里用假的 */
export interface MicSource {
  /** 已去掉 Windows 的 default / communications 虚拟条目 */
  listDevices(): Promise<MicDevice[]>
  /** 先按 deviceId、再按设备名找；都找不到用系统默认设备并通过 onError 提醒 */
  start(choice?: MicChoice): Promise<void>
  stop(): Promise<void>
  onFrame(listener: (pcm: Int16Array) => void): () => void
  /** kind 为 fallback：麦克风在用，只是选中的没找到、改用了系统默认；不写就是没打开 */
  onError(listener: (message: string, kind?: 'fallback') => void): () => void
  /** 采集状态（track、AudioContext、设备插拔）；旧的来源可以没有 */
  onStatus?(listener: (report: MicStatusReport) => void): () => void
}
