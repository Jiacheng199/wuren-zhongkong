/** 素材配置面板里能单测的部分 */
import type { WzkMediaApi } from '../../main/media/preloadApi'
import { newCueId } from '../../main/media/settings'
import { CUE_LIMITS, DEFAULT_TTS_VOICE, EXAMPLE_CUE, type CueIssue, type CueKind, type PlayMode, type CueSource, type MediaCue, type MediaCueSettings } from '../../main/media/types'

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

/**
 * 主进程给的说明是写给开发看的，换成运营能照着做的话，不露环境变量名。
 * 这些话的原文在 src/main/media/（tts.ts、settings.ts、store.ts）。
 */
export function plainText(text: string): string {
  return text
    .replace(/没有配置语音服务密钥（DASHSCOPE_API_KEY），不能把文字合成成音频；音频、视频素材照常可用/, NO_KEY_TEXT)
    .replace(/语音服务密钥不对（DASHSCOPE_API_KEY）/, '语音服务密钥不对，请到开播配置的“这台电脑”页重新填')
    .replace(/WZK_TTS_URL 不是阿里云的地址（[^）]*），文字合成不可用/, '文字合成的服务地址不对，请联系技术人员')
    .replace(/但上面的 OBS 连接没打开/, '但“画面怎么进直播间”没选 OBS')
    .replace(/检查网络后再点一次保存/, '检查网络后点这条素材里的“重新合成”')
    .replace(/（(DASHSCOPE|WZK)_[A-Z_]+）/g, '')
}
const NO_KEY_TEXT = '还没填语音服务密钥，到开播配置的“这台电脑”页填好、重开软件就能用'

/** 保存没通过时给顶栏的一句话：哪条素材、什么问题 */
export function saveErrorText(errors: readonly CueIssue[], cues: readonly MediaCue[]): string {
  const first = errors[0]
  if (!first) return '素材没保存成功'
  const i = cues.findIndex((c) => c.id === first.cueId)
  const more = errors.length > 1 ? `（另外还有 ${errors.length - 1} 处要改）` : ''
  if (i < 0) return `素材没保存：${plainText(first.message)}${more}`
  const name = cues[i]!.name.trim()
  return `素材没保存：${name ? `“${name}”` : `第 ${i + 1} 条素材`}：${withoutName(first.message, name)}${more}`
}

/** checkSettings 的每句话前面带着“素材名：”，显示在这条素材自己下面时去掉 */
function withoutName(message: string, name: string): string {
  const prefix = `${name || '未命名'}：`
  return plainText(message.startsWith(prefix) ? message.slice(prefix.length) : message)
}

/** 某条素材自己的问题和提醒（去掉名字前缀） */
export function cueIssues(cue: MediaCue, all: { errors: CueIssue[]; warnings: CueIssue[] }): { errors: string[]; warnings: string[] } {
  const own = (list: CueIssue[]): string[] => list.filter((x) => x.cueId === cue.id).map((x) => withoutName(x.message, cue.name))
  return { errors: own(all.errors), warnings: own(all.warnings) }
}

export type CueTag = { kind: 'error' | 'warn' | 'muted'; text: string }

/** 收起时那一行上的小标签：不点开也看得出这条哪里不对。fileProblem 是“文件找不到了”这类 */
export function cueTags(cue: MediaCue, issues: { errors: string[]; warnings: string[] }, opts: { obsEnabled: boolean; fileProblem?: string }): CueTag[] {
  const tags: CueTag[] = []
  const add = (kind: CueTag['kind'], text: string): void => void tags.push({ kind, text })
  if (!cue.enabled) add('muted', '没启用')
  if (!cue.name.trim()) add('error', '没起名字')
  if (cue.triggers.length === 0) add('warn', '没有触发词')
  else if (issues.errors.some((m) => cue.triggers.some((t) => m.startsWith(`“${t}”`) || m.startsWith(`触发词“${t}”`)))) add('error', '触发词要改')
  const s = cue.source
  if (cue.playMode === 'obs') {
    if (!cue.obs?.scene) add('error', '没选场景')
    if (!opts.obsEnabled) add('warn', 'OBS 没打开')
  } else if (s.type === 'tts') {
    if (!s.text.trim()) add('error', '没填要说的话')
    else if (!s.file || opts.fileProblem) add('warn', '还没合成')
  } else if (!s.file) add('error', '没选文件')
  else if (opts.fileProblem) add('error', '文件找不到')
  // 触发词重复、和停止口令重叠这类：细节点开看
  if (issues.warnings.some((m) => /重复|重叠|停止口令/.test(m))) add('warn', '有提醒')
  return tags
}

/** 收起时显示的播放方式 */
export function cueModeLabel(cue: MediaCue): string {
  if (cue.playMode === 'obs') return cue.obs?.scene ? `OBS：${cue.obs.scene}` : 'OBS 切场景'
  return `${KIND_LABEL[cue.source.type]}${cue.loop ? '，循环' : ''}`
}

/** 列表空着时给的例子，点一下就加进来（默认没启用，运营自己打开） */
export function exampleCue(): MediaCue {
  return { ...structuredClone(EXAMPLE_CUE), id: newCueId() }
}

/** 还剩多久：一分钟以内写“还剩 N 秒”，再长写“还剩 分:秒” */
export function formatTimeLeft(sec: number): string {
  if (sec < 60) return `还剩 ${sec} 秒`
  return `还剩 ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}
