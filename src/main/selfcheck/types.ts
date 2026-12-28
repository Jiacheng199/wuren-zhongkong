/**
 * 开播自检（F0）的结果类型。界面（src/renderer/console/selfcheck/）也用这一份，所以这里只能依赖 @shared。
 * 集成时建议整份搬进 src/shared/selfcheck.ts。
 */
import type { AutomationLevel, EngineState } from '@shared/types'

/**
 * pass 通过；fail 不通过，开播前要处理；warn 有问题但不影响开播（或已自动关掉对应功能）；
 * info 提醒项，不拦开播；skip 没法检查（例如中控台页面没打开）
 */
export type CheckStatus = 'pass' | 'fail' | 'warn' | 'info' | 'skip'

export type CheckId =
  | 'login' // 1 百应登录
  | 'pageWindow' // 1 百应页面放进独立窗口时：在不在刷新
  | 'elements' // 2 页面元素
  | 'products' // 3 排品对应
  | 'grants' // 4 福袋和券
  | 'mic' // 5 麦克风信号
  | 'asr' // 5 语音识别配置
  | 'hotkey' // 6 一键接管快捷键
  | 'alerts' // 6 没处理的告警
  | 'otherConsole' // 7 提醒：关掉别处的中控台
  | 'levels' // 7 提醒：各功能档位

/** 列表里的一行对照（排品、福袋和券用） */
export interface CheckRow {
  /** 例如“3 号”“福袋：整点福袋” */
  label: string
  /** 配置里是什么 */
  expected?: string
  /** 页面上是什么 */
  actual?: string
  /** 这一行的问题，给人看 */
  problem: string
  /** 这一行算不通过还是只提醒 */
  severity: 'fail' | 'warn'
}

export interface CheckItem {
  id: CheckId
  /** 检查项名称，例如“百应登录” */
  title: string
  status: CheckStatus
  /** 一句话结论 */
  summary: string
  /** 具体问题，一条一行 */
  details: string[]
  rows?: CheckRow[]
  /** 该怎么办；通过的项没有 */
  advice?: string
}

export type LeveledFeature = 'F1' | 'F2' | 'F3'
export type FeatureLevels = EngineState['levels']

export interface SelfCheckReport {
  at: number
  /** 没有 fail 项 */
  ok: boolean
  counts: Record<CheckStatus, number>
  items: CheckItem[]
  /** 因为页面元素找不到而被自检关掉的功能 → 原因 */
  disabled: Partial<Record<LeveledFeature, string>>
  /** 配置里的档位（自检之前） */
  configLevels: FeatureLevels
  /** 自检之后实际生效的档位（被关掉的为 off） */
  levels: FeatureLevels
}

/** 语音识别有没有配置好（由入口判断：有没有密钥、语音模块有没有启动） */
export interface AsrStatus {
  configured: boolean
  /** 没配置好的原因，给人看 */
  detail?: string
}

/**
 * 运营点“开播自检”时的语音识别连接测试结果。
 * 没开播时软件不连识别服务（CLAUDE.md 第 16 条）；自检是运营明确要求的操作，可以连一下，测完必须断开
 */
export interface AsrTestResult {
  ok: boolean
  /** 给人看：连不上的原因，或“已连上并断开” */
  detail?: string
}

/** 一键接管快捷键的注册情况 */
export interface HotkeyStatus {
  /** 管用的键；一个都没注册上时是想注册的键。给人看的写法，例如“Ctrl + F12” */
  key: string
  registered: boolean
  /** 通过了也要说明的事，例如单独按 F12 不管用 */
  note?: string
}

export type LevelValue = AutomationLevel | 'off'

/** 控制台 ↔ 主进程的自检通道。集成时建议并进 src/shared/ipc.ts 的 IPC */
export const SELF_CHECK_IPC = {
  /** invoke：跑一次自检，返回 SelfCheckReport */
  run: 'selfCheck:run',
  /** invoke：上一次的结果，没跑过为 null */
  last: 'selfCheck:last',
  /** 主进程 → 界面：有新结果（payload: SelfCheckReport） */
  changed: 'selfCheck:changed'
} as const

/** 集成时建议并进 src/shared/ipc.ts 的 WzkApi，由 src/preload/console.ts 暴露 */
export interface WzkSelfCheckApi {
  runSelfCheck(): Promise<SelfCheckReport>
  lastSelfCheck(): Promise<SelfCheckReport | null>
  /** 返回取消订阅的函数 */
  onSelfCheck(listener: (report: SelfCheckReport) => void): () => void
}
