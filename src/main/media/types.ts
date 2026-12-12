/**
 * 语音触发播放预留素材（P 路）的类型和常量。
 *
 * 这个文件不引用 node / electron，界面（src/renderer/media-config、src/renderer/player）也直接用它。
 * 配置现在单独存在用户数据目录的 media-cues.json（见 config.ts），以后并进 SessionConfig 时字段原样搬过去。
 */

/** 素材种类 */
export type CueKind = 'audio' | 'video' | 'tts'

/** 文字合成的音色（阿里云百炼 CosyVoice 的系统音色，见 tts.ts） */
export type TtsVoiceId = 'longanwen_v3' | 'longhua_v3' | 'longanlang_v3'

export type CueSource =
  /** 运营放进来的音频文件。file 是 media 文件夹里的文件名（不含目录） */
  | { type: 'audio'; file: string; originalName: string }
  /** 运营放进来的短视频文件 */
  | { type: 'video'; file: string; originalName: string }
  /**
   * 自定义文字，保存时合成成音频。file / key 由主进程在合成后填：
   * key 是“模型 + 音色 + 文字”的指纹，文字或音色改了就重新合成。
   */
  | { type: 'tts'; text: string; voice: TtsVoiceId; file?: string; key?: string }

export interface MediaCue {
  id: string
  name: string
  enabled: boolean
  /** 触发词：主播说的话里（去掉标点和空白后）包含其中之一就触发。每个至少 2 个字 */
  triggers: string[]
  source: CueSource
  /** 同一条多少秒内不重复（语音触发）。默认 20 */
  cooldownSec: number
  /** 0–100，默认 100 */
  volume: number
  /**
   * 素材里说的话（只对音频、视频有用；文字合成的素材自动用它的文字）。
   * 识别结果里出现这段话时先把它去掉再匹配，防止素材的声音被麦克风收进去后触发自己或别的条目。
   */
  echoText?: string
}

export interface MediaCueSettings {
  version: 1
  /** 总开关：语音触发。关掉后只能手动点“播放” */
  voiceTrigger: boolean
  /** 播放结束后多少毫秒内仍不接受语音触发（回声防护），默认 2000，范围 0–10000 */
  echoGuardMs: number
  /** 同一句话的中间结果连续几次匹配到同一条就提前触发，默认 2；0 表示只认一句话说完的结果 */
  stableInterims: number
  /** 声音从哪个输出设备出；都不填为系统默认 */
  output: { deviceId?: string; label?: string }
  cues: MediaCue[]
}

export const CUE_LIMITS = {
  minTriggerChars: 2,
  maxTriggerChars: 20,
  maxTriggers: 10,
  maxCues: 50,
  maxNameChars: 20,
  maxTtsChars: 100,
  maxEchoChars: 100,
  minCooldownSec: 3,
  maxCooldownSec: 3600,
  defaultCooldownSec: 20,
  defaultVolume: 100,
  defaultEchoGuardMs: 2000,
  maxEchoGuardMs: 10_000,
  defaultStableInterims: 2,
  maxStableInterims: 5,
  /** 音频文件上限 20 MB：几十秒的提示音、口播远小于这个 */
  maxAudioBytes: 20 * 1024 * 1024,
  /** 视频文件上限 200 MB：1 分钟以内的 1080p 短视频一般在 10–100 MB */
  maxVideoBytes: 200 * 1024 * 1024
} as const

export const AUDIO_EXTS = ['.mp3', '.wav', '.m4a'] as const
export const VIDEO_EXTS = ['.mp4', '.webm'] as const

export const TTS_VOICES: ReadonlyArray<{ id: TtsVoiceId; label: string }> = [
  { id: 'longanwen_v3', label: '龙安温（女声，优雅知性）' },
  { id: 'longhua_v3', label: '龙华（女声，元气甜美）' },
  { id: 'longanlang_v3', label: '龙安朗（男声，清爽利落）' }
]
export const DEFAULT_TTS_VOICE: TtsVoiceId = 'longanwen_v3'

export const EXAMPLE_CUE: MediaCue = {
  id: 'example-beizhu-jiaji',
  name: '已备注加急',
  enabled: false,
  triggers: ['备注加急', '加急'],
  source: { type: 'tts', text: '已备注加急', voice: DEFAULT_TTS_VOICE },
  cooldownSec: CUE_LIMITS.defaultCooldownSec,
  volume: CUE_LIMITS.defaultVolume
}

export function defaultMediaSettings(): MediaCueSettings {
  return {
    version: 1,
    voiceTrigger: true,
    echoGuardMs: CUE_LIMITS.defaultEchoGuardMs,
    stableInterims: CUE_LIMITS.defaultStableInterims,
    output: {},
    cues: [structuredClone(EXAMPLE_CUE)]
  }
}

/** 播放来源：语音触发还是运营手动点的 */
export type PlayOrigin = { type: 'voice'; text: string; trigger: string } | { type: 'manual' }

/** 发给播放窗口的指令 */
export interface PlayCommand {
  playId: string
  cueId: string
  name: string
  kind: 'audio' | 'video'
  url: string
  /** 0–1 */
  volume: number
  output: { deviceId?: string; label?: string }
}

/** 播放窗口报回来的事 */
export type PlayerReport =
  | { type: 'started'; playId: string; durationMs?: number }
  | { type: 'ended'; playId: string }
  | { type: 'error'; playId: string; message: string }
  /** 选的输出设备找不到，已退回系统默认 */
  | { type: 'outputFallback'; playId: string; message: string }

export interface OutputDevice {
  deviceId: string
  label: string
}

/** 给界面看的状态 */
export interface MediaStatus {
  playing?: { playId: string; cueId: string; name: string; kind: CueKind; origin: PlayOrigin; since: number; started: boolean }
  /** 引擎是不是暂停（一键接管中）：暂停时语音不触发，手动播放照常 */
  paused: boolean
  voiceTrigger: boolean
  tts: { available: boolean; reason?: string }
  /** 播放窗口开着没有 */
  playerOpen: boolean
  /** 最近一次播放的结果（给界面显示一行） */
  last?: { name: string; ok: boolean; detail?: string; at: number }
}

export interface SaveResult {
  ok: boolean
  settings: MediaCueSettings
  /** 保存被拒绝的原因（触发词太短、文件没选……）；有这些时没有保存 */
  errors: CueIssue[]
  /** 保存了，但要提醒的事（文字没合成成功、两条用了同一个触发词……） */
  warnings: CueIssue[]
}

export interface CueIssue {
  cueId?: string
  message: string
}

export interface ImportResult {
  ok: boolean
  /** 成功时：media 文件夹里的文件名 */
  file?: string
  originalName?: string
  kind?: 'audio' | 'video'
  message?: string
}

/** 主进程 ↔ 界面的通道（都以 media: 开头，不和别的模块撞） */
export const MEDIA_IPC = {
  getSettings: 'media:getSettings',
  saveSettings: 'media:saveSettings',
  chooseFile: 'media:chooseFile',
  play: 'media:play',
  stop: 'media:stop',
  getStatus: 'media:getStatus',
  /** 界面调一次，之后主进程把状态推给它（status） */
  subscribe: 'media:subscribe',
  status: 'media:status',
  settingsChanged: 'media:settingsChanged',
  listOutputs: 'media:listOutputs',
  previewVoice: 'media:previewVoice',
  previewCue: 'media:previewCue',
  openPlayer: 'media:openPlayer',
  openSettings: 'media:openSettings',
  // 播放窗口专用
  playerCommand: 'media:player:command',
  playerReport: 'media:player:report',
  playerReady: 'media:player:ready',
  playerListOutputs: 'media:player:listOutputs',
  playerOutputs: 'media:player:outputs',
  playerContextMenu: 'media:player:contextMenu'
} as const

export type PlayerCommandMessage = { type: 'play'; command: PlayCommand } | { type: 'stop'; playId?: string } | { type: 'listOutputs'; reqId: number }
