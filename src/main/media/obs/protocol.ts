/**
 * obs-websocket 5.x 协议里用到的那几条（OBS 28 及以上内置）。按官方文档：
 * https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md （2026-12-14 查的）
 *
 * - 子协议 obswebsocket.json（JSON 文本帧）；消息外层 { op, d }。
 * - 连上后服务端先发 Hello(op 0)：d.obsWebSocketVersion、d.rpcVersion、可选 d.authentication{challenge, salt}。
 * - 客户端回 Identify(op 1)：d.rpcVersion、可选 d.authentication、d.eventSubscriptions（位掩码）。
 *   鉴权：secret = base64(sha256(密码 + salt))；authentication = base64(sha256(secret + challenge))。
 * - 服务端回 Identified(op 2) 就算连上；之后 Event(op 5) 是事件，Request(op 6) / RequestResponse(op 7) 是请求和应答。
 * - 鉴权失败服务端以 4009 关连接。
 * 默认端口 4455 是 OBS 里“WebSocket 服务器设置”的默认值（协议文档没写端口）。
 */
import { createHash } from 'node:crypto'

export { DEFAULT_OBS_URL, obsUrlProblem } from './url'

export const OBS_SUBPROTOCOL = 'obswebsocket.json'
export const RPC_VERSION = 1

export const OP = { Hello: 0, Identify: 1, Identified: 2, Reidentify: 3, Event: 5, Request: 6, RequestResponse: 7 } as const

/** 只订阅用得到的：General（OBS 要退出）、Scenes（节目场景变了、场景列表变了）、MediaInputs（媒体播完） */
export const EVENT_SUBSCRIPTIONS = (1 << 0) | (1 << 2) | (1 << 8)

export const CLOSE = { AuthenticationFailed: 4009, NotIdentified: 4007, UnsupportedRpcVersion: 4010, SessionInvalidated: 4011 } as const

/** RequestStatus：成功 100，找不到资源（场景、来源不存在）600 */
export const STATUS = { Success: 100, ResourceNotFound: 600 } as const

export const MEDIA_RESTART = 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART'

/** 鉴权字符串（密码不出这个函数，也不进任何日志） */
export function obsAuthentication(password: string, salt: string, challenge: string): string {
  const secret = createHash('sha256').update(password + salt).digest('base64')
  return createHash('sha256').update(secret + challenge).digest('base64')
}

export interface ObsMessage {
  op: number
  d: Record<string, unknown>
}

export function parseObsMessage(raw: unknown): ObsMessage | null {
  try {
    const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : raw instanceof ArrayBuffer ? Buffer.from(raw).toString('utf8') : String(raw)
    const m = JSON.parse(text) as ObsMessage
    return m && typeof m.op === 'number' && typeof m.d === 'object' && m.d !== null ? m : null
  } catch {
    return null
  }
}
