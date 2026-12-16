/** 素材配置面板里能单测的部分 */
import type { WzkMediaApi } from '../../main/media/preloadApi'
import { newCueId } from '../../main/media/settings'
import { newTypeId } from '../../main/media/product/settings'
import { PRODUCT_COLUMN_LABEL, PRODUCT_LIMITS, type ProductMediaType, type ProductScanView, type ProductTableMeta } from '../../main/media/product/types'
import { CUE_LIMITS, DEFAULT_TTS_VOICE, type CueKind, type PlayMode, type CueSource, type MediaCue, type MediaCueSettings } from '../../main/media/types'

/** 触发词输入框：用顿号、逗号、空格、换行隔开 */
export function parseTriggers(text: string): string[] {
  return [...new Set(text.split(/[、,，;；\s]+/).map((t) => t.trim()).filter(Boolean))].slice(0, CUE_LIMITS.maxTriggers)
}

export function formatTriggers(triggers: readonly string[]): string {
  return triggers.join('、')
}

export function newCue(kind: CueKind = 'tts'): MediaCue {
  return { id: newCueId(), name: '', enabled: true, triggers: [], source: emptySource(kind), cooldownSec: CUE_LIMITS.defaultCooldownSec, volume: CUE_LIMITS.defaultVolume }
}

export function emptySource(kind: CueKind): CueSource {
  if (kind === 'tts') return { type: 'tts', text: '', voice: DEFAULT_TTS_VOICE }
  return { type: kind, file: '', originalName: '' }
}

/** 换素材种类：文字合成换成文件时，文字留到“素材里说的话”里（防回声还用得上） */
export function changeKind(cue: MediaCue, kind: CueKind): MediaCue {
  if (cue.source.type === kind) return cue
  const next: MediaCue = { ...cue, source: emptySource(kind) }
  if (cue.source.type === 'tts' && cue.source.text && kind !== 'tts') next.echoText = cue.source.text
  if (kind === 'tts') {
    delete next.echoText
    if (cue.echoText) next.source = { type: 'tts', text: cue.echoText, voice: DEFAULT_TTS_VOICE }
  }
  return next
}

/** 换播放方式：OBS 的设置留着（换回来不用重填） */
export function changePlayMode(cue: MediaCue, mode: PlayMode): MediaCue {
  const next: MediaCue = { ...cue }
  if (mode === 'obs') {
    next.playMode = 'obs'
    next.obs = cue.obs ?? { scene: '', durationSec: CUE_LIMITS.defaultObsDurationSec }
  } else delete next.playMode
  return next
}

export const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/**
 * 某条素材能不能直接点“播放”：手动播放用的是已保存的配置。
 * 这条没保存过、或者改过没保存，就要先保存（文字要先合成）。
 */
export function playBlocker(cue: MediaCue, saved: MediaCueSettings | null): string | null {
  const s = saved?.cues.find((c) => c.id === cue.id)
  if (!s) return '先保存才能播放'
  const strip = (c: MediaCue) => ({ ...c, source: c.source.type === 'tts' ? { type: 'tts', text: c.source.text, voice: c.source.voice } : c.source })
  if (!sameJson(strip(s), strip(cue))) return '改过还没保存，先保存再播放'
  if (s.playMode === 'obs') return s.obs?.scene ? null : '还没填 OBS 场景'
  if (!s.source.file) return s.source.type === 'tts' ? '文字还没合成成音频，保存时会合成' : '还没选文件'
  return null
}

export const KIND_LABEL: Record<CueKind, string> = { tts: '文字合成', audio: '音频文件', video: '短视频' }

export function originLabel(origin: { type: 'voice'; text: string; trigger: string } | { type: 'manual' }): string {
  return origin.type === 'voice' ? `语音触发：“${origin.text}”` : '手动播放'
}

/** 窗口里的素材接口；预加载脚本没暴露时为 undefined（面板、快捷播放条据此不报错） */
export function mediaApi(): WzkMediaApi | undefined {
  return typeof window === 'undefined' ? undefined : (window as { wzkMedia?: WzkMediaApi }).wzkMedia
}

/** 快捷播放条上显示哪些：启用的条目（没启用的只在配置面板里手动播放），再加上正在播的那条 */
export function quickBarCues(cues: readonly MediaCue[], playingCueId?: string): MediaCue[] {
  return cues.filter((c) => c.enabled || c.id === playingCueId)
}

// ---------- 货号素材 ----------

/** 口令词、动作词输入框：用顿号、逗号、空格、换行隔开 */
export function parseWords(text: string): string[] {
  return [...new Set(text.split(/[、,，;；\s]+/).map((t) => t.trim()).filter(Boolean))].slice(0, PRODUCT_LIMITS.maxWords)
}

export function newProductType(): ProductMediaType {
  return { id: newTypeId(), name: '', words: [] }
}

const time = (at: number): string => new Date(at).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/** 产品信息表概况一句话 */
export function describeTable(meta: ProductTableMeta | undefined): string {
  if (!meta) return '还没导入'
  const cols = (['productId', 'spu', 'sku', 'title'] as const)
    .filter((f) => meta.columns[f])
    .map((f) => `${PRODUCT_COLUMN_LABEL[f]}＝「${meta.columns[f]}」`)
    .join('，')
  return `${meta.originalName}：${meta.rowCount} 行，${meta.productCount} 个商品、${meta.skuCount} 个 SKU 货号；${time(meta.importedAt)} 导入。用的列：${cols}`
}

/** 扫描概况一句话 */
export function describeScan(scan: ProductScanView | undefined): string {
  if (!scan) return '还没选文件夹'
  if (scan.scanning) return '正在扫描…'
  if (scan.error) return scan.error
  if (scan.at === undefined) return '还没扫描'
  return `扫到 ${scan.codes} 个货号、${scan.files} 个文件${scan.productsWithMedia !== undefined ? `；产品信息表里有 ${scan.productsWithMedia} 个商品有素材` : ''}；${time(scan.at)} 扫描${scan.truncated ? `。文件太多，只扫了前 ${PRODUCT_LIMITS.maxScanFiles} 个，请确认选的是素材总文件夹，不是整个磁盘` : ''}`
}
