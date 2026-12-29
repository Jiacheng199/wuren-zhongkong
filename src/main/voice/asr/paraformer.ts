/**
 * 阿里云百炼 Paraformer 和 Fun-ASR 实时语音识别，WebSocket 接口。
 * 选型理由见 docs/语音识别选型.md。
 *
 * 协议（按官方文档“Paraformer 实时语音识别 WebSocket API”）：
 *   连接（握手头 Authorization: Bearer <API Key>）
 *   → 发 run-task（JSON）→ 收 task-started
 *   → 发二进制音频，同时收 result-generated（payload.output.sentence：text、sentence_end、heartbeat）
 *   → 发 finish-task → 收 task-finished → 关连接
 *   出错时收 task-failed（header.error_code / error_message），连接随即被关掉、不能复用。
 *
 * 断线重连：非主动关闭一律按退避重连（1s、2s、4s…最多 15s），重连期间音频丢弃。
 * 密钥错误、欠费这类错误不重连，报 fatal 错误。
 * 音频只发给识别服务，不落盘、不缓存。
 *
 * 错误处理：主进程里没人接的异常会触发一键接管，所以 WebSocket 事件回调、重连定时器、send 全部就地接住；
 * 重连失败只会再排下一次重连，不会抛出去。
 */
import { randomUUID } from 'node:crypto'
import { DEFAULT_ASR_MODEL } from '@shared/types'
import { realTimers, type AsrError, type AsrListeners, type AsrState, type StreamingAsr, type Timers } from './types'

/** ws 库的 WebSocket 刚好满足这个形状；测试里换成假的 */
export interface MiniSocket {
  /** cb：数据交给系统发出去了（出错时带 err） */
  send(data: string | Uint8Array, cb?: (err?: Error) => void): void
  close(): void
  on(event: 'open', fn: () => void): unknown
  on(event: 'message', fn: (data: unknown, isBinary: boolean) => void): unknown
  on(event: 'close', fn: (code: number, reason: unknown) => void): unknown
  on(event: 'error', fn: (err: Error) => void): unknown
}

export type SocketFactory = (url: string, headers: Record<string, string>) => MiniSocket

/**
 * 默认地址。官方文档新版写的是按业务空间的地址
 * wss://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference，
 * 老的通用地址是下面这个；两者哪个对当前账号可用，没有密钥没法实测（未核实），所以允许用环境变量覆盖。
 */
export const DEFAULT_PARAFORMER_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference'

export interface ParaformerOptions {
  apiKey: string
  url?: string
  model?: string
  /** 定制热词表 ID（在百炼控制台或热词接口里建好），放“号链接”和数字 */
  vocabularyId?: string
  sampleRate?: number
  /** 断句静音时长，毫秒。默认 800：口令短，断得快一点，触发也快一点 */
  maxSentenceSilenceMs?: number
  socketFactory?: SocketFactory
  timers?: Timers
  reconnectBaseMs?: number
  reconnectMaxMs?: number
  /** 新增的计费秒数。约每 10 秒报一次，连接结束时补齐；和服务端对账后发现多记了会报负数 */
  onUsage?: (usage: AsrUsage) => void
}

export interface AsrUsage {
  task: string
  model: string
  url: string
  seconds: number
}

const USAGE_STEP_SEC = 10

/**
 * 一次识别任务用了多少秒。每句话说完时服务端给出“当前任务计费时长”（payload.usage.duration，整个任务累计的秒数），
 * 以它为准；它之后又发出去的音频先按本机算，等下一句的数来了再对上，多记的往回扣（报负数）。
 * 依据：https://help.aliyun.com/zh/model-studio/paraformer-server-events 、fun-asr-server-events
 * 单价页只写“按输入音频的秒数计费”，没写静音算不算，所以两句话之间先当作算。
 */
export function createAudioTally(sampleRate: number, report: (seconds: number) => void) {
  let billed = 0 // 服务端给的，也按采样点数记
  let since = 0 // 那之后又发出去的
  let reported = 0
  const settle = (total: number): void => {
    if (total === reported) return
    const seconds = total - reported
    reported = total
    report(seconds)
  }
  return {
    sent(samples: number): void {
      since += samples
      const total = Math.floor((billed + since) / sampleRate)
      if (Math.abs(total - reported) >= USAGE_STEP_SEC) settle(total)
    },
    billed(duration: unknown): void {
      // 累计的数只会涨；变小了就不是这个意思，不认
      if (typeof duration !== 'number' || !Number.isSafeInteger(duration) || duration * sampleRate <= billed) return
      billed = duration * sampleRate
      since = 0
    },
    /** 连接结束，不足一秒的进一。可以重复调用 */
    finish(): void {
      settle(Math.ceil((billed + since) / sampleRate))
    }
  }
}

/** 这些错误码重连也没用，要人处理 */
const FATAL_CODE = /(InvalidApiKey|Unauthorized|AccessDenied|Arrearage|NoPermission|InvalidParameter|ModelNotFound|401|403)/i

interface ServerMessage {
  header?: { event?: string; task_id?: string; error_code?: string; error_message?: string }
  payload?: { output?: { sentence?: { text?: string; sentence_end?: boolean; heartbeat?: boolean } }; usage?: { duration?: unknown } | null }
}

async function defaultSocketFactory(url: string, headers: Record<string, string>): Promise<MiniSocket> {
  const { default: WebSocket } = await import('ws')
  return new WebSocket(url, { headers }) as unknown as MiniSocket
}

export function createParaformerAsr(options: ParaformerOptions): StreamingAsr {
  const timers = options.timers ?? realTimers
  const url = options.url ?? DEFAULT_PARAFORMER_URL
  const baseModel = options.model?.trim() || DEFAULT_ASR_MODEL
  let model = baseModel
  const baseMs = options.reconnectBaseMs ?? 1000
  const maxMs = options.reconnectMaxMs ?? 15000

  let listeners: AsrListeners | null = null
  let socket: MiniSocket | null = null
  let taskId = ''
  let started = false // 收到 task-started 才能发音频
  let stopping = false
  let attempt = 0
  let sentenceSeq = 0
  let reconnectTimer: unknown = null
  let tally: ReturnType<typeof createAudioTally> | null = null
  let state: AsrState = 'idle'

  const setState = (s: AsrState): void => {
    if (state === s) return
    state = s
    try {
      listeners?.onState(s)
    } catch {
      // 上层回调出错不影响连接状态
    }
  }
  const emitError = (e: AsrError): void => {
    try {
      listeners?.onError(e)
    } catch {
      // 上层回调出错不影响识别
    }
  }
  const safeSend = (ws: MiniSocket, data: string | Uint8Array, onSent?: () => void): void => {
    try {
      if (onSent) ws.send(data, (err) => { if (!err) onSent() })
      else ws.send(data)
    } catch (err) {
      // 连接正在关：这一帧丢掉，close 事件会触发重连
      emitError({ code: 'SendFailed', message: err instanceof Error ? err.message : String(err), fatal: false })
    }
  }
  /** WebSocket 事件回调外面包一层 */
  const guarded =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A): void => {
      try {
        fn(...args)
      } catch (err) {
        emitError({ code: 'InternalError', message: err instanceof Error ? err.message : String(err), fatal: false })
      }
    }

  const runTask = (): string =>
    JSON.stringify({
      header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
      payload: {
        task_group: 'audio',
        task: 'asr',
        function: 'recognition',
        model,
        parameters: {
          format: 'pcm',
          sample_rate: options.sampleRate ?? 16000,
          language_hints: ['zh'],
          ...(model.startsWith('fun-asr-') ? {} : { inverse_text_normalization_enabled: true, punctuation_prediction_enabled: true }),
          max_sentence_silence: options.maxSentenceSilenceMs ?? 800,
          // “启用后可防止 VAD 断句切割过长”：主播一口气说很久时服务端也会断句。两款模型的文档都有这一项（见 docs/语音识别选型.md）。
          // 只是帮忙，口令不靠它：话没说完也会判断（midSentence.ts）
          multi_threshold_mode_enabled: true,
          heartbeat: true,
          // 百炼热词表绑定创建时的模型，不能带到另一款模型
          ...(options.vocabularyId && model === baseModel ? { vocabulary_id: options.vocabularyId } : {})
        },
        input: {}
      }
    })

  const finishTask = (): string =>
    JSON.stringify({ header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' }, payload: { input: {} } })

  const scheduleReconnect = (): void => {
    if (stopping || reconnectTimer) return
    setState('reconnecting')
    const delay = Math.min(maxMs, baseMs * 2 ** attempt)
    attempt++
    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = null
      connect().catch((err: unknown) => {
        emitError({ code: 'ConnectFailed', message: err instanceof Error ? err.message : String(err), fatal: false })
        scheduleReconnect()
      })
    }, delay)
  }

  const handleMessage = (raw: unknown, isBinary: boolean): void => {
    if (isBinary) return
    let msg: ServerMessage
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : String(raw)) as ServerMessage
    } catch {
      return
    }
    const event = msg.header?.event
    if (event === 'task-started') {
      started = true
      attempt = 0
      setState('open')
    } else if (event === 'result-generated') {
      tally?.billed(msg.payload?.usage?.duration)
      const sentence = msg.payload?.output?.sentence
      if (!sentence || sentence.heartbeat) return
      const text = sentence.text ?? ''
      const isFinal = sentence.sentence_end === true
      listeners?.onResult({ sentenceId: `${taskId}-${sentenceSeq}`, text, isFinal, at: timers.now() })
      if (isFinal) sentenceSeq++
    } else if (event === 'task-failed') {
      if (stopping) return socket?.close()
      const code = msg.header?.error_code ?? 'TaskFailed'
      const fatal = FATAL_CODE.test(code)
      emitError({ code, message: msg.header?.error_message ?? '识别任务失败', fatal })
      started = false
      if (fatal) {
        stopping = true
        setState('closed')
      }
      socket?.close()
    } else if (event === 'task-finished') {
      started = false
      socket?.close()
    }
  }


  const connect = async (): Promise<void> => {
    if (stopping) return
    setState(attempt === 0 ? 'connecting' : 'reconnecting')
    taskId = randomUUID().replace(/-/g, '')
    const connectingTask = taskId
    sentenceSeq = 0
    started = false
    let ws: MiniSocket
    try {
      const headers = { Authorization: `Bearer ${options.apiKey}` }
      ws = options.socketFactory ? options.socketFactory(url, headers) : await defaultSocketFactory(url, headers)
    } catch (err) {
      if (stopping || taskId !== connectingTask) return
      emitError({ code: 'ConnectFailed', message: String(err), fatal: false })
      scheduleReconnect()
      return
    }
    // ws 在握手完成前关闭也会发 error，先接住事件再检查任务是否已被替换。
    ws.on('error', guarded((err: Error) => {
      if (socket !== ws || stopping) return
      const message = err?.message ?? String(err)
      const fatal = /\b(401|403)\b/.test(message)
      emitError({ code: fatal ? 'Unauthorized' : 'SocketError', message, fatal })
      if (fatal) stopping = true
    }))
    if (stopping || taskId !== connectingTask) {
      // 建连接的时候被 stop 了
      try {
        ws.close()
      } catch {
        // 忽略
      }
      return
    }
    socket = ws
    const usageOf = { task: connectingTask, model, url }
    const mine = createAudioTally(options.sampleRate ?? 16000, (seconds) => {
      try {
        options.onUsage?.({ ...usageOf, seconds })
      } catch {
        // 记账出错不影响识别
      }
    })
    tally = mine
    ws.on('close', () => mine.finish())
    ws.on('open', guarded(() => {
      if (socket === ws && !stopping) safeSend(ws, runTask())
    }))
    ws.on('message', guarded((data: unknown, isBinary: boolean) => {
      if (socket === ws) handleMessage(data, isBinary)
    }))
    ws.on('close', guarded(() => {
      if (socket !== ws) return
      socket = null
      started = false
      if (stopping) setState('closed')
      else scheduleReconnect()
    }))
  }

  return {
    name: 'paraformer',
    needsAudio: true,
    async start(l, selectedModel) {
      model = selectedModel ?? baseModel
      listeners = l
      stopping = false
      attempt = 0
      await connect()
    },
    sendAudio(pcm) {
      if (!socket || !started) return
      const mine = tally
      safeSend(socket, new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), () => mine?.sent(pcm.length))
    },
    async stop() {
      stopping = true
      if (reconnectTimer) {
        timers.clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      const ws = socket
      if (ws && started) {
        safeSend(ws, finishTask())
        // 等 task-finished 关连接；最多等 2 秒
        await new Promise<void>((resolve) => {
          const h = timers.setTimeout(() => {
            try {
              ws.close()
            } catch {
              // 忽略
            }
            resolve()
          }, 2000)
          ws.on('close', () => {
            timers.clearTimeout(h)
            resolve()
          })
        })
      } else {
        try {
          ws?.close()
        } catch {
          // 忽略
        }
      }
      tally?.finish()
      tally = null
      socket = null
      started = false
      setState('closed')
      listeners = null
    }
  }
}

/** 从环境变量建：DASHSCOPE_API_KEY（必需）、WZK_ASR_URL、WZK_ASR_VOCABULARY_ID、WZK_ASR_MODEL。没有密钥返回 null */
export function createParaformerFromEnv(env: Record<string, string | undefined> = process.env, onUsage?: ParaformerOptions['onUsage']): StreamingAsr | null {
  const apiKey = env['DASHSCOPE_API_KEY']
  if (!apiKey) return null
  return createParaformerAsr({
    apiKey,
    url: env['WZK_ASR_URL'] || undefined,
    vocabularyId: env['WZK_ASR_VOCABULARY_ID'] || undefined,
    model: env['WZK_ASR_MODEL'] || undefined,
    onUsage
  })
}
