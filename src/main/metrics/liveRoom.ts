/**
 * 旁观本场的场次号（RD-0082 返工）。
 *
 * 不带场次号打开的直播大屏整页是空的。百应页面自己每隔几秒就在请求网址里带着当前场次号，
 * 这里只看它发出的网址，不发请求，不读请求头、请求体和响应。
 * 场次号只放内存：不进日志、反馈、备份，也不发给界面。
 */

export const LIVE_ROOM_FILTER = { urls: ['https://buyin.jinritemai.com/api/anchor/livepc/*'] }

/** playinfo 和 smart_video_list 会带着别场的编号，只有这一个跟当前场次对得上 */
export const LIVE_ROOM_API = 'promotions_v2'
const API_PREFIX = '/api/anchor/livepc/'
const ROOM_ID = /^\d{15,20}$/
const MAX_SEEN = 12

function parseApi(raw: string): { url: URL; name: string } | undefined {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.hostname !== 'buyin.jinritemai.com' || !url.pathname.startsWith(API_PREFIX)) return undefined
    return { url, name: url.pathname.slice(API_PREFIX.length).replace(/\/+$/, '') }
  } catch {
    return undefined
  }
}

/** 场次号；`null` = 明确没在播（页面带的是 0）；`undefined` = 这条请求说明不了什么，保持现状 */
export function roomIdFromRequestUrl(raw: string): string | null | undefined {
  const api = parseApi(raw)
  if (api?.name !== LIVE_ROOM_API) return undefined
  const id = api.url.searchParams.get('room_id') ?? ''
  if (id === '0') return null
  return ROOM_ID.test(id) ? id : undefined
}

export interface LiveRoomDiag {
  /** 见过哪些接口、几次、最近一次带没带场次号。平台换了接口名时靠它看出该改认哪一个 */
  seen: { name: string; count: number; withRoom: boolean }[]
  /** 最近一次读到场次号的时间 */
  roomAt?: number
}

export interface LiveRoomWatch {
  getRoomId(since?: number): string | undefined
  getDiag(): LiveRoomDiag
  dispose(): void
}

type SendHeadersListener = (details: { url: string; webContentsId?: number }) => void

/**
 * 用 onSendHeaders：同一个会话每种事件只能挂一个监听，onCompleted 和 onErrorOccurred 已经被大屏的接口诊断占了。
 * `isWorkPage` 对百应原页和没有 id 的请求返回 true，别的标签返回 false。
 */
export function attachLiveRoomWatch(
  webRequest: { onSendHeaders?(filter: { urls: string[] }, listener: SendHeadersListener | null): void } | undefined,
  isWorkPage: (webContentsId?: number) => boolean,
  onChange: (roomId: string | undefined) => void,
  now: () => number = Date.now
): LiveRoomWatch {
  let roomId: string | undefined
  let roomAt: number | undefined
  let disposed = false
  const seen = new Map<string, { count: number; withRoom: boolean }>()

  const remember = (raw: string): void => {
    const api = parseApi(raw)
    if (!api) return
    const name = api.name.replace(/\d{6,}/g, ':id').slice(0, 40)
    let entry = seen.get(name)
    if (!entry) {
      // 给要认的那一个留着位置，免得名单先被别的接口占满
      if (seen.size >= (name === LIVE_ROOM_API ? MAX_SEEN : MAX_SEEN - 1)) return
      seen.set(name, (entry = { count: 0, withRoom: false }))
    }
    entry.count++
    entry.withRoom = [...api.url.searchParams].some(([key, value]) => /room/i.test(key) && ROOM_ID.test(value))
  }

  const listener: SendHeadersListener = (details) => {
    // 主进程里没接住的异常会触发一键接管，这里的错就地吞掉
    try {
      if (disposed || !isWorkPage(details.webContentsId)) return
      remember(details.url)
      const next = roomIdFromRequestUrl(details.url)
      if (next === undefined) return
      if (next !== null) roomAt = now()
      if ((next ?? undefined) === roomId) return
      roomId = next ?? undefined
      onChange(roomId)
    } catch (err) {
      console.error('[live-room] 旁观场次号出错', err instanceof Error ? err.name : typeof err)
    }
  }
  try {
    webRequest?.onSendHeaders?.(LIVE_ROOM_FILTER, listener)
  } catch (err) {
    console.error('[live-room] 没挂上', err instanceof Error ? err.name : typeof err)
  }

  return {
    getRoomId: (since) => since === undefined || (roomAt !== undefined && roomAt >= since) ? roomId : undefined,
    getDiag: () => ({
      seen: [...seen].map(([name, entry]) => ({ name, ...entry })),
      ...(roomAt !== undefined ? { roomAt } : {})
    }),
    dispose() {
      if (disposed) return
      disposed = true
      try {
        webRequest?.onSendHeaders?.(LIVE_ROOM_FILTER, null)
      } catch {
        // 会话已经销毁
      }
    }
  }
}
