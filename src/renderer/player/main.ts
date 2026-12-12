/**
 * 素材播放窗口：收主进程的指令播放 / 停止，播放结果报回去。
 * 音频和视频都用同一个 <video> 元素播（音频时隐藏画面，只显示一行字），所以同一时间只可能有一个在响。
 * 输出设备用 setSinkId 选；选的设备不在了退回系统默认并报给主进程告警。
 */
import './player.css'
import { mediaErrorMessage, normalizeOutputs, pickSink } from './logic'
import type { PlayCommand } from '../../main/media/types'

const video = document.getElementById('video') as HTMLVideoElement
const caption = document.getElementById('caption') as HTMLDivElement
const api = window.wzkPlayer

let currentId: string | undefined

const listOutputs = async () => normalizeOutputs(await navigator.mediaDevices.enumerateDevices())

const reset = (): void => {
  currentId = undefined
  video.pause()
  video.removeAttribute('src')
  video.load()
  video.classList.remove('on')
  caption.hidden = true
  document.body.classList.remove('playing')
}

const applySink = async (cmd: PlayCommand): Promise<void> => {
  const pick = pickSink(await listOutputs().catch(() => []), cmd.output)
  if (pick.fellBack) api.report({ type: 'outputFallback', playId: cmd.playId, message: `找不到选的声音输出设备“${cmd.output.label ?? cmd.output.deviceId}”，素材的声音改从系统默认设备出，请检查直播伴侣能不能收到` })
  const el = video as HTMLVideoElement & { setSinkId?: (id: string) => Promise<void>; sinkId?: string }
  if (el.setSinkId && el.sinkId !== pick.sinkId) {
    try {
      await el.setSinkId(pick.sinkId)
    } catch (e) {
      api.report({ type: 'outputFallback', playId: cmd.playId, message: `声音输出设备切换失败（${e instanceof Error ? e.message : String(e)}），改从系统默认设备出` })
      await el.setSinkId('').catch(() => undefined)
    }
  }
}

const play = async (cmd: PlayCommand): Promise<void> => {
  reset()
  currentId = cmd.playId
  document.body.classList.add('playing')
  await applySink(cmd)
  if (currentId !== cmd.playId) return
  video.volume = Math.min(1, Math.max(0, cmd.volume))
  if (cmd.kind === 'video') video.classList.add('on')
  else {
    caption.textContent = `正在播放：${cmd.name}`
    caption.hidden = false
  }
  video.src = cmd.url
  try {
    await video.play()
  } catch (e) {
    if (currentId !== cmd.playId) return
    // 被下一条指令打断（AbortError）不算出错
    if (e instanceof DOMException && e.name === 'AbortError') return
    const message = video.error ? mediaErrorMessage(video.error.code) : `播放失败：${e instanceof Error ? e.message : String(e)}`
    reset()
    api.report({ type: 'error', playId: cmd.playId, message })
    return
  }
  if (currentId !== cmd.playId) return
  const d = video.duration
  api.report({ type: 'started', playId: cmd.playId, ...(Number.isFinite(d) ? { durationMs: Math.round(d * 1000) } : {}) })
}

video.addEventListener('ended', () => {
  const id = currentId
  if (!id) return
  reset()
  api.report({ type: 'ended', playId: id })
})
video.addEventListener('error', () => {
  const id = currentId
  if (!id || !video.getAttribute('src')) return
  const message = mediaErrorMessage(video.error?.code)
  reset()
  api.report({ type: 'error', playId: id, message })
})

api.onCommand((msg) => {
  if (msg.type === 'play') void play(msg.command)
  else if (msg.type === 'stop') {
    if (!msg.playId || msg.playId === currentId) reset()
  } else if (msg.type === 'listOutputs') {
    void listOutputs()
      .catch(() => [])
      .then((devices) => api.sendOutputs(msg.reqId, devices))
  }
})

window.addEventListener('contextmenu', (e) => {
  e.preventDefault()
  api.contextMenu()
})
document.addEventListener('mouseenter', () => document.body.classList.add('hover'))
document.addEventListener('mouseleave', () => document.body.classList.remove('hover'))

api.ready()
