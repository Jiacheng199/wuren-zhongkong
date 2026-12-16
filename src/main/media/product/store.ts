/**
 * 货号素材设置的读写：用户数据目录下的 media-product.json（和素材条目的 media-cues.json 分开存，
 * 因为“按商品找素材”面板和素材列表各有各的草稿，放在一份里保存时会互相覆盖）。
 * 先写临时文件再改名，断电不会留下半截 JSON。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { checkProductMedia, sanitizeProductMedia, type ProductCheckContext } from './settings'
import { defaultProductMediaSettings, type ProductMediaSettings, type ProductSaveResult } from './types'

export const PRODUCT_SETTINGS_FILE = 'media-product.json'

export interface ProductSettingsStore {
  get(): ProductMediaSettings
  save(raw: unknown): ProductSaveResult
  subscribe(listener: (s: ProductMediaSettings) => void): () => void
}

export function createProductSettingsStore(options: { dir: string; context: () => ProductCheckContext }): ProductSettingsStore {
  const path = join(options.dir, PRODUCT_SETTINGS_FILE)
  const listeners = new Set<(s: ProductMediaSettings) => void>()
  const load = (): ProductMediaSettings => {
    if (!existsSync(path)) return defaultProductMediaSettings()
    try {
      return sanitizeProductMedia(JSON.parse(readFileSync(path, 'utf8')))
    } catch (e) {
      console.warn('[product-media] 设置读不了，用默认设置:', e instanceof Error ? e.message : e)
      return defaultProductMediaSettings()
    }
  }
  let current = load()
  return {
    get: () => current,
    save(raw) {
      const next = sanitizeProductMedia(raw)
      const { errors, warnings } = checkProductMedia(next, options.context())
      if (errors.length) return { ok: false, settings: next, errors, warnings }
      mkdirSync(dirname(path), { recursive: true })
      const tmp = `${path}.tmp`
      writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
      renameSync(tmp, path)
      current = next
      for (const l of listeners) {
        try {
          l(next)
        } catch (e) {
          console.error('[product-media] 设置监听出错:', e)
        }
      }
      return { ok: true, settings: next, errors: [], warnings }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}
