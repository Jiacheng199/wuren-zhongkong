/**
 * 以 Windows 为准：Chromium 在 Windows 上用 WASAPI 共享模式采集，一般能和直播伴侣同时用同一个麦克风；
 * 回声消除关掉（软件不放声音），降噪和自动增益交给浏览器。
 *
 * 隐藏的麦克风采集页：getUserMedia → AudioContext(16k) → AudioWorklet 攒 100 毫秒 → 16 位 PCM → 主进程。
 * 音频只在内存里转一手，不录制、不落盘。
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

async function stop(): Promise<void> {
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
      track.onended = () => window.wzkVoice.sendError('TrackEnded', '麦克风断开了（设备被拔掉、被系统关闭或隐私设置里关掉了麦克风）')
    }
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

window.wzkVoice.onStart(({ deviceId }) => void start(deviceId))
window.wzkVoice.onStop(() => void stop())
window.wzkVoice.onListDevices((reqId) => void listDevices(reqId))
window.wzkVoice.ready()
