/**
 * 本场配置（F0）的占位实现：只放在内存里。
 * C 路会换成：存盘、表格导入商品、脚本模板。
 */
import { DEFAULT_LIMITS, DEFAULT_VOICE, type SessionConfig } from '@shared/types'

export function defaultConfig(): SessionConfig {
  return {
    products: [],
    voice: DEFAULT_VOICE,
    timeline: [],
    levels: { F1: 'hint', F2: 'hint', F3: 'hint' },
    limits: DEFAULT_LIMITS
  }
}

export interface ConfigStore {
  get(): SessionConfig
  set(config: SessionConfig): void
  subscribe(listener: (config: SessionConfig) => void): () => void
  /** 弹文件选择框导入商品表；取消返回 null */
  importProducts(): Promise<SessionConfig | null>
}

export function createConfigStore(): ConfigStore {
  let config = defaultConfig()
  const listeners = new Set<(c: SessionConfig) => void>()
  return {
    get: () => config,
    set(next) {
      config = next
      listeners.forEach((l) => l(config))
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async importProducts() {
      return null
    }
  }
}
