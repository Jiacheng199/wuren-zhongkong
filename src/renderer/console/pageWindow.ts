/**
 * 百应页面放在独立窗口、可以收到后台时（试验，默认关），控制台上的“查看百应页面 / 收到后台”。
 * 页面嵌在主窗口左边（separate 为 false）时什么都不显示，和以前一样。纯函数，不碰 React、不碰 window。
 */
import type { PageWindowState } from '@shared/types'
import type { WzkApi } from '@shared/ipc'

/** 每 2 秒读一次状态：运营直接点关闭页面窗口时也会变成“在后台”，要跟得上 */
export const PAGE_WINDOW_POLL_MS = 2000

export interface PageBarView {
  /** “百应页面：显示中” / “百应页面：在后台（软件照常读和点）” */
  status: string
  /** 按钮文字 */
  button: string
  /** 点按钮时传给 setPageSummoned 的值 */
  target: boolean
  /** 按钮旁的说明：调出时会自动暂停 */
  hint?: string
  summoned: boolean
}

export function pageBarView(state: PageWindowState | null | undefined): PageBarView | null {
  if (!state || !state.separate) return null
  if (state.summoned) {
    return { status: '百应页面：显示中', button: '收到后台', target: false, summoned: true, hint: '看完收回去，再点“恢复”' }
  }
  return { status: '百应页面：在后台（软件照常读和点）', button: '查看百应页面', target: true, summoned: false, hint: '调出时会自动暂停' }
}

/** 取状态；没有接口、出错都返回 null（界面就不显示） */
export async function loadPageWindowState(api: Partial<Pick<WzkApi, 'getPageWindowState'>> | undefined): Promise<PageWindowState | null> {
  if (!api || typeof api.getPageWindowState !== 'function') return null
  try {
    return (await api.getPageWindowState()) ?? null
  } catch {
    return null
  }
}

export interface ToggleResult {
  state: PageWindowState | null
  /** 失败时给运营看的话；成功为 undefined */
  error?: string
}

/** 点按钮：调 setPageSummoned；失败时带上主进程给的 message，没有 message 也给一句 */
export async function togglePageWindow(api: Partial<Pick<WzkApi, 'setPageSummoned'>> | undefined, target: boolean): Promise<ToggleResult> {
  if (!api || typeof api.setPageSummoned !== 'function') return { state: null, error: '这个版本不支持调出百应页面' }
  try {
    const r = await api.setPageSummoned(target)
    if (r.ok) return { state: r.state }
    return { state: r.state ?? null, error: r.message || (target ? '没能调出百应页面' : '没能收到后台') }
  } catch (e) {
    return { state: null, error: `${target ? '没能调出百应页面' : '没能收到后台'}：${e instanceof Error ? e.message : String(e)}` }
  }
}

export interface EnterBackgroundResult {
  ok: boolean
  state?: PageWindowState
  /** 失败时给运营看的中文提示；成功为 undefined */
  error?: string
}

/** 一键开启“后台运行”（或切回已打开的直播浏览页）；兼容旧版本缺接口与异常 */
export async function enterBackgroundBrowse(
  api: Partial<Pick<WzkApi, 'enterBackgroundBrowse'>> | undefined
): Promise<EnterBackgroundResult> {
  if (!api || typeof api.enterBackgroundBrowse !== 'function') {
    return { ok: false, error: '当前版本暂不支持一键开启，请点左侧顶部“后台运行”' }
  }
  try {
    const r = await api.enterBackgroundBrowse()
    if (r.ok) return { ok: true, state: r.state }
    return { ok: false, state: r.state, error: r.message || '没能开启后台运行，请点左侧顶部“后台运行”' }
  } catch (e) {
    return { ok: false, error: `没能开启后台运行：${e instanceof Error ? e.message : String(e)}` }
  }
}

/** 一键关闭当前直播浏览页并返回原页；兼容旧版本缺接口与异常 */
export async function closeBackgroundBrowse(
  api: Partial<Pick<WzkApi, 'closeBackgroundBrowse'>> | undefined
): Promise<EnterBackgroundResult> {
  if (!api || typeof api.closeBackgroundBrowse !== 'function') {
    return { ok: false, error: '当前版本暂不支持一键关闭，请点左侧“直播浏览”标签上的 ×' }
  }
  try {
    const r = await api.closeBackgroundBrowse()
    if (r.ok) return { ok: true, state: r.state }
    return { ok: false, state: r.state, error: r.message || '没能关闭直播浏览页，请点左侧“直播浏览”标签上的 ×' }
  } catch (e) {
    return { ok: false, error: `没能关闭直播浏览页：${e instanceof Error ? e.message : String(e)}` }
  }
}
