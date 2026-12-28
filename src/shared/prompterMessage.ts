/**
 * 中控给主播发的话（反馈 20261228-235642-0b3b）：控制台点预设或打字发出，显示在提词屏最上面。
 *
 * - 只在这台电脑的提词屏上显示：不发到百应、不进评论、没有声音（会被麦克风收进去）。
 * - 是人手动点的，不是自动操作：暂停中、只读模式、没开播都能发，一键接管也不清掉。
 * - “已显示”只表示提词屏真的画出来了，不代表主播看了，界面上不写“已读”。
 */
export type PrompterMessageLevel = 'normal' | 'urgent'

/** 一句话最多几个字 */
export const PROMPTER_MESSAGE_MAX = 40
export const PROMPTER_PRESETS_MAX = 12
/** 显示多久：从发出去算起 */
export const PROMPTER_MESSAGE_MS: Record<PrompterMessageLevel, number> = { normal: 20_000, urgent: 60_000 }
/** 发出去这么久提词屏还没画出来，就告诉中控 */
export const PROMPTER_MESSAGE_ACK_MS = 3_000

export interface PrompterPreset {
  id: string
  text: string
  level: PrompterMessageLevel
}

export interface PrompterMessage {
  id: string
  text: string
  level: PrompterMessageLevel
  at: number
  until: number
  /** 提词屏真的画出来的时间；没有就是还没画出来 */
  shownAt?: number
}

export interface PrompterMessagesState {
  /** 提词屏窗口开着（加载好了） */
  screenOpen: boolean
  /** 新的在前；包括刚过期、还没清掉的，显示前用 visibleMessages 挑 */
  messages: PrompterMessage[]
}

/**
 * 提词屏上现在显示哪几条，最多两条：刚发的那条一定在；另一条先挑紧急的，没有就挑最近的。紧急的排上面。
 * 提词屏和控制台都用它，两边说的才是同一回事。
 */
export function visibleMessages(messages: readonly PrompterMessage[], now: number): PrompterMessage[] {
  // 界面的时钟最多晚 0.25 秒，刚到的会“早于现在”
  const [latest, ...rest] = messages.filter((m) => now < m.until && now >= m.at - 1000).sort((a, b) => b.at - a.at)
  if (!latest) return []
  const other = rest.find((m) => m.level === 'urgent') ?? rest[0]
  return other ? [latest, other].sort((a, b) => Number(b.level === 'urgent') - Number(a.level === 'urgent')) : [latest]
}

export const DEFAULT_PROMPTER_PRESETS: readonly PrompterPreset[] = [
  { id: 'p1', text: '语速放慢一点', level: 'normal' },
  { id: 'p2', text: '回答一下评论', level: 'normal' },
  { id: 'p3', text: '提醒点关注', level: 'normal' },
  { id: 'p4', text: '该换下一个品了', level: 'normal' },
  { id: 'p5', text: '声音大一点', level: 'normal' },
  { id: 'p6', text: '再讲一遍尺码', level: 'normal' },
  { id: 'p7', text: '价格说错了，先更正', level: 'urgent' },
  { id: 'p8', text: '这个品先别讲', level: 'urgent' }
]

export interface PrompterMessageInput {
  text: string
  level: PrompterMessageLevel
  /** 点预设发的；临时打的字没有。只用来记日志 */
  presetId?: string
}
export type PrompterSendResult = { ok: true; id: string } | { ok: false; reason: 'closed' | 'empty' | 'tooLong'; message: string }

export const PROMPTER_MESSAGE_IPC = {
  get: 'prompterMessage:get',
  changed: 'prompterMessage:changed',
  send: 'prompterMessage:send',
  withdraw: 'prompterMessage:withdraw',
  shown: 'prompterMessage:shown'
} as const

/** window.wzkPrompter.messages */
export interface PrompterMessagesApi {
  /** 取一次现在的状态，并开始收 onChange */
  get(): Promise<PrompterMessagesState>
  onChange(listener: (state: PrompterMessagesState) => void): () => void
  send(input: PrompterMessageInput): Promise<PrompterSendResult>
  withdraw(id: string): Promise<void>
  /** 提词屏画出来以后回报 */
  shown(ids: string[]): void
}
