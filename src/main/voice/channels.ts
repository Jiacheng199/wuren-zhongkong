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
  onError(listener: (message: string) => void): () => void
}
