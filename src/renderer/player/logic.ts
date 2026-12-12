/** 播放窗口里能单测的部分：按 ID、再按设备名找输出设备 */
import type { OutputDevice } from '../../main/media/types'

export type SinkPick = { sinkId: string; fellBack: boolean }

/**
 * 选输出设备：先按 deviceId 找，找不到再按设备名找（Windows 上换 USB 口、重装驱动后 ID 可能变）。
 * 都没选：系统默认（sinkId 为空串）。选了但都找不到：系统默认，并标记 fellBack 让上层提示。
 */
export function pickSink(devices: readonly OutputDevice[], want: { deviceId?: string; label?: string }): SinkPick {
  if (!want.deviceId && !want.label) return { sinkId: '', fellBack: false }
  const byId = want.deviceId ? devices.find((d) => d.deviceId === want.deviceId) : undefined
  if (byId) return { sinkId: byId.deviceId, fellBack: false }
  const byLabel = want.label ? devices.find((d) => d.label === want.label) : undefined
  if (byLabel) return { sinkId: byLabel.deviceId, fellBack: false }
  return { sinkId: '', fellBack: true }
}

/** 浏览器给的输出设备列表 → 去掉“default / communications”这类别名，没名字的给个代号 */
export function normalizeOutputs(raw: ReadonlyArray<{ deviceId: string; label: string; kind: string }>): OutputDevice[] {
  const out: OutputDevice[] = []
  for (const d of raw) {
    if (d.kind !== 'audiooutput' || !d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') continue
    out.push({ deviceId: d.deviceId, label: d.label || `输出设备 ${out.length + 1}` })
  }
  return out
}

/** 播放出错时给运营看的话 */
export function mediaErrorMessage(code: number | undefined): string {
  switch (code) {
    case 1:
      return '播放被中止'
    case 2:
      return '读取文件出错（文件可能被删了）'
    case 3:
      return '文件解码失败（文件可能损坏）'
    case 4:
      return '不支持这个文件的格式或编码（视频建议用 H.264 编码的 mp4）'
    default:
      return '播放失败'
  }
}
