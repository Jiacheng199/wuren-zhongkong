import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/** OBS 可能在应用退出后继续读文件。每个来源只记正在换入和准备换回的缓存文件。 */
type Pin = { server: string; input: string; files: string[] }
const cacheName = /^[a-f0-9]{32}\/[a-f0-9]{64}-[a-f0-9]{16}\.(mp4|webm|mp3|wav|m4a)$/
const serverId = (url: string) => createHash('sha256').update(url).digest('hex')

export function createMediaPins(dir: string, onRelease: () => void) {
  const file = join(dir, 'media-pins.json')
  const pins = new Map<string, Pin>()
  let root = join(dir, 'product-media')
  let unreadable = false
  try {
    root = join(realpathSync(dir), 'product-media')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(saved)) throw new Error()
    for (const { server, input, files } of saved) {
      const key = server + '/' + input
      if (typeof server !== 'string' || !/^[a-f0-9]{64}$/.test(server) || typeof input !== 'string' || !input || pins.has(key)) throw new Error()
      if (!Array.isArray(files) || !files.length || files.length > 2 || !files.every((f) => typeof f === 'string' && cacheName.test(f))) throw new Error()
      pins.set(key, { server, input, files })
    }
  } catch (e) {
    // 记录损坏时宁可暂停缓存清理，不能把还在 OBS 的文件当作无主文件。
    unreadable = (e as NodeJS.ErrnoException).code !== 'ENOENT'
    if (unreadable) console.warn('[product-media] OBS 文件记录读不了，暂不清理缓存')
  }

  const cached = (path: string): string[] => {
    if (!path) return []
    const name = relative(root, path).split(sep).join('/').toLowerCase()
    return cacheName.test(name) ? [name] : []
  }
  const update = (pin: Pin): void => {
    const key = pin.server + '/' + pin.input
    const before = pins.get(key)
    if (!before && !pin.files.length) return
    if (pin.files.length) pins.set(key, pin)
    else pins.delete(key)
    // 文件相同也更新对象身份，避免重连时的旧回话释放新一轮播放。
    if (before && before.files.join() === pin.files.join()) return
    const temp = file + '.' + randomUUID()
    try {
      writeFileSync(temp, JSON.stringify([...pins.values()]), { flag: 'wx', flush: true, mode: 0o600 })
      renameSync(temp, file)
    } catch {
      if (before) pins.set(key, before)
      else pins.delete(key)
      try {
        rmSync(temp, { force: true })
      } catch {
        // 下次另用临时文件
      }
      // 释放失败只会多保留旧文件。新增保护失败时不能把文件交给 OBS。
      if (pin.files.some((f) => !before?.files.includes(f))) throw new Error('保存 OBS 素材使用记录失败，请检查磁盘空间和目录权限')
      return
    }
    if (before?.files.some((f) => !pin.files.includes(f))) {
      try {
        onRelease()
      } catch {
        console.warn('[product-media] 未能通知清理旧缓存')
      }
    }
  }

  return {
    protected(path: string): boolean {
      if (unreadable) return true
      if (!pins.size) return false
      const [name] = cached(path)
      if (!name) return false
      for (const pin of pins.values()) if (pin.files.includes(name)) return true
      return false
    },
    hold(url: string, input: string, original: string, next: string) {
      const files = cached(next)
      if (unreadable) {
        if (files.length) throw new Error('读不到 OBS 素材使用记录，画面没切')
        return
      }
      const restore = cached(original)
      if (!pins.size && !files.length && !restore.length) return
      const prior = { server: serverId(url), input, files: restore }
      const pin = { ...prior, files: [...new Set([...prior.files, ...files])] }
      update(pin)
      if (pin.files.length) return () => update(prior)
    },
    reconcile(url: string, read: (input: string) => Promise<string>) {
      if (unreadable || !pins.size) return
      const server = serverId(url)
      for (const [key, pin] of pins) {
        if (pin.server !== server) continue
        read(pin.input).then((path) => {
          if (pins.get(key) === pin) update({ ...pin, files: cached(path) })
        }).catch(() => undefined)
      }
    }
  }
}
