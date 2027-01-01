/**
 * 和一个 OBS 的连接（obs-websocket 5.x）。一个连接对象对应一份设置（地址 + 密码），
 * 以后多个直播间各连一个 OBS 时，每个直播间建一个。
 *
 * - 设置里打开就连；断线按退避重连（1、2、4…最多 15 秒）。密码不对（4009）、OBS 要密码但软件里没填，不重连，等运营改。
 * - 这是本机连接、不计费，开着软件就可以连（不受“没开播不用收费接口”限制）。
 * - 只用来：读版本、读场景列表、读 / 切节目场景、重启媒体来源、读媒体时长、听事件。
 * - 密码只在算鉴权字符串时用一下，不进状态、不进日志、不进错误信息。
 *
 * 错误处理：主进程里没人接的异常会触发一键接管，所以 WebSocket 回调、定时器全部就地接住；
 * request() 失败只会让返回的 Promise 被拒绝（调用方接住）。
 */
import { randomUUID } from 'node:crypto'
import type { Timers } from '../controller'
import { realTimers } from '../controller'
import { CLOSE, EVENT_SUBSCRIPTIONS, OBS_SUBPROTOCOL, OP, RPC_VERSION, obsAuthentication, parseObsMessage } from './protocol'
import { DEFAULT_OBS_URL, obsUrlProblem } from './url'

/** ws 库的 WebSocket 刚好满足这个形状；测试里换成假的 */
export interface ObsSocket {
  send(data: string): void
  close(code?: number): void
  on(event: 'open', fn: () => void): unknown
  on(event: 'message', fn: (data: unknown, isBinary: boolean) => void): unknown
  on(event: 'close', fn: (code: number, reason: unknown) => void): unknown
  on(event: 'error', fn: (err: Error) => void): unknown
}
export type ObsSocketFactory = (url: string, protocols: string[]) => ObsSocket | Promise<ObsSocket>

async function defaultSocketFactory(url: string, protocols: string[]): Promise<ObsSocket> {
  const { default: WebSocket } = await import('ws')
  return new WebSocket(url, protocols, { handshakeTimeout: 5000 }) as unknown as ObsSocket
}

class MockObsBlocked extends Error {}

export const mockPageSocketFactory: ObsSocketFactory = (url, protocols) => {
  if (new URL(url).origin === DEFAULT_OBS_URL) throw new MockObsBlocked('模拟模式下不连接本机默认的 OBS，请用其他端口测试')
  return defaultSocketFactory(url, protocols)
}

export type ObsState = 'off' | 'connecting' | 'connected' | 'reconnecting' | 'authFailed'

export interface ObsStatus {
  state: ObsState
  url: string
  /** 给运营看的一句话（为什么没连上） */
  message?: string
  obsVersion?: string
  wsVersion?: string
}

export interface ObsConnectionSettings {
  enabled: boolean
  url: string
}

export class ObsRequestError extends Error {
  constructor(
    message: string,
    readonly code: number
  ) {
    super(message)
  }
}

export interface ObsConnectionOptions {
  getSettings(): ObsConnectionSettings
  /** 密码原文（没填为 undefined） */
  getPassword(): string | undefined
  socketFactory?: ObsSocketFactory
  timers?: Timers
  requestTimeoutMs?: number
  reconnectBaseMs?: number
  reconnectMaxMs?: number
  onStatus?(status: ObsStatus): void
}

export interface ObsConnection {
  /** 按设置连上（没打开就什么都不做） */
  start(): void
  /** 设置或密码改了：断开重连 */
  restart(): void
  stop(): void
  status(): ObsStatus
  request<T = Record<string, unknown>>(requestType: string, requestData?: Record<string, unknown>): Promise<T>
  /** 听事件；返回取消函数 */
  onEvent(listener: (eventType: string, data: Record<string, unknown>) => void): () => void
  /** 连上（Identified）以后回调；返回取消函数 */
  onConnected(listener: () => void): () => void
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 状态说明里“几秒后重连”前面的分隔；去掉它就是不带重连信息的原因（测试连接、告警里用） */
export const RETRY_SEP = '；'
export const withoutRetry = (message: string): string => message.replace(/；\d+ 秒后重连$/, '')

export function createObsConnection(options: ObsConnectionOptions): ObsConnection {
  const timers = options.timers ?? realTimers
  const factory = options.socketFactory ?? defaultSocketFactory
  const requestTimeoutMs = options.requestTimeoutMs ?? 5000
  const baseMs = options.reconnectBaseMs ?? 1000
  const maxMs = options.reconnectMaxMs ?? 15_000

  let socket: ObsSocket | null = null
  /** 每次连接一个代号：旧连接的回调晚到时认得出来，不处理 */
  let gen = 0
  let attempt = 0
  let retryTimer: unknown
  let status: ObsStatus = { state: 'off', url: options.getSettings().url }
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: unknown }>()
  const eventListeners = new Set<(type: string, data: Record<string, unknown>) => void>()
  const connectedListeners = new Set<() => void>()

  const setStatus = (next: ObsStatus): void => {
    status = next
    try {
      options.onStatus?.(status)
    } catch (e) {
      console.error('[obs] 状态回调出错:', errText(e))
    }
  }

  const rejectAll = (message: string): void => {
    for (const [id, p] of pending) {
      timers.clearTimeout(p.timer)
      p.reject(new ObsRequestError(message, 0))
      pending.delete(id)
    }
  }

  const closeSocket = (): void => {
    const s = socket
    socket = null
    gen++
    if (s) {
      try {
        s.close(1000)
      } catch {
        // 已经关了
      }
    }
  }

  const clearRetry = (): void => {
    if (retryTimer !== undefined) timers.clearTimeout(retryTimer)
    retryTimer = undefined
  }

  const scheduleRetry = (message: string): void => {
    clearRetry()
    const settings = options.getSettings()
    if (!settings.enabled) return
    const delay = Math.min(maxMs, baseMs * 2 ** attempt)
    attempt++
    setStatus({ state: 'reconnecting', url: settings.url, message: `${message}${RETRY_SEP}${Math.round(delay / 1000)} 秒后重连` })
    retryTimer = timers.setTimeout(() => {
      retryTimer = undefined
      connect()
    }, delay)
  }

  const send = (s: ObsSocket, op: number, d: Record<string, unknown>): void => {
    s.send(JSON.stringify({ op, d }))
  }

  function connect(): void {
    clearRetry()
    closeSocket()
    const settings = options.getSettings()
    if (!settings.enabled) {
      setStatus({ state: 'off', url: settings.url })
      return
    }
    const urlProblem = obsUrlProblem(settings.url)
    if (urlProblem) {
      setStatus({ state: 'authFailed', url: settings.url, message: urlProblem })
      return
    }
    const myGen = ++gen
    setStatus({ state: attempt > 0 ? 'reconnecting' : 'connecting', url: settings.url, ...(attempt > 0 ? { message: status.message } : {}) })
    const alive = (): boolean => myGen === gen
    let identified = false
    /** 鉴权方面的失败：不重连 */
    let fatal: string | undefined

    Promise.resolve()
      .then(() => factory(settings.url, [OBS_SUBPROTOCOL]))
      .then((s) => {
        if (!alive()) {
          try {
            s.close(1000)
          } catch {
            // 忽略
          }
          return
        }
        socket = s
        s.on('message', (data) => {
          if (!alive()) return
          try {
            const msg = parseObsMessage(data)
            if (!msg) return
            if (msg.op === OP.Hello) {
              const auth = msg.d['authentication'] as { challenge?: string; salt?: string } | undefined
              const d: Record<string, unknown> = { rpcVersion: RPC_VERSION, eventSubscriptions: EVENT_SUBSCRIPTIONS }
              if (auth && typeof auth.challenge === 'string' && typeof auth.salt === 'string') {
                const password = options.getPassword()
                if (!password) {
                  fatal = 'OBS 设了 WebSocket 密码，软件里还没填'
                  closeSocket()
                  setStatus({ state: 'authFailed', url: settings.url, message: fatal })
                  return
                }
                d['authentication'] = obsAuthentication(password, auth.salt, auth.challenge)
              }
              send(s, OP.Identify, d)
            } else if (msg.op === OP.Identified) {
              identified = true
              attempt = 0
              setStatus({ state: 'connected', url: settings.url })
              // 读一下版本，给界面看
              connection
                .request<{ obsVersion?: string; obsWebSocketVersion?: string }>('GetVersion')
                .then((v) => {
                  if (alive()) setStatus({ ...status, ...(v.obsVersion ? { obsVersion: v.obsVersion } : {}), ...(v.obsWebSocketVersion ? { wsVersion: v.obsWebSocketVersion } : {}) })
                })
                .catch(() => undefined)
              for (const l of connectedListeners) {
                try {
                  l()
                } catch (e) {
                  console.error('[obs] 连上回调出错:', errText(e))
                }
              }
            } else if (msg.op === OP.Event) {
              const type = String(msg.d['eventType'] ?? '')
              const data = (msg.d['eventData'] ?? {}) as Record<string, unknown>
              for (const l of eventListeners) {
                try {
                  l(type, data)
                } catch (e) {
                  console.error('[obs] 事件回调出错:', errText(e))
                }
              }
            } else if (msg.op === OP.RequestResponse) {
              const id = String(msg.d['requestId'] ?? '')
              const p = pending.get(id)
              if (!p) return
              pending.delete(id)
              timers.clearTimeout(p.timer)
              const st = (msg.d['requestStatus'] ?? {}) as { result?: boolean; code?: number; comment?: string }
              if (st.result) p.resolve(msg.d['responseData'] ?? {})
              else p.reject(new ObsRequestError(st.comment || `OBS 拒绝了请求（${st.code ?? '?'}）`, Number(st.code) || 0))
            }
          } catch (e) {
            console.error('[obs] 处理消息出错:', errText(e))
          }
        })
        s.on('error', () => {
          // 详细原因在 close 里处理；这里只是不让它变成没人接的错误
        })
        s.on('close', (code) => {
          if (!alive()) return
          socket = null
          gen++
          rejectAll('和 OBS 的连接断了')
          if (fatal) return
          if (code === CLOSE.AuthenticationFailed) {
            setStatus({ state: 'authFailed', url: settings.url, message: 'OBS 的 WebSocket 密码不对' })
            return
          }
          if (code === CLOSE.UnsupportedRpcVersion) {
            setStatus({ state: 'authFailed', url: settings.url, message: 'OBS 的 WebSocket 版本太旧，要 OBS 28 及以上' })
            return
          }
          scheduleRetry(identified ? '和 OBS 的连接断了' : `连不上 OBS（${settings.url}）。请确认 OBS 开着，并且在“工具 → WebSocket 服务器设置”里打开了服务`)
        })
      })
      .catch((e: unknown) => {
        if (!alive()) return
        if (e instanceof MockObsBlocked) {
          setStatus({ state: 'authFailed', url: settings.url, message: e.message })
          return
        }
        scheduleRetry(`连不上 OBS（${settings.url}）：${errText(e)}`)
      })
  }

  const connection: ObsConnection = {
    start() {
      attempt = 0
      connect()
    },
    restart() {
      attempt = 0
      rejectAll('OBS 设置改了，重新连接')
      connect()
    },
    stop() {
      clearRetry()
      rejectAll('OBS 连接已关闭')
      closeSocket()
      setStatus({ state: 'off', url: options.getSettings().url })
    },
    status: () => status,
    request<T>(requestType: string, requestData?: Record<string, unknown>): Promise<T> {
      const s = socket
      if (!s || status.state !== 'connected') return Promise.reject(new ObsRequestError('OBS 没连上', 0))
      const requestId = randomUUID()
      return new Promise<T>((resolve, reject) => {
        const timer = timers.setTimeout(() => {
          if (pending.delete(requestId)) reject(new ObsRequestError(`OBS ${Math.round(requestTimeoutMs / 1000)} 秒没回应`, 0))
        }, requestTimeoutMs)
        pending.set(requestId, { resolve: resolve as (v: unknown) => void, reject, timer })
        try {
          send(s, OP.Request, { requestType, requestId, ...(requestData ? { requestData } : {}) })
        } catch (e) {
          pending.delete(requestId)
          timers.clearTimeout(timer)
          reject(new ObsRequestError(`发给 OBS 失败：${errText(e)}`, 0))
        }
      })
    },
    onEvent(listener) {
      eventListeners.add(listener)
      return () => eventListeners.delete(listener)
    },
    onConnected(listener) {
      connectedListeners.add(listener)
      return () => connectedListeners.delete(listener)
    }
  }
  return connection
}
