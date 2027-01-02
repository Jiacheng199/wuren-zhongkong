import { isDeepStrictEqual } from 'node:util'
import { ROI_FRESH_MS, type LiveRoiView } from '@shared/liveRoi'
import { selectLiveRoi } from './liveRoi'

type Denied = 'login' | 'forbidden'
type Options = {
  read(origin: string, signal: AbortSignal): Promise<{ status: 'ok'; payload: unknown } | { status: Denied | 'offline' }>
  onChange(view: LiveRoiView): void
}

export function createRoiMonitor({ read, onChange }: Options) {
  let view: LiveRoiView = { status: 'off' }
  let target: { origin: string; liveStartedAt: number; roomId: string; nextAt: number } | undefined
  let denied: { origin: string; status: Denied } | undefined
  let pending: AbortController | undefined
  let timeout: NodeJS.Timeout | undefined
  let expiry: NodeJS.Timeout | undefined

  async function publish(next: LiveRoiView) {
    if (isDeepStrictEqual(view, next)) return
    view = next
    clearTimeout(expiry)
    if (next.status === 'data') {
      expiry = setTimeout(expire, next.observedAt + ROI_FRESH_MS - Date.now())
    }
    try {
      await onChange(next)
    } catch {
      // 控制台可能已关闭，推送失败不能打断直播。
    }
  }

  // 电脑休眠后，读取和刷新可能先于过期计时器恢复。
  function expire() {
    if (view.status === 'data' && Date.now() - view.observedAt >= ROI_FRESH_MS) void publish({ status: 'stale' })
  }

  function cancel() {
    clearTimeout(timeout)
    pending?.abort()
    pending = undefined
  }

  function stop(status: 'off' | 'idle' | 'waiting' | Denied) {
    cancel()
    target = undefined
    void publish({ status })
  }

  async function poll(origin: string, roomId: string) {
    const request = new AbortController()
    pending = request
    timeout = setTimeout(() => {
      cancel()
      void publish({ status: 'offline' })
    }, 8_000)

    let next: LiveRoiView
    try {
      const result = await read(origin, request.signal)
      next = result.status === 'ok' ? selectLiveRoi(result.payload, roomId, Date.now()) : { status: result.status }
    } catch {
      next = { status: 'offline' }
    }
    // 换场再切回时，场次号相同也不能接收上次请求的结果。
    if (request.signal.aborted) return
    clearTimeout(timeout)
    pending = undefined
    if (next.status === 'login' || next.status === 'forbidden') denied = { origin, status: next.status }
    void publish(next)
  }

  function step(origin: string | undefined, liveStartedAt: number | undefined, roomId: string | undefined, ready = true) {
    if (!origin) return stop('off')
    if (!ready) return stop('login')
    if (liveStartedAt === undefined || !Number.isFinite(liveStartedAt)) return stop('idle')
    if (typeof roomId !== 'string' || !/^\d{15,20}$/.test(roomId)) return stop('waiting')
    if (denied?.origin === origin) return stop(denied.status)

    if (target?.origin !== origin || target.liveStartedAt !== liveStartedAt || target.roomId !== roomId) {
      cancel()
      target = { origin, liveStartedAt, roomId, nextAt: 0 }
      void publish({ status: 'loading' })
    }
    expire()
    const now = Date.now()
    if (pending || now < target.nextAt) return
    target.nextAt = now + 30_000
    void poll(origin, roomId)
  }

  return {
    step,
    reset() {
      denied = undefined
      stop('off')
    },
    get() {
      expire()
      return view
    }
  }
}
