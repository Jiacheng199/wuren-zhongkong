/**
 * 打开 OBS 的虚拟摄像头（RD-0088）。只认名字，绝不打开别的摄像头：电脑上可能有真摄像头对着人。
 * OBS 后来才开、中途断开都会自己接上：设备变了马上再找，另外每 3 秒找一次。
 *
 * Windows 上设备一直在，OBS 停掉虚拟摄像机、退出都不会断开，只是换成占位图，所以打开以后每秒看一眼画面。
 * 设备打开时多大就一直多大：OBS 后来按别的尺寸启动，会把画面硬拉成打开时的宽高。所以占位图变成真画面时要重开一次。
 */
import { isPlaceholder } from './obsPlaceholder'

export interface ObsCameraView {
  /** waiting = 正在找、正在打开；missing = 没有这个设备，或 OBS 没启动虚拟摄像机；error = 有但打不开 */
  state: 'waiting' | 'ok' | 'missing' | 'error'
  message?: string
  stream?: MediaStream
}

export interface ObsCameraWatch {
  /** 打开以后第一帧出来了 */
  frame(): void
  /** 停掉画面、不再找 */
  stop(): void
}

const RETRY_MS = 3000
const CHECK_MS = 1000
/** 关掉后隔一下再开：马上开可能还是接到原来那一路，尺寸不会变 */
const REOPEN_MS = 500

const START_IT = '在 OBS 右下角点“启动虚拟摄像机”。'

/** OBS 后面不能连着别的字母：“OBSBOT Virtual Camera”是另一家真摄像头的 */
export const isObsCamera = (label: string): boolean => /\bOBS\b.*(virtual|虚拟)/i.test(label)

const stopTracks = (stream: MediaStream): void => stream.getTracks().forEach((t) => t.stop())

function openError(e: unknown): string {
  const name = e instanceof Error || e instanceof DOMException ? e.name : ''
  if (name === 'NotAllowedError') return '系统不让软件打开 OBS 的虚拟摄像头。到 Windows“设置 → 隐私和安全性 → 相机”里，打开“允许桌面应用访问相机”。'
  // OBS 29.1 起，从没启动过虚拟摄像机的电脑上设备没有任何尺寸可选，打不开
  return `OBS 的虚拟摄像头打不开${name ? `（${name}）` : ''}。${START_IT}已经启动了的，停止后再启动一次。`
}

/** 开始找，有变化就 onView。luma 读现在这一帧（见 obsPlaceholder.ts 的 lumaGrid） */
export function watchObsCamera(media: MediaDevices | undefined, onView: (view: ObsCameraView) => void, luma: () => number[] | undefined): ObsCameraWatch {
  if (!media) {
    onView({ state: 'error', message: '这个窗口打不开摄像头，请重启软件再试。' })
    return { frame: () => undefined, stop: () => undefined }
  }
  let stopped = false
  let busy = false
  let stream: MediaStream | undefined
  /** 这次打开以后：undefined = 第一帧还没出来；0 = 有画面；大于 0 = 连着几次看到的都是占位图 */
  let blanks: number | undefined

  const close = (): void => {
    if (stream) stopTracks(stream)
    stream = undefined
    blanks = undefined
  }

  const check = (first: boolean): void => {
    if (!stream || (blanks === undefined && !first)) return
    const before = blanks ?? 0
    blanks = isPlaceholder(luma()) ? before + 1 : 0
    if (blanks === 1) onView({ state: 'missing', message: `OBS 的虚拟摄像机没启动。${START_IT}`, stream })
    else if (blanks === 0 && before > 1) {
      close()
      onView({ state: 'waiting' })
      setTimeout(again, REOPEN_MS)
    } else if (blanks === 0 && (first || before)) onView({ state: 'ok', stream })
  }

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
        else onView({ state: 'missing', message: `没找到 OBS 的虚拟摄像头。${START_IT}` })
        return
      }
      const opened = await media.getUserMedia({
        audio: false,
        video: {
          deviceId: { exact: camera.deviceId },
          // 不写的话浏览器挑 640×480 并裁边；只写高，横的竖的都按 OBS 的原样拿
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
        close()
        onView({ state: 'waiting', message: 'OBS 的虚拟摄像头断开了，正在重新找…' })
        void tryOpen()
      })
      onView({ state: 'waiting', stream: opened })
    } catch (e) {
      if (!stopped) onView({ state: 'error', message: openError(e) })
    } finally {
      busy = false
    }
  }

  const again = (): void => void tryOpen()
  const timer = setInterval(again, RETRY_MS)
  const checker = setInterval(() => check(false), CHECK_MS)
  media.addEventListener('devicechange', again)
  onView({ state: 'waiting', message: '正在找 OBS 的虚拟摄像头…' })
  again()
  return {
    frame: () => check(true),
    stop() {
      stopped = true
      clearInterval(timer)
      clearInterval(checker)
      media.removeEventListener('devicechange', again)
      close()
    }
  }
}
