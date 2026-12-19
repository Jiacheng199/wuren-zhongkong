/**
 * 反馈里“软件和运行状态”的麦克风一行（RD-0036）：用的是哪个设备、采集状态、最后什么时候有声音、重新接过几次。
 * 只有设备名和状态，没有音频内容，也没有设备 ID。
 */
import { MIC_PROBLEM_TEXT, type MicDiagnostics, type MicWatchState } from '../voice/micWatchdog'

const STATE_TEXT: Record<MicWatchState, string> = {
  off: '没在采集',
  ok: '正常',
  waiting: '发现问题，等着重新接',
  restarting: '正在重新接',
  deviceSilent: '接着，但一直没有声音',
  failed: '接不上'
}

const pad = (n: number): string => String(n).padStart(2, '0')
const clock = (at: number): string => {
  const d = new Date(at)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function micLine(d: MicDiagnostics | null | undefined): string {
  if (!d) return '麦克风：没有用麦克风'
  const parts = [STATE_TEXT[d.state] ?? d.state]
  if (d.device) parts.push(`设备“${d.device.replace(/\s+/g, ' ').trim().slice(0, 80)}”`)
  const capture = [d.trackState ? `采集 ${d.trackState}` : '', d.muted ? '被系统静音' : '', d.audioContext ? `音频处理 ${d.audioContext}` : ''].filter(Boolean)
  if (capture.length > 0) parts.push(capture.join('、'))
  parts.push(d.lastFrameAt === undefined ? '还没收到声音数据' : `最后收到声音数据 ${clock(d.lastFrameAt)}`)
  parts.push(d.lastSignalAt === undefined ? '还没听到过声音' : `最后有声音 ${clock(d.lastSignalAt)}`)
  if (d.reconnects > 0) {
    const why = d.lastProblem ? `，原因：${MIC_PROBLEM_TEXT[d.lastProblem]}` : ''
    parts.push(`这次打开后重新接了 ${d.reconnects} 次${d.lastReconnectAt !== undefined ? `（最近 ${clock(d.lastReconnectAt)}${why}）` : ''}`)
  } else {
    parts.push('这次打开后没有重新接过')
  }
  return `麦克风：${parts.join('，')}`
}
