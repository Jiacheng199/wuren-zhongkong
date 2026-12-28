/**
 * 一键接管的快捷键。Windows 把单独的 F12 留给调试器，几乎注册不上，所以同时注册 Ctrl + F12；
 * 本软件自己的窗口里按 F12 不靠全局注册，由 handleInput 接。
 */
import type { TakeoverHotkeyState } from '@shared/types'
import type { HotkeyStatus } from './selfcheck/types'

export const HOTKEY_RETRY_MS = 10_000
const KEYS: readonly string[] = ['F12', 'Control+F12']
const label = (acc: string): string => acc.replace('Control+', 'Ctrl + ')

export interface GlobalShortcutLike {
  register(accelerator: string, callback: () => void): boolean
  unregister(accelerator: string): void
}
export interface TakeoverHotkeyOptions {
  shortcuts: GlobalShortcutLike
  onTakeover: () => void
  /** 注册情况变了才调（第一次一定调） */
  onState: (state: TakeoverHotkeyState) => void
}
export interface TakeoverHotkeys {
  /** 开始注册全局快捷键。测试实例不调：全系统只有一个程序能占，占了直播用的那个就接管不了 */
  start(): void
  /** 本软件自己的窗口里按键：是 F12 就接管。返回 true = 这个键不要再交给页面 */
  handleInput(input: { type: string; key: string; isAutoRepeat: boolean }): boolean
  getState(): TakeoverHotkeyState
  /** 反馈里的一行 */
  feedbackLine(): string
  dispose(): void
}

export function createTakeoverHotkeys(o: TakeoverHotkeyOptions): TakeoverHotkeys {
  const held = new Set<string>()
  let started = false
  let timer: NodeJS.Timeout | undefined
  let last = ''
  const getState = (): TakeoverHotkeyState => ({
    active: KEYS.filter((a) => held.has(a)).map(label),
    failed: KEYS.filter((a) => !held.has(a)).map(label)
  })
  const attempt = (): void => {
    for (const acc of KEYS) {
      if (held.has(acc)) continue
      try {
        if (o.shortcuts.register(acc, o.onTakeover)) held.add(acc)
      } catch {
        // 当作没注册上，下次再试
      }
    }
    // 注册上的一直留着：不因为 F12 后来能用了就放掉 Ctrl + F12，免得直播中途换键
    if (held.size < KEYS.length) {
      timer = setTimeout(attempt, HOTKEY_RETRY_MS)
      timer.unref?.()
    }
    const state = getState()
    const sign = JSON.stringify(state)
    if (sign === last) return
    try {
      o.onState(state)
      last = sign
    } catch {
      // 告警没提成，下次再试时重新提
    }
  }
  return {
    start() {
      if (started) return
      started = true
      attempt()
    },
    handleInput(input) {
      if (input.key !== 'F12') return false
      if (input.type === 'keyDown' && !input.isAutoRepeat) o.onTakeover()
      return true
    },
    getState,
    feedbackLine() {
      if (!started) return '接管快捷键：没注册（测试模式）'
      const { active, failed } = getState()
      if (!active.length) return `接管快捷键：都没注册上（${failed.join('、')}）`
      const rest = failed.map((k) => `；${k} 没注册上${k === 'F12' ? '（只在本软件窗口里管用）' : ''}`)
      return `接管快捷键：${active.join('、')} 可用${rest.join('')}`
    },
    dispose() {
      clearTimeout(timer)
      for (const acc of held) o.shortcuts.unregister(acc)
      held.clear()
    }
  }
}

/** 给开播自检：有一个键管用就算通过，单按 F12 不管用时说清楚 */
export function hotkeySelfCheck({ active, failed }: TakeoverHotkeyState): HotkeyStatus {
  if (!active.length) return { key: failed.join('、'), registered: false }
  return {
    key: active.join('、'),
    registered: true,
    ...(active.includes('F12') ? {} : { note: '单独按 F12 只在本软件窗口里管用：Windows 把它留给了调试程序，不是软件冲突' })
  }
}
