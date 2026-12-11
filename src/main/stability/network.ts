/**
 * 断网检测（带防抖）。不 import electron：是否在线由调用方传进来的 isOnline 回答。
 *
 * - 连续 offlineConfirmMs 都读到“断网”才算断网（网络抖一下不算）；
 * - 断网之后，连续 onlineConfirmMs 都读到“在线”才算恢复（刚连上又掉不会来回切）。
 * 断网时做什么、恢复时做什么，由 onOffline / onOnline 决定（见 install.ts：断网接管 + 告警，恢复只清告警）。
 */

export interface NetworkWatchOptions {
  isOnline: () => boolean
  onOffline: () => void
  onOnline: () => void
  /** 多久读一次，默认 1 秒 */
  pollMs?: number
  /** 连续断网多久才算断网，默认 3 秒 */
  offlineConfirmMs?: number
  /** 连续在线多久才算恢复，默认 5 秒 */
  onlineConfirmMs?: number
  now?: () => number
}

export interface NetworkWatch {
  start(): void
  stop(): void
  /** 立刻读一次（定时器也是调它） */
  sample(): void
  /** 当前是否认定为断网 */
  isOffline(): boolean
}

export function createNetworkWatch(options: NetworkWatchOptions): NetworkWatch {
  const now = options.now ?? (() => Date.now())
  const pollMs = options.pollMs ?? 1000
  const offlineConfirmMs = options.offlineConfirmMs ?? 3000
  const onlineConfirmMs = options.onlineConfirmMs ?? 5000

  let offline = false
  /** 读数和当前认定不一致是从什么时候开始的 */
  let differSince: number | undefined
  let timer: ReturnType<typeof setInterval> | undefined

  const sample = (): void => {
    let online: boolean
    try {
      online = options.isOnline()
    } catch {
      // 读不出来就当这次没读，不改变认定
      return
    }
    if (online !== offline) {
      // 读数和认定一致
      differSince = undefined
      return
    }
    const at = now()
    differSince ??= at
    if (at - differSince < (offline ? onlineConfirmMs : offlineConfirmMs)) return
    offline = !offline
    differSince = undefined
    if (offline) options.onOffline()
    else options.onOnline()
  }

  return {
    start() {
      if (timer !== undefined) return
      sample()
      timer = setInterval(sample, pollMs)
    },
    stop() {
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
    },
    sample,
    isOffline: () => offline
  }
}
