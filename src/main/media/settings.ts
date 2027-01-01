/**
 * 素材配置的整理和校验（纯函数，界面里也用）。
 *
 * - sanitizeSettings：读文件、收到界面发来的配置时用。认不出来的字段丢掉，数字夹到范围内，缺的补默认值。
 *   不会因为某一条坏了就丢掉整份配置。
 * - checkSettings：保存前用。errors 有内容就不保存（触发词太短、没选文件……），warnings 只提醒。
 */
import { echoPhraseOf, normalizeCueText, triggerProblem } from './match'
import { COUNTDOWN_MAX_SEC, COUNTDOWN_SEC, DEFAULT_COUNTDOWN } from './countdown'
import { obsUrlProblem } from './obs/url'
import { CUE_LIMITS, IDLE_LOOKS, TTS_VOICES, defaultMediaSettings, type CueIssue, type IdleLook, type CueSource, type MediaCue, type MediaCueSettings, type TtsVoiceId } from './types'

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown, max = 200): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const clampInt = (v: unknown, min: number, max: number, fallback: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : fallback
  return Math.min(max, Math.max(min, n))
}
/** 媒体文件夹里的文件名：不许带目录 */
export const isSafeFileName = (name: string): boolean => !!name && name.length <= 200 && !/[\\/]/.test(name) && name !== '.' && name !== '..' && !name.includes('\0')

const VOICE_IDS = new Set<string>(TTS_VOICES.map((v) => v.id))
const LOOK_IDS = new Set<string>(IDLE_LOOKS.map((l) => l.id))

function sanitizeSource(raw: unknown): CueSource {
  const r = isObj(raw) ? raw : {}
  if (r['type'] === 'audio' || r['type'] === 'video') {
    const file = str(r['file'])
    return { type: r['type'], file: isSafeFileName(file) ? file : '', originalName: str(r['originalName'], 200) }
  }
  const voice = (VOICE_IDS.has(str(r['voice'])) ? str(r['voice']) : TTS_VOICES[0]!.id) as TtsVoiceId
  const out: CueSource = { type: 'tts', text: str(r['text'], CUE_LIMITS.maxTtsChars), voice }
  const file = str(r['file'])
  const key = str(r['key'], 64)
  if (file && isSafeFileName(file)) out.file = file
  if (key) out.key = key
  return out
}

let idSeq = 0
export function newCueId(): string {
  return `cue-${Date.now().toString(36)}-${(idSeq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

function sanitizeCue(raw: unknown, seen: Set<string>): MediaCue {
  const r = isObj(raw) ? raw : {}
  let id = str(r['id'], 64).replace(/[^\w-]/g, '')
  if (!id || seen.has(id)) id = newCueId()
  seen.add(id)
  const triggers = Array.isArray(r['triggers']) ? r['triggers'].map((t) => str(t, 40)).filter(Boolean).slice(0, CUE_LIMITS.maxTriggers) : []
  const cue: MediaCue = {
    id,
    name: str(r['name'], CUE_LIMITS.maxNameChars),
    enabled: r['enabled'] === true,
    triggers,
    source: sanitizeSource(r['source']),
    cooldownSec: clampInt(r['cooldownSec'], CUE_LIMITS.minCooldownSec, CUE_LIMITS.maxCooldownSec, CUE_LIMITS.defaultCooldownSec),
    volume: clampInt(r['volume'], 0, 100, CUE_LIMITS.defaultVolume)
  }
  if (r['playMode'] === 'obs' || r['playMode'] === 'window') cue.playMode = r['playMode']
  // OBS 切场景的设置：切回播放窗口时也留着，换回来不用重填
  if (isObj(r['obs'])) {
    const o = r['obs']
    const mediaInput = str(o['mediaInput'], CUE_LIMITS.maxObsNameChars)
    cue.obs = {
      scene: str(o['scene'], CUE_LIMITS.maxObsNameChars),
      ...(mediaInput ? { mediaInput } : {}),
      durationSec: clampInt(o['durationSec'], CUE_LIMITS.minObsDurationSec, CUE_LIMITS.maxObsDurationSec, CUE_LIMITS.defaultObsDurationSec)
    }
  }
  const echo = str(r['echoText'], CUE_LIMITS.maxEchoChars)
  // 文字合成的素材用它自己的文字防回声；OBS 切场景时素材声音来自 OBS，用“素材里说的话”
  if (echo && (cue.source.type !== 'tts' || cue.playMode === 'obs')) cue.echoText = echo
  if (r['loop'] === true) cue.loop = true
  if (typeof r['countdownSec'] === 'number') cue.countdownSec = clampInt(r['countdownSec'], 0, COUNTDOWN_MAX_SEC, COUNTDOWN_SEC)
  return cue
}

function sanitizeObsSettings(raw: unknown, d: MediaCueSettings['obs']): MediaCueSettings['obs'] {
  if (!isObj(raw)) return { ...d, enabled: false }
  const url = str(raw['url'], 300)
  return { enabled: raw['enabled'] === true, url: url || d.url }
}

export function sanitizeSettings(raw: unknown): MediaCueSettings {
  if (!isObj(raw)) return defaultMediaSettings()
  const d = defaultMediaSettings()
  const seen = new Set<string>()
  const output = isObj(raw['output']) ? raw['output'] : {}
  const deviceId = str(output['deviceId'], 300)
  const label = str(output['label'], 300)
  return {
    version: 1,
    voiceTrigger: typeof raw['voiceTrigger'] === 'boolean' ? raw['voiceTrigger'] : d.voiceTrigger,
    echoGuardMs: clampInt(raw['echoGuardMs'], 0, CUE_LIMITS.maxEchoGuardMs, d.echoGuardMs),
    stableInterims: clampInt(raw['stableInterims'], 0, CUE_LIMITS.maxStableInterims, d.stableInterims),
    output: { ...(deviceId && deviceId !== 'default' ? { deviceId } : {}), ...(label ? { label } : {}) },
    idleLook: LOOK_IDS.has(raw['idleLook'] as string) ? (raw['idleLook'] as IdleLook) : d.idleLook,
    maxLoopMinutes: clampInt(raw['maxLoopMinutes'], CUE_LIMITS.minLoopMinutes, CUE_LIMITS.maxLoopMinutes, d.maxLoopMinutes),
    // 倒计时：只认布尔；老配置没有就不写（按默认：视频开、音频关）
    ...(isObj(raw['countdown'])
      ? {
          countdown: {
            video: typeof raw['countdown']['video'] === 'boolean' ? raw['countdown']['video'] : DEFAULT_COUNTDOWN.video,
            audio: typeof raw['countdown']['audio'] === 'boolean' ? raw['countdown']['audio'] : DEFAULT_COUNTDOWN.audio,
            ...(typeof raw['countdown']['lastSec'] === 'number' ? { lastSec: clampInt(raw['countdown']['lastSec'], 1, COUNTDOWN_MAX_SEC, COUNTDOWN_SEC) } : {})
          }
        }
      : {}),
    obs: sanitizeObsSettings(raw['obs'], d.obs),
    stopWords: Array.isArray(raw['stopWords']) ? [...new Set(raw['stopWords'].map((t) => str(t, 40)).filter(Boolean))].slice(0, CUE_LIMITS.maxStopWords) : d.stopWords,
    cues: Array.isArray(raw['cues']) ? raw['cues'].slice(0, CUE_LIMITS.maxCues).map((c) => sanitizeCue(c, seen)) : d.cues
  }
}

/** 一条素材的问题。errors 不让保存，warnings 只提醒 */
export function checkCue(cue: MediaCue, all: readonly MediaCue[] = [cue]): { errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  if (!cue.name) errors.push('名称不能空')
  if (cue.triggers.length === 0 && cue.enabled) warnings.push('没有触发词，只能手动播放')
  for (const t of cue.triggers) {
    const p = triggerProblem(t)
    if (p) errors.push(`“${t}”：${p}`)
  }
  const s = cue.source
  if (cue.playMode === 'obs') {
    // 素材在 OBS 里，不用选文件
    if (!cue.obs?.scene) errors.push('选了“OBS 切场景”，要填切到哪个场景')
  } else if (s.type === 'tts') {
    if (!normalizeCueText(s.text)) errors.push('要合成的文字不能空')
  } else if (!s.file) {
    errors.push(s.type === 'audio' ? '还没选音频文件' : '还没选视频文件')
  }
  // 触发词把某条素材自己说的话整个包住了：那句话会先被挖掉（回声防护），这个触发词永远不会命中
  const echoes = all.map((c) => ({ c, p: echoPhraseOf(c) })).filter((x): x is { c: MediaCue; p: string } => !!x.p)
  for (const t of cue.triggers) {
    const nt = normalizeCueText(t)
    const hit = echoes.find((e) => nt.length >= CUE_LIMITS.minTriggerChars && nt.includes(e.p))
    if (hit) errors.push(`触发词“${t}”包含了素材“${hit.c.name || '未命名'}”自己说的话，为了防回声会被忽略，永远不会触发；请换个说法`)
  }
  return { errors, warnings }
}

export function checkSettings(settings: MediaCueSettings): { errors: CueIssue[]; warnings: CueIssue[] } {
  const errors: CueIssue[] = []
  const warnings: CueIssue[] = []
  for (const cue of settings.cues) {
    const r = checkCue(cue, settings.cues)
    const label = cue.name || '未命名'
    for (const m of r.errors) errors.push({ cueId: cue.id, message: `${label}：${m}` })
    for (const m of r.warnings) warnings.push({ cueId: cue.id, message: `${label}：${m}` })
  }
  // OBS
  const urlProblem = obsUrlProblem(settings.obs.url)
  if (settings.obs.enabled && urlProblem) errors.push({ message: urlProblem })
  if (!settings.obs.enabled) {
    for (const cue of settings.cues) {
      if (cue.enabled && cue.playMode === 'obs') warnings.push({ cueId: cue.id, message: `${cue.name || '未命名'}：选了“OBS 切场景”，但上面的 OBS 连接没打开，触发时画面不会切` })
    }
  }
  // 停止口令
  for (const w of settings.stopWords) {
    const p = triggerProblem(w)
    if (p) errors.push({ message: `停止播放口令“${w}”：${p.replace('触发词', '口令')}` })
  }
  // 素材自己说的话里包含停止口令：播放时这段话会先被当成回声去掉，所以不会把自己停掉；
  // 但主播说的话如果整句就是这段话，也会被当成回声，停不下来
  for (const cue of settings.cues) {
    const echo = echoPhraseOf(cue)
    if (!echo) continue
    for (const w of settings.stopWords) {
      const nw = normalizeCueText(w)
      if (nw.length >= CUE_LIMITS.minTriggerChars && echo.includes(nw)) {
        warnings.push({
          cueId: cue.id,
          message: `${cue.name || '未命名'}：素材里说的话包含停止口令“${w}”。播放时这句话不会把素材自己停掉；但主播如果说的正好是整句“${cue.source.type === 'tts' ? cue.source.text : cue.echoText}”，也会被当成素材的回声，停不下来，建议换个停止口令`
        })
      }
    }
  }
  // 触发词和停止口令重叠：没在播时主播说停止口令，会把这条素材播起来
  for (const cue of settings.cues) {
    if (!cue.enabled) continue
    for (const t of cue.triggers) {
      const nt = normalizeCueText(t)
      const w = settings.stopWords.find((x) => {
        const nw = normalizeCueText(x)
        return nw.length >= CUE_LIMITS.minTriggerChars && nt.length >= CUE_LIMITS.minTriggerChars && (nw.includes(nt) || nt.includes(nw))
      })
      if (w) warnings.push({ cueId: cue.id, message: `${cue.name || '未命名'}：触发词“${t}”和停止口令“${w}”重叠。正在播时说它会停止；没在播时说它会把这条播起来` })
    }
  }
  // 两条开着的素材用了同一个触发词：只会播命中更长触发词 / 靠前的那条
  const owner = new Map<string, MediaCue>()
  for (const cue of settings.cues) {
    if (!cue.enabled) continue
    for (const t of cue.triggers) {
      const n = normalizeCueText(t)
      const prev = owner.get(n)
      if (prev && prev.id !== cue.id) warnings.push({ cueId: cue.id, message: `${cue.name}：触发词“${t}”和“${prev.name}”重复，说到它时只播“${prev.name}”` })
      else owner.set(n, cue)
    }
  }
  return { errors, warnings }
}
