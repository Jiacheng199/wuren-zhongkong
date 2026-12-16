/**
 * 飞书群机器人的地址：等同密钥，用系统的加密存储（safeStorage）加密后存在用户数据目录的 feedback-settings.json。
 * 只写不读：界面只知道“填没填”。不进开播配置文件、不进日志、不进仓库。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SafeStorageLike } from '../backup/settings'
import { checkWebhook } from './feishu'

export interface WebhookStore {
  has(): boolean
  canStore(): boolean
  /** 原文。只在主进程里发请求、抹密钥时用 */
  get(): string | undefined
  /** 空字符串 = 清除。不合格时抛出给运营看的话（不含地址） */
  set(url: string): void
}

export function createWebhookStore(options: { dir: string; safeStorage: SafeStorageLike }): WebhookStore {
  const file = join(options.dir, 'feedback-settings.json')
  const canStore = (): boolean => {
    try {
      return options.safeStorage.isEncryptionAvailable()
    } catch {
      return false
    }
  }
  const get = (): string | undefined => {
    try {
      const { webhook } = JSON.parse(readFileSync(file, 'utf8')) as { webhook?: unknown }
      return typeof webhook === 'string' && canStore() ? options.safeStorage.decryptString(Buffer.from(webhook, 'base64')) || undefined : undefined
    } catch {
      // 没填过、文件坏了、换了电脑解不开：都当作没填
      return undefined
    }
  }
  return {
    has: () => get() !== undefined,
    canStore,
    get,
    set(raw) {
      if (!raw.trim()) return rmSync(file, { force: true })
      const url = checkWebhook(raw)
      if (!canStore()) throw new Error('这台电脑现在不能加密保存，所以没有保存')
      mkdirSync(options.dir, { recursive: true })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify({ webhook: options.safeStorage.encryptString(url).toString('base64') }), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, file)
    }
  }
}
