/** 中控给主播发的话：存着现在有哪几条，状态一变就交给 onChange。纯逻辑，不依赖 electron */
import { PROMPTER_MESSAGE_ACK_MS, PROMPTER_MESSAGE_MAX, PROMPTER_MESSAGE_MS, type PrompterMessage, type PrompterMessageInput, type PrompterMessagesState, type PrompterSendResult } from '@shared/prompterMessage'
import type { LogEntry } from '@shared/types'
import { cleanText } from '@shared/cleanText'

/** 最多留几条：再早的早就被挤下去了 */
const KEEP = 6

export interface PrompterMessages {
  getState(): PrompterMessagesState
  setScreenOpen(open: boolean): void
  send(input: unknown): PrompterSendResult
  withdraw(id: unknown): void
  shown(ids: unknown): void
  dispose(): void
}

export interface PrompterMessagesOptions {
  onChange(state: PrompterMessagesState): void
  log?(entry: Pick<LogEntry, 'at' | 'feature' | 'kind' | 'summary' | 'status' | 'detail'>): void
  now?: () => number
}

export function createPrompterMessages(options: PrompterMessagesOptions): PrompterMessages {
  const now = options.now ?? Date.now
  let screenOpen = false
  let messages: PrompterMessage[] = []
  let seq = 0
  const names = new Map<string, string>()
  const timers = new Map<string, NodeJS.Timeout>()

  const getState = (): PrompterMessagesState => ({ screenOpen, messages: messages.filter((m) => now() < m.until) })
  const changed = (): void => {
    messages = messages.filter((m) => now() < m.until).slice(0, KEEP)
    for (const id of names.keys()) if (!messages.some((m) => m.id === id) && !timers.has(id)) names.delete(id)
    options.onChange(getState())
  }
  const log = (m: PrompterMessage, what: string, status: 'succeeded' | 'failed' | 'cancelled', detail: string, at = m.at): void => {
    try {
      options.log?.({ at, feature: 'F4', kind: 'prompterMessage', summary: `${what}${names.get(m.id) ?? ''}`, status, detail })
    } catch {
      // 日志写不进去（磁盘满、文件被占用）不影响发消息，也不能让主程序退出
    }
  }
  const settle = (m: PrompterMessage, status: 'succeeded' | 'failed', detail: string): void => {
    clearTimeout(timers.get(m.id))
    if (timers.delete(m.id)) log(m, '给主播发消息', status, detail)
  }

  return {
    getState,
    setScreenOpen(open) {
      if (open === screenOpen) return
      screenOpen = open
      changed()
    },
    send(input) {
      const { text: raw, level: rawLevel, presetId } = (typeof input === 'object' && input !== null ? input : {}) as Partial<PrompterMessageInput>
      const level = rawLevel === 'urgent' ? 'urgent' : 'normal'
      const text = cleanText(raw, PROMPTER_MESSAGE_MAX + 1)
      if (!text) return { ok: false, reason: 'empty', message: '还没写要发的话' }
      if ([...text].length > PROMPTER_MESSAGE_MAX) return { ok: false, reason: 'tooLong', message: `最多 ${PROMPTER_MESSAGE_MAX} 个字` }
      if (!screenOpen) return { ok: false, reason: 'closed', message: '提词屏没开，主播看不到。先打开提词屏再发' }
      const at = now()
      const m: PrompterMessage = { id: `m${at.toString(36)}-${++seq}`, text, level, at, until: at + PROMPTER_MESSAGE_MS[level] }
      // 同一句再发一次：旧的那条拿掉，换成新的重新计时，提词屏上会再动一下
      const again = messages.find((x) => x.text === text && x.level === level)
      if (again) settle(again, 'failed', '还没显示出来就重发了')
      messages = [m, ...messages.filter((x) => x !== again)]
      // 临时打的字可能带观众昵称，日志里只记字数；预设是配置里的原话，可以记
      names.set(m.id, `（${level === 'urgent' ? '紧急' : '普通'}，${typeof presetId === 'string' ? `预设：${text}` : `临时打的 ${[...text].length} 个字`}）`)
      timers.set(m.id, setTimeout(() => settle(m, 'failed', '提词屏没显示出来（可能最小化了或被挡住）'), PROMPTER_MESSAGE_ACK_MS))
      changed()
      return { ok: true, id: m.id }
    },
    withdraw(id) {
      const m = messages.find((x) => x.id === id)
      if (!m) return
      messages = messages.filter((x) => x !== m)
      settle(m, 'failed', '没显示出来就撤回了')
      log(m, '撤回给主播的消息', 'cancelled', '', now())
      changed()
    },
    shown(ids) {
      if (!Array.isArray(ids)) return
      let any = false
      const at = now()
      messages = messages.map((m) => {
        if (m.shownAt !== undefined || !ids.includes(m.id)) return m
        any = true
        settle(m, 'succeeded', `${((at - m.at) / 1000).toFixed(1)} 秒后显示在提词屏上`)
        return { ...m, shownAt: at }
      })
      if (any) changed()
    },
    dispose() {
      for (const t of timers.values()) clearTimeout(t)
      timers.clear()
    }
  }
}
