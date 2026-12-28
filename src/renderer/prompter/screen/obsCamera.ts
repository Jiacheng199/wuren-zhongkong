/**
 * 打开 OBS 的虚拟摄像头（RD-0088）。只认名字，绝不打开别的摄像头：电脑上可能有真摄像头对着人。
 * OBS 后来才开、中途断开都会自己接上：设备变了马上再找，另外每 3 秒找一次。
 */
export interface ObsCameraView {
  /** waiting = 正在找；missing = 没有这个设备；error = 有但打不开 */
  state: 'waiting' | 'ok' | 'missing' | 'error'
  message?: string
  stream?: MediaStream
}

const RETRY_MS = 3000

/** OBS 后面不能连着别的字母：“OBSBOT Virtual Camera”是另一家真摄像头的 */
export const isObsCamera = (label: string): boolean => /\bOBS\b.*(virtual|虚拟)/i.test(label)

const stopTracks = (stream: MediaStream): void => stream.getTracks().forEach((t) => t.stop())

function openError(e: unknown): string {
  const name = e instanceof Error || e instanceof DOMException ? e.name : ''
  if (name === 'NotAllowedError') return '系统不让软件打开 OBS 的虚拟摄像头。到 Windows“设置 → 隐私和安全性 → 相机”里，打开“允许桌面应用访问相机”。'
  return `OBS 的虚拟摄像头打不开${name ? `（${name}）` : ''}，可能被别的软件占着。会自动再试。`
}

/** 开始找，有变化就 onView；返回停止函数（停掉画面、不再找） */
export function watchObsCamera(media: MediaDevices | undefined, onView: (view: ObsCameraView) => void): () => void {
  if (!media) {
    onView({ state: 'error', message: '这个窗口打不开摄像头，请重启软件再试。' })
    return () => undefined
  }
  let stopped = false
  let busy = false
  let stream: MediaStream | undefined

  const tryOpen = async (): Promise<void> => {
    if (stopped || busy || stream) return
    busy = true
    try {
      const cameras = (await media.enumerateDevices()).filter((d) => d.kind === 'videoinput')
      if (stopped) return
      const camera = cameras.find((d) => isObsCamera(d.label))
      if (!camera) {
        // 读不到名字就认不出哪个是 OBS 的，不能随便开一个试
        if (cameras.some((d) => !d.label)) onView({ state: 'error', message: '读不到摄像头的名字，认不出哪个是 OBS 的，所以没有打开。请重启软件再试。' })
        else onView({ state: 'missing', message: '没找到 OBS 的虚拟摄像头。在 OBS 右下角点“启动虚拟摄像机”。' })
        return
      }
      const opened = await media.getUserMedia({
        audio: false,
        video: {
          deviceId: { exact: camera.deviceId },
          // 不写的话浏览器挑 640×480 并裁边；只写高，竖屏画布才会拿到竖的那一档
          height: { ideal: 1920 },
          frameRate: { ideal: 30 }
        }
      })
      const track = opened.getVideoTracks()[0]
      if (stopped || !track || !isObsCamera(track.label)) {
        stopTracks(opened)
        if (!stopped) onView({ state: 'error', message: '打开的不是 OBS 的虚拟摄像头，已经关掉。会自动再试。' })
        return
      }
      stream = opened
      track.addEventListener('ended', () => {
        if (stopped || stream !== opened) return
        stream = undefined
        stopTracks(opened)
        onView({ state: 'waiting', message: 'OBS 的虚拟摄像头断开了，正在重新找…' })
        void tryOpen()
      })
      onView({ state: 'ok', stream: opened })
    } catch (e) {
      if (!stopped) onView({ state: 'error', message: openError(e) })
    } finally {
      busy = false
    }
  }

  const again = (): void => void tryOpen()
  const timer = setInterval(again, RETRY_MS)
  media.addEventListener('devicechange', again)
  onView({ state: 'waiting', message: '正在找 OBS 的虚拟摄像头…' })
  again()
  return () => {
    stopped = true
    clearInterval(timer)
    media.removeEventListener('devicechange', again)
    if (stream) stopTracks(stream)
    stream = undefined
  }
}
