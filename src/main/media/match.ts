/**
 * 触发词匹配（纯函数，界面里校验也用它）。
 *
 * 规则：
 * 1. 识别结果和触发词都先“规范化”：全角转半角、转小写、去掉所有标点、符号和空白，再看包含关系。
 * 2. 回声防护（文字这一半）：素材自己说的话（文字合成的文字、音频视频填的“素材里说的话”）被识别出来时，
 *    先把这段话从识别结果里挖掉再匹配。所有条目的这段话都挖，不管条目开没开——手动播放的也会被收音。
 *    例：素材说“已备注加急”，触发词“备注加急”。识别到“已备注加急”时挖掉后什么都不剩，不触发；
 *    主播说“帮她备注加急”时照常触发。
 * 3. 一句话命中多条时，取命中的触发词最长的那条（更具体）；一样长取列表里靠前的。
 */
import { CUE_LIMITS, type MediaCue } from './types'

export function normalizeCueText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** 触发词有什么问题；没问题返回 null */
export function triggerProblem(raw: string): string | null {
  const n = normalizeCueText(raw)
  if (n.length < CUE_LIMITS.minTriggerChars) return `触发词至少 ${CUE_LIMITS.minTriggerChars} 个字（不算标点和空格）`
  if (n.length > CUE_LIMITS.maxTriggerChars) return `触发词最多 ${CUE_LIMITS.maxTriggerChars} 个字`
  return null
}

/** 这条素材播放时自己会说的话（规范化后；太短的不算，免得把正常的话挖空） */
export function echoPhraseOf(cue: MediaCue): string | undefined {
  const raw = cue.source.type === 'tts' && cue.playMode !== 'obs' ? cue.source.text : cue.echoText
  if (!raw) return undefined
  const n = normalizeCueText(raw)
  return n.length >= CUE_LIMITS.minTriggerChars ? n : undefined
}

/** 把所有素材自己说的话从识别结果里挖掉，用不会出现在规范化文字里的“|”隔开，免得前后拼成新词 */
export function stripEchoes(normalized: string, cues: readonly MediaCue[]): string {
  const phrases = [...new Set(cues.map(echoPhraseOf).filter((p): p is string => !!p))].sort((a, b) => b.length - a.length)
  let out = normalized
  for (const p of phrases) out = out.split(p).join('|')
  return out
}

export interface CueMatch {
  cue: MediaCue
  /** 命中的触发词（运营填的原文） */
  trigger: string
}

/** 能被语音触发的条目：开着、素材齐 */
export function isPlayable(cue: MediaCue): boolean {
  // OBS 切场景：填了场景就行；其余要有文件（文字合成的素材要合成好了才有 file）
  if (cue.playMode === 'obs') return !!cue.obs?.scene
  return !!cue.source.file
}

export function matchCue(text: string, cues: readonly MediaCue[]): CueMatch | null {
  const cleaned = stripEchoes(normalizeCueText(text), cues)
  if (!cleaned.replace(/\|/g, '')) return null
  let best: { match: CueMatch; len: number } | null = null
  for (const cue of cues) {
    if (!cue.enabled || !isPlayable(cue)) continue
    for (const trigger of cue.triggers) {
      const t = normalizeCueText(trigger)
      if (t.length < CUE_LIMITS.minTriggerChars) continue
      if (cleaned.includes(t) && (!best || t.length > best.len)) best = { match: { cue, trigger }, len: t.length }
    }
  }
  return best?.match ?? null
}

/**
 * 停止口令：识别结果（先挖掉所有素材自己说的话）里包含其中一个就返回命中的口令（运营填的原文），否则 null。
 * 素材自己的声音里如果有停止口令，挖掉以后就不会把自己停掉。
 */
export function matchStopWord(text: string, stopWords: readonly string[], cues: readonly MediaCue[]): string | null {
  const cleaned = stripEchoes(normalizeCueText(text), cues)
  let best: { word: string; len: number } | null = null
  for (const w of stopWords) {
    const n = normalizeCueText(w)
    if (n.length < CUE_LIMITS.minTriggerChars) continue
    if (cleaned.includes(n) && (!best || n.length > best.len)) best = { word: w, len: n.length }
  }
  return best?.word ?? null
}
