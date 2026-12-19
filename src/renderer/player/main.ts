/**
 * 素材播放窗口：收主进程的指令播放 / 停止，播放结果报回去。
 * 音频和视频都用同一个 <video> 元素播（音频时隐藏画面，只显示一行字），所以同一时间只可能有一个在响。
 * 输出设备用 setSinkId 选；选的设备不在了退回系统默认并报给主进程告警。
 * 没在播时的样子（黑屏 / 透明 / 隐藏 / 绿幕）由主进程发来，页面按 body 上的 look-* 类换底色；
 * “正在播放：xxx”只在黑屏下显示。循环播放用 <video loop> 无缝重播，中间不闪黑、不报“播完”。
 */
import './player.css'
import { mediaErrorMessage, normalizeOutputs, pickSink } from './logic'
import { showsCaption } from '../../main/media/look'
import type { IdleLook, PlayCommand } from '../../main/media/types'

const video = document.getElementById('video') as HTMLVideoElement
const caption = document.getElementById('caption') as HTMLDivElement
const api = window.wzkPlayer

let currentId: string | undefined
let look: IdleLook = 'black'

const applyLook = (next: IdleLook): void => {
  look = next
  for (const c of [...document.body.classList]) if (c.startsWith('look-')) document.body.classList.remove(c)
  document.body.classList.add(`look-${next}`)
  if (!showsCaption(look)) caption.hidden = true
}
{
  // 建窗口时地址里带了样子（?look=transparent），第一次画就按它来，不等主进程的消息
  const fromUrl = new URLSearchParams(location.search).get('look')
  applyLook(fromUrl === 'transparent' || fromUrl === 'hidden' || fromUrl === 'greenscreen' ? fromUrl : 'black')
}

const listOutputs = async () => normalizeOutputs(await navigator.mediaDevices.enumerateDevices())

const reset = (): void => {
  currentId = undefined
  video.pause()
  video.loop = false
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
  video.loop = cmd.loop === true
  if (cmd.kind === 'video') video.classList.add('on')
  else if (showsCaption(look)) {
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

/**
 * 播放进度（算倒计时用）：播放中每半秒报一次当前位置；卡住等数据（waiting）时报“拿不准”，免得倒计时照走、和画面对不上。
 * 循环播放不报（结束时间是“循环最长时长”，由调度定）。
 */
let lastProgressAt = 0
video.addEventListener('timeupdate', () => {
  const id = currentId
  if (!id || video.loop || video.paused) return
  const now = performance.now()
  if (now - lastProgressAt < 500) return
  lastProgressAt = now
  const d = video.duration
  if (Number.isFinite(d) && d > 0) api.report({ type: 'progress', playId: id, positionMs: Math.round(video.currentTime * 1000), durationMs: Math.round(d * 1000) })
})
// 只认 waiting（播放真的停下来等数据）。stalled 只是“下载暂时没进展”，整个文件读完后也会报，画面照常在播，不能据此藏倒计时
video.addEventListener('waiting', () => {
  const id = currentId
  if (id && !video.loop) {
    lastProgressAt = 0
    api.report({ type: 'progress', playId: id })
  }
})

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
  if (msg.type === 'look') applyLook(msg.look)
  else if (msg.type === 'adjust') document.body.classList.toggle('adjusting', msg.on)
  else if (msg.type === 'play') void play(msg.command)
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
