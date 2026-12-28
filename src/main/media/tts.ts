/**
 * 文字合成音频：阿里云百炼 CosyVoice 语音合成（WebSocket），和语音识别共用 DASHSCOPE_API_KEY。
 *
 * 按官方文档（2026-12-12 查的）：
 * - CosyVoice WebSocket API：https://help.aliyun.com/zh/model-studio/cosyvoice-websocket-api
 * - 客户端事件 / 服务端事件：https://help.aliyun.com/zh/model-studio/cosyvoice-client-events 、cosyvoice-server-events
 * - 音色列表：https://help.aliyun.com/zh/model-studio/cosyvoice-voice-list
 *
 * 协议：握手头 Authorization: Bearer <API Key>
 *   → 发 run-task（header.action=run-task、streaming=duplex；payload.task_group=audio、task=tts、function=SpeechSynthesizer、
 *     model、parameters{text_type=PlainText, voice, format, sample_rate, volume, rate, pitch}、input={}）
 *   → 收 task-started → 发 continue-task（payload.input.text）→ 发 finish-task（payload.input={}）
 *   → 收若干二进制帧（音频）和 result-generated → 收 task-finished；出错收 task-failed（header.error_code / error_message）。
 *
 * 地址：文档新写法是按业务空间的 wss://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference，
 * 老的通用地址 wss://dashscope.aliyuncs.com/api-ws/v1/inference 语音识别那边已经用真实密钥测通，这里默认也用它；
 * 可以用 WZK_TTS_URL 换，但不管开发版还是安装版都只认 wss://*.aliyuncs.com（密钥不能发到别处）。
 * 模型默认 cosyvoice-v3-flash（文档示例用的），可以用 WZK_TTS_MODEL 换。
 *
 * 只在运营保存条目、点试听时合成，直播中播放不依赖网络。
 */
import { createHash, randomUUID } from 'node:crypto'
import type { TtsVoiceId } from './types'

export const DEFAULT_TTS_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference'
export const DEFAULT_TTS_MODEL = 'cosyvoice-v3-flash'
/** 合成格式：mp3，24k 采样。播放窗口直接播 */
export const TTS_FORMAT = { format: 'mp3', sampleRate: 24000 } as const
export const PREVIEW_TEXT = '已备注加急，宝宝们放心'

/** 合成地址只认 wss://*.aliyuncs.com */
export function isTrustedTtsUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'wss:' && (u.hostname === 'aliyuncs.com' || u.hostname.endsWith('.aliyuncs.com'))
  } catch {
    return false
  }
}

export interface TtsEnvConfig {
  available: boolean
  /** 不可用的原因，给界面看 */
  reason?: string
  apiKey?: string
  url: string
  model: string
}

/** 从环境变量读合成配置。不打印、不保存密钥 */
export function ttsConfigFromEnv(env: Record<string, string | undefined>): TtsEnvConfig {
  const apiKey = env['DASHSCOPE_API_KEY']?.trim()
  const customUrl = env['WZK_TTS_URL']?.trim()
  const model = env['WZK_TTS_MODEL']?.trim() || DEFAULT_TTS_MODEL
  if (customUrl && !isTrustedTtsUrl(customUrl)) {
    return { available: false, reason: 'WZK_TTS_URL 不是阿里云的地址（只认 wss://*.aliyuncs.com），文字合成不可用', url: DEFAULT_TTS_URL, model }
  }
  const url = customUrl || DEFAULT_TTS_URL
  if (!apiKey) return { available: false, reason: '没有配置语音服务密钥（DASHSCOPE_API_KEY），不能把文字合成成音频；音频、视频素材照常可用', url, model }
  return { available: true, apiKey, url, model }
}

/** 合成指纹：模型 + 音色 + 文字。任一变了都要重新合成 */
export function ttsKey(model: string, voice: string, text: string): string {
  return createHash('sha256').update(`${model}\n${voice}\n${TTS_FORMAT.format}\n${TTS_FORMAT.sampleRate}\n${text}`).digest('hex').slice(0, 16)
}

/** ws 库的 WebSocket 满足这个形状；测试里换成假的 */
export interface TtsSocket {
  send(data: string): void
  close(): void
  on(event: 'open', fn: () => void): unknown
  on(event: 'message', fn: (data: unknown, isBinary: boolean) => void): unknown
  on(event: 'close', fn: (code: number, reason: unknown) => void): unknown
  on(event: 'error', fn: (err: Error) => void): unknown
}

export type TtsSocketFactory = (url: string, headers: Record<string, string>) => TtsSocket | Promise<TtsSocket>

async function defaultSocketFactory(url: string, headers: Record<string, string>): Promise<TtsSocket> {
  const { default: WebSocket } = await import('ws')
  return new WebSocket(url, { headers }) as unknown as TtsSocket
}

export interface SynthesizeOptions {
  apiKey: string
  text: string
  voice: TtsVoiceId | string
  model?: string
  url?: string
  socketFactory?: TtsSocketFactory
  timeoutMs?: number
  /** 文字发出去以后，不管成没成都报一次：计费字符数（服务端没给是 undefined） */
  onUsage?: (usage: { task: string; model: string; url: string; characters?: number }) => void
}

const toBuffer = (data: unknown): Buffer | null => {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (Array.isArray(data) && data.every((d) => Buffer.isBuffer(d))) return Buffer.concat(data as Buffer[])
  return null
}

/** 合成一段文字，返回 mp3 数据。失败时 Promise 被拒绝，错误信息是给运营看的中文 */
export async function synthesizeSpeech(options: SynthesizeOptions): Promise<Buffer> {
  const url = options.url ?? DEFAULT_TTS_URL
  if (!isTrustedTtsUrl(url)) throw new Error('合成地址不是阿里云的地址')
  const text = options.text.trim()
  if (!text) throw new Error('要合成的文字是空的')
  const model = options.model ?? DEFAULT_TTS_MODEL
  const timeoutMs = options.timeoutMs ?? 20_000
  const factory = options.socketFactory ?? defaultSocketFactory
  const taskId = randomUUID()
  const socket = await factory(url, { Authorization: `Bearer ${options.apiKey}` })

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let settled = false
    let textSent = false
    let characters: number | undefined
    const done = (err: Error | null, data?: Buffer): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (textSent) {
        try {
          options.onUsage?.({ task: taskId, model, url, characters })
        } catch {
          // 记账出错不影响合成
        }
      }
      try {
        socket.close()
      } catch {
        // 已经关了
      }
      if (err) reject(err)
      else resolve(data ?? Buffer.alloc(0))
    }
    const timer = setTimeout(() => done(new Error(`语音合成 ${timeoutMs / 1000} 秒没完成（检查网络）`)), timeoutMs)
    const send = (msg: unknown): void => {
      try {
        socket.send(JSON.stringify(msg))
      } catch (e) {
        done(new Error(`语音合成发送失败：${e instanceof Error ? e.message : String(e)}`))
      }
    }
    socket.on('open', () => {
      send({
        header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
        payload: {
          task_group: 'audio',
          task: 'tts',
          function: 'SpeechSynthesizer',
          model,
          parameters: { text_type: 'PlainText', voice: options.voice, format: TTS_FORMAT.format, sample_rate: TTS_FORMAT.sampleRate, volume: 50, rate: 1, pitch: 1 },
          input: {}
        }
      })
    })
    socket.on('message', (data, isBinary) => {
      if (settled) return
      if (isBinary) {
        const buf = toBuffer(data)
        if (buf) chunks.push(buf)
        return
      }
      let msg: { header?: { event?: string; error_code?: string; error_message?: string }; payload?: { usage?: { characters?: unknown } | null } }
      try {
        msg = JSON.parse(String(toBuffer(data)?.toString('utf8') ?? data))
      } catch {
        return
      }
      const event = msg.header?.event
      // 累计值，以最后一次为准
      const used = msg.payload?.usage?.characters
      if (typeof used === 'number') characters = used
      if (event === 'task-started') {
        textSent = true
        send({ header: { action: 'continue-task', task_id: taskId, streaming: 'duplex' }, payload: { input: { text } } })
        send({ header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' }, payload: { input: {} } })
      } else if (event === 'task-finished') {
        const audio = Buffer.concat(chunks)
        if (audio.length === 0) done(new Error('语音合成没有返回音频'))
        else done(null, audio)
      } else if (event === 'task-failed') {
        done(new Error(describeTtsError(msg.header?.error_code, msg.header?.error_message)))
      }
    })
    socket.on('error', (err) => done(new Error(`连不上语音合成服务：${err.message}`)))
    socket.on('close', (code) => done(new Error(code === 1000 ? '语音合成连接提前关闭了' : `语音合成连接断开（${code}）`)))
  })
}

export function describeTtsError(code = '', message = ''): string {
  if (/InvalidApiKey|Unauthorized|401/i.test(code + message)) return '语音服务密钥不对（DASHSCOPE_API_KEY）'
  if (/Arrearage|欠费/i.test(code + message)) return '阿里云账号欠费，语音合成用不了'
  if (/AccessDenied|NoPermission|403/i.test(code + message)) return `这个密钥没有开通语音合成（${code}）`
  if (/ModelNotFound|model/i.test(code) || /model/i.test(message)) return `语音合成模型不可用：${code} ${message}`.trim()
  return `语音合成失败：${[code, message].filter(Boolean).join(' ') || '未知错误'}`
}
