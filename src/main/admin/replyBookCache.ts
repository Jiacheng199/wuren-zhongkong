import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readReplySnapshot, type ReplySnapshot } from '@shared/replyBook'
import { LIMIT, seal, unseal, type pair } from './wire'

export function createReplyBookCache(dir: string, peer: ReturnType<typeof pair>, restore: boolean) {
  const file = join(dir, 'admin-reply-book.bin')
  const context = 'reply-book/' + peer.ip
  let current: ReplySnapshot | undefined
  let error: string | undefined

  // 只有重启才读缓存。重新配对时即使粘贴了同一个码，也要等后台重新下发。
  if (!restore) rmSync(file, { force: true })
  else if (existsSync(file)) {
    try {
      if (statSync(file).size > LIMIT) throw new Error('缓存过大')
      current = readReplySnapshot(unseal(peer.key, context, readFileSync(file, 'utf8')))
    } catch {
      error = '共享知识库缓存读不出来，等待重新同步'
    }
  }

  return {
    get current() { return current },
    get error() { return error },
    apply(value: unknown) {
      let next: ReplySnapshot
      try {
        next = readReplySnapshot(value)
      } catch {
        error = '共享知识库校验失败，请检查 Mac 后台发布的内容'
        return
      }
      try {
        writeFileSync(file + '.tmp', seal(peer.key, context, next), { mode: 0o600 })
        renameSync(file + '.tmp', file)
        current = next
        error = undefined
      } catch {
        error = '共享知识库保存失败，请检查磁盘空间和写入权限'
      }
    }
  }
}
