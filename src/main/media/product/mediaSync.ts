import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import {
  checkMediaEntries, MEDIA_CHUNK, MEDIA_PAGE, MEDIA_RULES, MEDIA_SYNC_ERRORS,
  type MediaEntry, type MediaHead, type MediaPeer, type MediaSyncStatus
} from '@shared/mediaLibrary'
import { createMediaCache, type CachedMedia } from './mediaCache'
import type { ProductMediaSettings } from './types'

type Options = {
  dir: string
  getSettings: () => ProductMediaSettings
  isLive: () => boolean
  protected: (path: string) => boolean
  publish: (cache: CachedMedia | undefined) => void
  onChange: () => void
}
type Request = NonNullable<MediaPeer['request']>
type Ready = Extract<MediaHead, { state: 'ready' }>
const recheckMs = 5 * 60_000
const stale = Symbol('stale')
const invalid = () => Object.assign(new Error(), { code: 'EINVAL' })

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, Math.ceil(ms))
    function abort() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

function message(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOSPC' || code === 'EBADMSG' || code === 'EACCES' || code === 'EINVAL'
    ? MEDIA_SYNC_ERRORS[code] : MEDIA_SYNC_ERRORS.fallback
}

function validate(head: Ready) {
  const { files, bytes, rev } = head
  if (!Number.isSafeInteger(files) || files < 0 || files > MEDIA_RULES.maxScanFiles ||
      !Number.isSafeInteger(bytes) || bytes < files || typeof rev !== 'string' || !/^[a-f0-9]{64}$/.test(rev)) throw invalid()
  if (!files && (bytes || rev !== createHash('sha256').update('[]').digest('hex'))) throw invalid()
}

async function manifest(head: Ready, request: Request, signal: AbortSignal, options: Options) {
  const { files, bytes, rev } = head
  const entries: MediaEntry[] = []
  let total = 0
  // 逐页计算完整 JSON 数组的摘要，避免在主进程一次拼接整份清单。
  const hash = createHash('sha256').update('[')
  // 清空缓存也要取第一页，让 Mac 在删除生效前重新核对目录。
  do {
    signal.throwIfAborted()
    const page = await request({ op: 'page', rev, offset: entries.length }, signal)
    if (page?.op === 'stale') throw stale
    if (page?.op !== 'page' || !Array.isArray(page.entries) || (files > 0 && !page.entries.length) ||
        page.entries.length > Math.min(MEDIA_PAGE, files - entries.length)) throw invalid()
    try { total += checkMediaEntries(page.entries) } catch { throw invalid() }
    if (total > bytes) throw invalid()
    const clean = page.entries.map(({ rel, size, sha256 }) => ({ rel, size, sha256 }))
    const json = JSON.stringify(clean)
    if (entries.length) hash.update(',')
    hash.update(json.slice(1, -1))
    entries.push(...clean)
    if (options.isLive()) await pace(Buffer.byteLength(json) * 4 / 3, options, signal)
    else await setImmediate()
  } while (entries.length < files)
  if (hash.update(']').digest('hex') !== rev || total !== bytes) throw invalid()
  return entries
}

function pace(bytes: number, options: Options, signal: AbortSignal) {
  return pause(bytes * 1000 / (options.getSettings().liveLimitMBps * 1_000_000), signal)
}

function downloader(rev: string, request: Request, signal: AbortSignal, options: Options) {
  return async (entry: MediaEntry, offset: number) => {
    const bytes = Math.min(MEDIA_CHUNK, entry.size - offset)
    // 分块和加密信封各做一次 base64。每块单独等，不在系统忙过后补发流量。
    if (options.isLive()) await pace(bytes * 16 / 9, options, signal)
    const reply = await request({ op: 'chunk', rev, sha256: entry.sha256, offset }, signal)
    if (reply?.op === 'stale') throw stale
    if (reply?.op !== 'chunk' || typeof reply.data !== 'string' || reply.data.length > Math.ceil(bytes / 3) * 4) throw invalid()
    const data = Buffer.from(reply.data, 'base64')
    if (!data.length || data.length > bytes || data.toString('base64') !== reply.data) throw invalid()
    return data
  }
}

export function createMediaSync(options: Options) {
  let peer: MediaPeer | undefined
  let activeId: string | undefined
  let cache: ReturnType<typeof createMediaCache> | undefined
  let snapshot: CachedMedia | undefined
  let needsRepair = false
  let state: MediaSyncStatus = { phase: 'unpaired', files: 0, bytes: 0 }
  let generation: AbortController | undefined
  let stopped = false
  let checkAt = 0
  let checkedCursor = ''
  let counts = { files: 0, bytes: 0 }
  let disk = Promise.resolve()
  let collecting = false

  // 只串行化同一缓存上的读写和回收，播放结束不必等待后台长轮询。
  function exclusive<T>(task: () => Promise<T>) {
    const result = disk.then(task)
    disk = result.then(() => {}, () => {})
    return result
  }

  function collect() {
    if (!cache || collecting || stopped) return
    collecting = true
    const owner = cache
    void exclusive(async () => {
      collecting = false
      if (owner === cache && !stopped) await owner.collect()
    })
  }

  function report(status: MediaSyncStatus) {
    if (JSON.stringify(status) === JSON.stringify(state)) return
    state = status
    options.onChange()
  }

  function publish(next: CachedMedia | undefined) {
    if (snapshot?.rev === next?.rev && snapshot?.entries.length === next?.entries.length &&
        !next?.entries.some((e, i) => e.token !== snapshot?.entries[i]?.token)) return
    snapshot = next
    counts = { files: next?.entries.length ?? 0, bytes: next?.entries.reduce((n, e) => n + e.size, 0) ?? 0 }
    options.publish(next)
  }

  async function run(owner: NonNullable<typeof cache>, request: Request | undefined, signal: AbortSignal) {
    let cursor = ''
    let backoff = 1000
    async function update(task: () => Promise<CachedMedia | undefined>) {
      await exclusive(async () => {
        signal.throwIfAborted()
        const next = await task()
        // 已提交的清单属于缓存。断线后也须先发布再回收，换配对或切本地则丢弃。
        if (owner !== cache || stopped) return
        needsRepair = !!next?.damaged || (!next && !!snapshot)
        if (!needsRepair || !snapshot) publish(next)
        checkAt = Date.now() + recheckMs
        collect()
      })
      signal.throwIfAborted()
    }
    // 等上一次提交交接完毕，避免用旧快照判断新连接的版本和数量。
    await disk
    while (!signal.aborted) {
      try {
        if (!checkAt || (!request && Date.now() >= checkAt)) await update(owner.load)
        if (!request) {
          if (needsRepair) report({ phase: 'error', error: MEDIA_SYNC_ERRORS.EINVAL, ...counts })
          else report({ phase: peer?.unsupported ? 'unsupported' : 'offline', ...counts })
          return
        }
        const start = Date.now()
        const notice = await request({ op: 'watch', cursor }, signal)
        signal.throwIfAborted()
        if (notice?.op !== 'notice' || !notice.head || typeof notice.cursor !== 'string' || !notice.cursor || notice.cursor.length > 512) throw invalid()
        const { head } = notice
        const previous = cursor
        cursor = notice.cursor
        if (head.state === 'ready') {
          validate(head)
          // 跨断线保留上次成功的游标，补收离线期间的重试请求。
          const retry = checkedCursor && checkedCursor !== cursor
          if (head.rev === snapshot?.rev && (retry || Date.now() >= checkAt)) await update(owner.load)
          if (needsRepair || snapshot?.rev !== head.rev) {
            report({ phase: 'checking', ...counts })
            const entries = await manifest(head, request, signal, options)
            const fetch = downloader(head.rev, request, signal, options)
            let nextProgress = 0
            await update(() => owner.apply(head.rev, entries, fetch, (done, total) => {
              if (signal.aborted || Date.now() < nextProgress) return
              nextProgress = Date.now() + 500
              report({ phase: 'downloading', done, total, ...counts })
            }, signal))
          }
          if (head.files !== counts.files || head.bytes !== counts.bytes) throw invalid()
          checkedCursor = cursor
          report({ phase: 'ready', ...counts })
        } else if (head.state === 'unavailable') {
          report({ phase: 'error', error: MEDIA_SYNC_ERRORS.source, ...counts })
        } else if (head.state === 'unset' || head.state === 'scanning') {
          report({ phase: 'waiting', ...counts })
        } else throw invalid()
        backoff = 1000
        // 后台正常会等待变更或超时，异常的即时应答也不能使请求空转。
        const rest = (previous === cursor ? 1000 : 250) - (Date.now() - start)
        if (previous && rest > 0) await pause(rest, signal)
      } catch (error) {
        if (signal.aborted) return
        if (error === stale) report({ phase: 'checking', ...counts })
        else report({ phase: 'error', error: message(error), ...counts })
        cursor = ''
        await pause(backoff, signal).catch(() => {})
        backoff = Math.min(20_000, backoff * 2)
      }
    }
  }

  function restart() {
    if (stopped) return
    generation?.abort()
    const local = options.getSettings().source === 'local'
    const id = local ? undefined : peer?.id
    if (activeId !== id) {
      activeId = id
      cache = undefined
      needsRepair = false
      checkAt = 0
      checkedCursor = ''
      publish(undefined)
    }
    if (!id) {
      report({ phase: local ? 'local' : 'unpaired', files: 0, bytes: 0 })
      return
    }
    try {
      cache ??= createMediaCache({ dir: options.dir, peerId: id, protected: options.protected })
    } catch (error) {
      report({ phase: 'error', error: message(error), ...counts })
      return
    }
    generation = new AbortController()
    report({ phase: 'checking', ...counts })
    void run(cache, peer?.request, generation.signal)
  }

  return {
    status: () => state,
    canUseLocal: () => !activeId || (checkAt > 0 && !snapshot),
    setPeer(next: MediaPeer | undefined) {
      if (peer?.id === next?.id && peer?.request === next?.request && peer?.unsupported === next?.unsupported && generation) return
      peer = next
      restart()
    },
    settingsChanged() {
      if ((options.getSettings().source === 'local') !== (state.phase === 'local')) restart()
    },
    retry() {
      if (state.phase === 'downloading' || state.phase === 'checking') return
      checkAt = 0
      checkedCursor = ''
      restart()
    },
    collect,
    stop() {
      stopped = true
      generation?.abort()
      return disk
    }
  }
}
