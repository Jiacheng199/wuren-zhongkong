/**
 * 语音触发播放预留素材（P 路）的类型和常量。
 *
 * 这个文件不引用 node / electron，界面（src/renderer/media-config、src/renderer/player）也直接用它。
 * 配置现在单独存在用户数据目录的 media-cues.json（见 config.ts），以后并进 SessionConfig 时字段原样搬过去。
 */
import { DEFAULT_OBS_URL } from './obs/url'
import type { ProductHint, ProductMediaView } from './product/types'

export type { ProductHint, ProductMediaSettings, ProductMediaView } from './product/types'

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
  /**
   * 循环播放，直到停止（默认不勾）。勾了以后播完自动从头再播，直到：停止口令、运营点“停止播放”、
   * 一键接管、下播、或到“循环最长时长”。用在主播离开时把画面换成预留视频。
   */
  loop?: boolean
  /**
   * 播放方式：window 播放窗口；obs 让 OBS 切到一个场景（素材在 OBS 里，source 不用）。
   * 不填等于 window。
   */
  playMode?: PlayMode
  /** 提词屏上最后几秒放大数数（1–30）；0 = 这条不显示倒计时；不填按统一设置（MediaCueSettings.countdown） */
  countdownSec?: number
  /** 临时货号素材的播放窗口读不到时长时，按这个秒数停。普通条目仍用调度的上限。 */
  unknownDurationSec?: number
  /** playMode 为 obs 时用 */
  obs?: ObsCueTarget
}

export type PlayMode = 'window' | 'obs'

export interface ObsCueTarget {
  /** 切到 OBS 的哪个场景 */
  scene: string
  /** 可选：切过去时让这个媒体来源从头播；不循环的素材听它播完（MediaInputPlaybackEnded）就切回 */
  mediaInput?: string
  /** 不循环、又没填媒体来源时，过多少秒切回，默认 30 */
  durationSec: number
  /**
   * 货号素材用：切过去之前把 mediaInput 这个媒体源的文件换成它（SetInputSettings 的 local_file），停下切回后换回原来的。
   * 运营配的素材条目不用这个（sanitize 时丢掉）。
   */
  localFile?: string
}

/** 一个 OBS 连接的设置（以后多个直播间时每个一份）。密码不在这里，单独加密存本机 */
export interface ObsSettings {
  enabled: boolean
  url: string
}

/**
 * 没在播时播放窗口的样子（直播伴侣“窗口采集”采它，叠在摄像头上面）：
 * - black       黑屏（原来的做法，默认）：没在播时一直是黑的，会挡住摄像头，只适合不叠在摄像头上的用法
 * - transparent 透明：无边框透明窗口，没在播时什么都没有；要看直播伴侣认不认窗口透明
 * - hidden      隐藏窗口：没在播时把窗口藏起来，播视频时才显示（不抢焦点），播完再藏；要看直播伴侣采不到窗口时显示什么
 * - greenscreen 绿幕：纯绿色 #00FF00，在直播伴侣里给这个来源加“抠图 / 色度键”把绿色抠掉
 */
export type IdleLook = 'black' | 'transparent' | 'hidden' | 'greenscreen'

export const IDLE_LOOKS: ReadonlyArray<{ id: IdleLook; label: string; desc: string }> = [
  { id: 'black', label: '黑屏（原来的做法）', desc: '没在播时窗口一直是黑的。叠在摄像头上面会一直挡住主播，只适合单独一个画面、手动切换的用法。' },
  {
    id: 'transparent',
    label: '透明',
    desc: '没在播时窗口是透明的，直播画面里应该能直接看到下面的摄像头；播视频时才盖上去。窗口没有边框，平时鼠标穿透（点不到它，不挡别的窗口）；要挪位置、改大小点“调整播放窗口”。要在直播伴侣里试：直播伴侣里如果是黑块，说明它的窗口采集不认透明，请改用“绿幕”加抠色，或“隐藏窗口”；如果在桌面上看这个窗口就是黑的，说明这台电脑的透明窗口不工作（比如显卡加速没开），同样改用绿幕。'
  },
  {
    id: 'hidden',
    label: '隐藏窗口',
    desc: '没在播时把窗口藏起来，播视频时才显示（不抢键盘焦点、鼠标穿透），播完再藏。要在直播伴侣里试：窗口藏起来时直播伴侣可能显示黑屏、停在最后一帧，或者干脆采不到。'
  },
  { id: 'greenscreen', label: '绿幕', desc: '没在播时窗口是纯绿色（#00FF00）。在直播伴侣里给这个来源加“抠图 / 色度键”，把绿色抠掉，就能看到下面的摄像头。直播伴侣有抠色功能时最稳。' }
]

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
  /** 没在播时播放窗口的样子，默认黑屏 */
  idleLook: IdleLook
  /** 循环播放最长多少分钟，默认 15，范围 1–60；到了就停并告警 */
  maxLoopMinutes: number
  /** 提词屏上的素材倒计时：视频默认开，音频默认关，最后 lastSec 秒放大数数（没有按 3）。老配置没有这一项按默认 */
  countdown?: { video: boolean; audio: boolean; lastSec?: number }
  /** 停止播放口令：正在播放时主播说到其中一个就停（播放期间、暂停期间都认）。默认“我回来了”，可以清空 */
  stopWords: string[]
  /** OBS 连接，新配置默认开。密码不在配置文件里 */
  obs: ObsSettings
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
  defaultMaxLoopMinutes: 15,
  minLoopMinutes: 1,
  maxLoopMinutes: 60,
  maxStopWords: 10,
  defaultObsDurationSec: 30,
  minObsDurationSec: 3,
  maxObsDurationSec: 3600,
  maxObsNameChars: 100,
  /** 看到“没在播”持续这么久才算下播（页面刷新时会短暂读不到“直播中”，不能因此停掉循环） */
  offlineStopDelayMs: 10_000,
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

export const DEFAULT_STOP_WORDS: readonly string[] = ['我回来了']

export function defaultMediaSettings(): MediaCueSettings {
  return {
    version: 1,
    voiceTrigger: true,
    echoGuardMs: CUE_LIMITS.defaultEchoGuardMs,
    stableInterims: CUE_LIMITS.defaultStableInterims,
    output: {},
    idleLook: 'black',
    maxLoopMinutes: CUE_LIMITS.defaultMaxLoopMinutes,
    stopWords: [...DEFAULT_STOP_WORDS],
    obs: { enabled: true, url: DEFAULT_OBS_URL },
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
  /** 循环播放：播放窗口用 loop 无缝重播，不报“播完” */
  loop: boolean
  /** 有这个就是让 OBS 切场景，不走播放窗口 */
  obs?: ObsCueTarget
}

/** 播放窗口报回来的事 */
export type PlayerReport =
  /** timed：按设定秒数切回的（到点由 OBS 切换那边自己停），后面不会再报进度 */
  | { type: 'started'; playId: string; durationMs?: number; timed?: true }
  | { type: 'ended'; playId: string; detail?: string }
  | { type: 'error'; playId: string; message: string }
  /** 选的输出设备找不到，已退回系统默认 */
  | { type: 'outputFallback'; playId: string; message: string }
  /** 播放被外面停了（运营在 OBS 里自己切走了、OBS 断了）：记成中途停止，不再切回 */
  | { type: 'interrupted'; playId: string; message: string }
  /** 只告警、不影响播放（比如 OBS 里的媒体来源没能从头播） */
  | { type: 'warn'; playId: string; message: string }
  /**
   * 播放进度：算倒计时用，也用来判断是不是还在往前播（controller 的兜底停止）。播放窗口每半秒报一次，OBS 隔几秒读一次。
   * positionMs、durationMs 都给：按“时长 − 位置”重算结束时间；都不给：现在拿不准什么时候结束，不显示倒计时。
   * paused：运营在 OBS 里按了暂停，暂停的时间不算。
   */
  | { type: 'progress'; playId: string; positionMs?: number; durationMs?: number; paused?: true }

export interface OutputDevice {
  deviceId: string
  label: string
}

/** 给界面看的状态 */
export interface MediaStatus {
  playing?: {
    playId: string
    cueId: string
    name: string
    kind: CueKind
    origin: PlayOrigin
    since: number
    started: boolean
    loop: boolean
    /**
     * 预计什么时候播完（主进程时钟的毫秒时间戳，界面用本机 Date.now() 比）。拿不准、或者这条没开提词屏倒计时就不给。
     * 提词屏显示还剩多久（见 countdown.ts）
     */
    endsAt?: number
    /** 同一个时间，给控制台素材条用：不管提词屏倒计时开没开都给，运营得知道什么时候切回 */
    consoleEndsAt?: number
    /** 这条开了倒计时才有：最后几秒放大数数。有它、没有 endsAt = 开了，但现在拿不准还剩多久 */
    countdownSec?: number
  }
  /** 引擎是不是暂停（一键接管中）：暂停时语音不触发，手动播放照常 */
  paused: boolean
  voiceTrigger: boolean
  tts: { available: boolean; reason?: string }
  /** 播放窗口开着没有 */
  playerOpen: boolean
  /** 播放窗口是不是在“调整”状态（可以拖动、右键；透明和隐藏模式平时是鼠标穿透的） */
  playerAdjusting?: boolean
  /** 这台电脑上透明窗口可能是黑的原因（没用显卡合成等）；没问题时不填 */
  transparencyProblem?: string
  /** 正在问模型“是不是真要播”的那一条 */
  judging?: { cueId: string; name: string }
  /** OBS 连接状态（没打开 OBS 时 state 为 off） */
  obs?: ObsStatusView
  /** 货号素材：产品信息表、素材文件夹扫描的概况 */
  product?: ProductMediaView
  /**
   * 货号素材“没有素材”的提示（给提词屏）：比如“3 号链接（ABC123）没有上脚效果的素材”。
   * 有这个字段并且现在还没到 until 就显示 text；到时间后主进程会把它去掉并再推一次状态。id 每条不同。
   */
  productHint?: ProductHint
  /** 最近一次播放的结果（给界面显示一行） */
  last?: { name: string; ok: boolean; /** 中途被停掉（停止口令、点停止、接管、下播、到最长时长），不是出错 */ stopped?: boolean; detail?: string; at: number }
}

export interface SaveResult {
  ok: boolean
  settings: MediaCueSettings
  /** 保存被拒绝的原因（触发词太短、文件没选……）；有这些时没有保存 */
  errors: CueIssue[]
  /** 保存了，但要提醒的事（文字没合成成功、两条用了同一个触发词……） */
  warnings: CueIssue[]
}

export interface ObsStatusView {
  enabled: boolean
  state: 'off' | 'connecting' | 'connected' | 'reconnecting' | 'authFailed'
  url: string
  message?: string
  obsVersion?: string
  wsVersion?: string
  /** 密码填了没有（只告诉有没有，不给原文） */
  hasPassword: boolean
  canStorePassword: boolean
  /** 连上时读到的场景列表 */
  scenes?: string[]
  currentScene?: string
}

export interface ObsTestResult {
  ok: boolean
  message: string
  obsVersion?: string
  wsVersion?: string
  scenes?: string[]
  currentScene?: string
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
  adjustPlayer: 'media:adjustPlayer',
  obsTest: 'media:obsTest',
  obsSetPassword: 'media:obsSetPassword',
  // 货号素材（S 路）：设置单独存一份（media-product.json），由“按商品找素材”面板自己读写
  productGetSettings: 'media:product:getSettings',
  productSaveSettings: 'media:product:saveSettings',
  productSettingsChanged: 'media:product:settingsChanged',
  productImportCatalog: 'media:product:importCatalog',
  productChooseFolder: 'media:product:chooseFolder',
  productRescan: 'media:product:rescan',
  productTest: 'media:product:test',
  // 播放窗口专用
  playerCommand: 'media:player:command',
  playerReport: 'media:player:report',
  playerReady: 'media:player:ready',
  playerListOutputs: 'media:player:listOutputs',
  playerOutputs: 'media:player:outputs',
  playerContextMenu: 'media:player:contextMenu'
} as const

export type PlayerCommandMessage =
  | { type: 'play'; command: PlayCommand }
  | { type: 'stop'; playId?: string }
  | { type: 'listOutputs'; reqId: number }
  /** 没在播时的样子（窗口一打开就发一次，改了设置再发） */
  | { type: 'look'; look: IdleLook }
  /** 调整模式：可以拖动、右键（显示虚线边框和说明）；关掉后透明 / 隐藏模式恢复鼠标穿透 */
  | { type: 'adjust'; on: boolean }
