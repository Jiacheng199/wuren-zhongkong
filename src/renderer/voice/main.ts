/**
 * 以 Windows 为准：Chromium 在 Windows 上用 WASAPI 共享模式采集，一般能和直播伴侣同时用同一个麦克风；
 * 回声消除关掉（软件不放声音），降噪和自动增益交给浏览器。
 *
 * 隐藏的麦克风采集页：getUserMedia → AudioContext(16k) → AudioWorklet 攒 100 毫秒 → 16 位 PCM → 主进程。
 * 音频只在内存里转一手，不录制、不落盘。
 *
 * 采集状态（RD-0036）：track 断开 / 被系统静音、AudioContext 被挂起、设备插拔，都报给主进程
 * （主进程的看门狗据此重新接麦克风，并留作排查线索）；每 5 秒再报一次心跳。
 * AudioContext 被挂起时先自己试着 resume。状态借 error 通道发（name 为 MicStatus），不用改预加载脚本。
 */

const SAMPLE_RATE = 16000
const FRAME_SAMPLES = 1600 // 100 毫秒

// AudioWorklet 代码：把浮点样本攒成固定长度，转成 16 位整数发回来
const WORKLET = `
class PcmCollector extends AudioWorkletProcessor {
  constructor() {
    super()
    this.buf = new Int16Array(${FRAME_SAMPLES})
    this.n = 0
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (!ch) return true
    for (let i = 0; i < ch.length; i++) {
      const s = Math.max(-1, Math.min(1, ch[i]))
      this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff
      if (this.n === this.buf.length) {
        this.port.postMessage(this.buf.buffer, [this.buf.buffer])
        this.buf = new Int16Array(${FRAME_SAMPLES})
        this.n = 0
      }
    }
    return true
  }
}
registerProcessor('pcm-collector', PcmCollector)
`

let stream: MediaStream | null = null
let ctx: AudioContext | null = null
let heartbeat: ReturnType<typeof setInterval> | null = null

type StatusEvent = 'started' | 'ended' | 'mute' | 'unmute' | 'context' | 'devicechange' | 'heartbeat'

function report(event: StatusEvent): void {
  const track = stream?.getAudioTracks()[0]
  const payload = {
    event,
    ...(track ? { label: track.label, trackState: track.readyState, muted: track.muted } : {}),
    ...(ctx ? { audioContext: ctx.state } : {})
  }
  try {
    window.wzkVoice.sendError('MicStatus', JSON.stringify(payload))
  } catch {
    // 报不出去不影响采集
  }
}

async function stop(): Promise<void> {
  if (heartbeat) clearInterval(heartbeat)
  heartbeat = null
  stream?.getTracks().forEach((t) => t.stop())
  stream = null
  if (ctx) await ctx.close().catch(() => undefined)
  ctx = null
}

async function start(deviceId?: string): Promise<void> {
  await stop()
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: true,
        autoGainControl: true
      },
      video: false
    })
    // 让浏览器把设备采样率重采样到 16k
    ctx = new AudioContext({ sampleRate: SAMPLE_RATE })
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }))
    await ctx.audioWorklet.addModule(url)
    URL.revokeObjectURL(url)
    const source = ctx.createMediaStreamSource(stream)
    const node = new AudioWorkletNode(ctx, 'pcm-collector', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1 })
    node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => window.wzkVoice.sendFrame(e.data)
    source.connect(node)
    for (const track of stream.getAudioTracks()) {
      track.onended = () => report('ended')
      track.onmute = () => report('mute')
      track.onunmute = () => report('unmute')
    }
    const thisCtx = ctx
    thisCtx.onstatechange = () => {
      report('context')
      // 被挂起：先自己试着恢复；恢复不了主进程会重新接
      if (thisCtx.state === 'suspended') thisCtx.resume().catch(() => undefined)
    }
    if (thisCtx.state === 'suspended') await thisCtx.resume().catch(() => undefined)
    heartbeat = setInterval(() => report('heartbeat'), 5000)
    report('started')
  } catch (err) {
    window.wzkVoice.sendError(err instanceof Error ? err.name : 'Error', err instanceof Error ? err.message : String(err))
    await stop()
  }
}

async function listDevices(reqId: number): Promise<void> {
  try {
    const all = await navigator.mediaDevices.enumerateDevices()
    const inputs = all
      .filter((d) => d.kind === 'audioinput')
      .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `麦克风 ${i + 1}` }))
    window.wzkVoice.sendDevices(reqId, inputs)
  } catch (err) {
    window.wzkVoice.sendDevices(reqId, [])
    window.wzkVoice.sendError('EnumerateError', `读取麦克风列表失败：${String(err)}`)
  }
}

navigator.mediaDevices.addEventListener('devicechange', () => report('devicechange'))
window.wzkVoice.onStart(({ deviceId }) => void start(deviceId))
window.wzkVoice.onStop(() => void stop())
window.wzkVoice.onListDevices((reqId) => void listDevices(reqId))
window.wzkVoice.ready()
