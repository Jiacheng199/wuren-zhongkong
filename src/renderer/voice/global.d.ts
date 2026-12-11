/** 预加载脚本 src/preload/voice.ts 暴露的接口（这里手写一份，web 端的 tsconfig 不包含 preload） */
interface WzkVoiceDevice {
  deviceId: string
  label: string
}

interface WzkVoiceApi {
  onStart(listener: (opts: { deviceId?: string }) => void): void
  onStop(listener: () => void): void
  onListDevices(listener: (reqId: number) => void): void
  sendDevices(reqId: number, devices: WzkVoiceDevice[]): void
  sendFrame(pcm: ArrayBuffer): void
  sendError(name: string, message: string): void
  ready(): void
}

interface Window {
  wzkVoice: WzkVoiceApi
}
