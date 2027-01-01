/** 货号素材设置的整理和校验（纯函数，界面里也用） */
import { normalizeCueText } from '../match'
import { PRODUCT_LIMITS, defaultProductMediaSettings, type ProductMediaSettings, type ProductMediaType, type ProductMediaView } from './types'

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown, max = 200): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const clampInt = (v: unknown, min: number, max: number, fallback: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : fallback
  return Math.min(max, Math.max(min, n))
}
const words = (v: unknown, fallback: readonly string[]): string[] =>
  Array.isArray(v) ? [...new Set(v.map((t) => str(t, 40)).filter(Boolean))].slice(0, PRODUCT_LIMITS.maxWords) : [...fallback]

let seq = 0
export const newTypeId = (): string => `t-${Date.now().toString(36)}-${(seq++).toString(36)}`

export function sanitizeProductMedia(raw: unknown): ProductMediaSettings {
  const d = defaultProductMediaSettings()
  if (!isObj(raw)) return d
  const seen = new Set<string>()
  const types: ProductMediaType[] = Array.isArray(raw['types'])
    ? raw['types'].slice(0, PRODUCT_LIMITS.maxTypes).map((t) => {
        const r = isObj(t) ? t : {}
        let id = str(r['id'], 40).replace(/[^\w-]/g, '')
        if (!id || seen.has(id)) id = newTypeId()
        seen.add(id)
        return { id, name: str(r['name'], PRODUCT_LIMITS.maxTypeNameChars), words: words(r['words'], []) }
      })
    : d.types
  const source = raw['source']
  const limit = raw['liveLimitMBps']
  const obs = isObj(raw['obs']) ? raw['obs'] : {}
  return {
    version: 1,
    enabled: raw['enabled'] === true,
    folder: str(raw['folder'], 1000),
    ...(source === 'local' || source === 'admin' ? { source } : {}),
    liveLimitMBps: typeof limit === 'number' && Number.isFinite(limit)
      ? Math.min(PRODUCT_LIMITS.maxLiveLimitMBps, Math.max(PRODUCT_LIMITS.minLiveLimitMBps, limit))
      : d.liveLimitMBps,
    actionWords: words(raw['actionWords'], d.actionWords),
    types,
    playWithoutType: typeof raw['playWithoutType'] === 'boolean' ? raw['playWithoutType'] : d.playWithoutType,
    cooldownSec: clampInt(raw['cooldownSec'], PRODUCT_LIMITS.minCooldownSec, PRODUCT_LIMITS.maxCooldownSec, d.cooldownSec),
    hintSec: clampInt(raw['hintSec'], PRODUCT_LIMITS.minHintSec, PRODUCT_LIMITS.maxHintSec, d.hintSec),
    maxPlaySec: clampInt(raw['maxPlaySec'], PRODUCT_LIMITS.minPlaySec, PRODUCT_LIMITS.maxPlaySec, d.maxPlaySec),
    volume: clampInt(raw['volume'], 0, 100, d.volume),
    playMode: raw['playMode'] === 'obs' ? 'obs' : 'window',
    obs: { scene: str(obs['scene'], 100), mediaInput: str(obs['mediaInput'], 100) }
  }
}

/** 一个词有什么问题；没问题返回 null */
export function productWordProblem(w: string): string | null {
  const n = normalizeCueText(w)
  if (n.length < PRODUCT_LIMITS.minWordChars) return `至少 ${PRODUCT_LIMITS.minWordChars} 个字（不算标点和空格）`
  if (n.length > PRODUCT_LIMITS.maxWordChars) return `最多 ${PRODUCT_LIMITS.maxWordChars} 个字`
  return null
}

type SourceState = Pick<ProductMediaView, 'sync' | 'usingCache'>

export function defaultProductSource({ sync, usingCache }: SourceState = {}) {
  return usingCache || (sync && !['unpaired', 'unsupported', 'local'].includes(sync.phase)) ? 'admin' : 'local'
}

export interface ProductCheckContext extends SourceState {
  /** 素材那边的停止口令（动作词和它重叠时提醒） */
  stopWords: readonly string[]
  /** OBS 连接开着没有 */
  obsEnabled: boolean
}

type Issue = { message: string }

export function checkProductMedia(pm: ProductMediaSettings, ctx: ProductCheckContext = { stopWords: [], obsEnabled: true }): { errors: Issue[]; warnings: Issue[] } {
  const errors: Issue[] = []
  const warnings: Issue[] = []
  const P = '货号素材'
  for (const w of pm.actionWords) {
    const p = productWordProblem(w)
    if (p) errors.push({ message: `${P}：动作词“${w}”${p}` })
  }
  const names = new Set<string>()
  pm.types.forEach((t, i) => {
    const label = t.name || `第 ${i + 1} 类`
    if (!t.name) errors.push({ message: `${P}：第 ${i + 1} 类素材没填名字` })
    else {
      const p = productWordProblem(t.name)
      if (p) errors.push({ message: `${P}：类型名“${t.name}”${p}（类型名也当口令词用）` })
      const n = normalizeCueText(t.name)
      if (names.has(n)) errors.push({ message: `${P}：有两类都叫“${t.name}”` })
      names.add(n)
    }
    for (const w of t.words) {
      const p = productWordProblem(w)
      if (p) errors.push({ message: `${P}：${label}的口令词“${w}”${p}` })
    }
  })
  if (pm.enabled && pm.playMode === 'obs') {
    if (!pm.obs.scene) errors.push({ message: `${P}：播放方式选了 OBS，要填切到哪个场景` })
    if (!pm.obs.mediaInput) errors.push({ message: `${P}：播放方式选了 OBS，要填场景里媒体源的名字（软件会换它的文件）` })
  }
  if (pm.enabled) {
    if ((pm.source ?? defaultProductSource(ctx)) === 'local' && !pm.folder) warnings.push({ message: `${P}：还没选素材总文件夹，触发时都会提示“没有素材”` })
    if (!pm.actionWords.length) warnings.push({ message: `${P}：没有动作词，语音不会触发` })
    if (pm.playMode === 'obs' && !ctx.obsEnabled) warnings.push({ message: `${P}：播放方式选了 OBS，但“画面怎么进直播间”没选 OBS（OBS 连接没打开），触发时画面不会切` })
    // 动作词和停止口令重叠：正在播时说它会停，没在播时说它可能播起货号素材
    for (const w of pm.actionWords) {
      const nw = normalizeCueText(w)
      const stop = ctx.stopWords.find((x) => {
        const ns = normalizeCueText(x)
        return ns.length >= 2 && nw.length >= 2 && (ns.includes(nw) || nw.includes(ns))
      })
      if (stop) warnings.push({ message: `${P}：动作词“${w}”和停止口令“${stop}”重叠` })
    }
  }
  return { errors, warnings }
}
