/**
 * 开播配置、复盘、反馈在主窗口里打开（CLAUDE.md 第 31 条）：控制台底部的入口按钮要看得出哪个开着。
 * 纯函数，不碰 React、不碰 window。
 */
import type { PanelName, PanelState, WindowName, WzkApi } from '@shared/ipc'

export const NO_PANELS: PanelState = { open: [], top: null }

/** 底部入口按钮的样子：正显示着 / 开着但被别的面板挡在后面 / 没开 */
export function footerMark(panels: PanelState, name: WindowName): { className: string; note: string } {
  if (panels.top === name) return { className: ' is-open', note: '（已打开，在左边）' }
  if (panels.open.includes(name as PanelName)) return { className: ' is-behind', note: '（开着，点一下回到最上面）' }
  return { className: '', note: '' }
}

/** 取一次现在的状态；没有接口（演示、旧版本）、出错都当作一个都没开 */
export async function loadPanels(api: Partial<Pick<WzkApi, 'getPanels'>> | undefined): Promise<PanelState> {
  if (!api || typeof api.getPanels !== 'function') return NO_PANELS
  try {
    const s = await api.getPanels()
    return s && Array.isArray(s.open) ? s : NO_PANELS
  } catch {
    return NO_PANELS
  }
}
