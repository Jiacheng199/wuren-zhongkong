/** 一键接管按钮上的小字：只写现在真正管用的键 */
import type { TakeoverHotkeyState } from '@shared/types'

export interface TakeoverHint {
  main: string
  /** 要提醒的事，另起一行 */
  note?: string
}

/** hotkey 为空 = 旧版主程序或演示，不知道哪个键能用，就不提键 */
export function takeoverHint(hotkey: TakeoverHotkeyState | undefined): TakeoverHint {
  const main = '立刻停下全部自动操作'
  if (!hotkey) return { main }
  if (!hotkey.active.length) return { main, note: '切到别的软件时快捷键用不了，请点这个按钮' }
  return {
    main: `${hotkey.active.join(' 或 ')}（笔记本可能还要按 Fn）· ${main}`,
    ...(hotkey.active.includes('F12') ? {} : { note: '切到别的软件时，只按 F12 没反应，要连 Ctrl 一起按' })
  }
}
