/**
 * 麦克风设备的挑选和出错提示（纯函数）。以 Windows 10 及以上为准。
 *
 * Windows 上的情况：
 * - Chromium 列出的输入设备里有两个“虚拟”条目：deviceId 为 'default'（系统默认设备）和
 *   'communications'（默认通信设备），它们和某个真实设备是同一个东西。
 * - 直播电脑常见声卡、虚拟声卡（VB-Audio、直播伴侣自带的虚拟麦克风等），名字五花八门；
 *   换 USB 口、重装驱动后 deviceId 可能会变，所以除了 deviceId 还按设备名找一次。
 * - Chromium 用的是共享模式，一般能和直播伴侣同时用同一个麦克风；
 *   但如果别的程序以“独占模式”占着设备，打开会报 NotReadableError。
 * - 系统设置“隐私和安全性 → 麦克风”里关掉了“允许桌面应用访问麦克风”，打开会报 NotAllowedError。
 */
import type { MicDevice } from './channels'

export interface MicChoice {
  deviceId?: string
  /** 设备名，deviceId 变了时用它找回来 */
  label?: string
}

export interface PickResult {
  /** 交给 getUserMedia 的 deviceId；undefined = 系统默认设备 */
  deviceId?: string
  /** 没找到想要的设备，改用了系统默认：要提醒运营 */
  fellBack: boolean
}

/** “选中的麦克风没找到，已改用系统默认”这条告警的 key：麦克风有没有声音都不影响它，单独提、单独收 */
export const DEFAULT_MIC_ALERT_KEY = 'defaultMic'

const VIRTUAL_IDS = new Set(['default', 'communications'])

/** Windows 上“默认 - 麦克风 (Realtek...)”这种名字去掉前缀，方便按名字比 */
export function baseLabel(label: string): string {
  return label.replace(/^(default|communications|默认|通信)\s*[-–—]\s*/i, '').trim()
}

/** 去掉 'default' / 'communications' 这两个虚拟条目，按名字去重；名字为空的补一个 */
export function normalizeDevices(raw: MicDevice[]): MicDevice[] {
  const seen = new Set<string>()
  const out: MicDevice[] = []
  raw.forEach((d, i) => {
    if (VIRTUAL_IDS.has(d.deviceId)) return
    const label = d.label.trim() || `麦克风 ${i + 1}`
    if (seen.has(d.deviceId)) return
    seen.add(d.deviceId)
    out.push({ deviceId: d.deviceId, label })
  })
  return out
}

export function pickDevice(devices: MicDevice[], want: MicChoice): PickResult {
  if (!want.deviceId && !want.label) return { deviceId: undefined, fellBack: false }
  if (want.deviceId && VIRTUAL_IDS.has(want.deviceId)) return { deviceId: want.deviceId, fellBack: false }
  const real = normalizeDevices(devices)
  const byId = want.deviceId ? real.find((d) => d.deviceId === want.deviceId) : undefined
  if (byId) return { deviceId: byId.deviceId, fellBack: false }
  if (want.label) {
    const wanted = baseLabel(want.label)
    const byLabel = real.find((d) => baseLabel(d.label) === wanted) ?? real.find((d) => baseLabel(d.label).includes(wanted))
    if (byLabel) return { deviceId: byLabel.deviceId, fellBack: false }
  }
  return { deviceId: undefined, fellBack: true }
}

/** getUserMedia 报错 → 给运营看的话。name 是 DOMException 的 name */
export function micErrorMessage(name: string, message: string, platform: string = process.platform): string {
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return platform === 'darwin'
        ? '没有麦克风权限：请在“系统设置 → 隐私与安全性 → 麦克风”里打开（开发机）'
        : '没有麦克风权限：请在 Windows“设置 → 隐私和安全性 → 麦克风”里打开“麦克风访问权限”和“允许桌面应用访问你的麦克风”'
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return '麦克风打不开：可能被其他程序独占了（直播伴侣、声卡控制软件等）。请在 Windows 声音设置 → 该麦克风 → 属性 → 高级里，取消“允许应用程序独占控制该设备”，或换一个输入设备'
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return '找不到选中的麦克风：设备可能被拔掉了，或者换了 USB 口。请重新选择麦克风'
    default:
      return `打开麦克风失败：${name} ${message}`.trim()
  }
}
