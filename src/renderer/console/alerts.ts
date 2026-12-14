/**
 * 关掉告警：每条告警的“×”和“全部关掉”。关掉只是不再显示，不恢复、不解除停用；同样的问题再出现会重新告警。
 * 只读模式的常驻提示条不是告警，关告警不影响它。纯函数，不碰 React、不碰 window。
 */
import type { WzkApi } from '@shared/ipc'

/** 告警到这么多条时出现“全部关掉” */
export const DISMISS_ALL_MIN = 3

export function showDismissAll(count: number): boolean {
  return count >= DISMISS_ALL_MIN
}

export type DismissResult = { ok: boolean; message?: string }

/** 调 dismissAlert；没有接口、抛错都返回一句给运营看的话 */
export async function dismissAlert(api: Partial<Pick<WzkApi, 'dismissAlert'>> | undefined, id: string): Promise<DismissResult> {
  if (!api || typeof api.dismissAlert !== 'function') return { ok: false, message: '这个版本还不能关掉告警' }
  try {
    const r = await api.dismissAlert(id)
    return r.ok ? { ok: true } : { ok: false, message: r.message || '没能关掉这条告警' }
  } catch (e) {
    return { ok: false, message: `没能关掉这条告警：${e instanceof Error ? e.message : String(e)}` }
  }
}

/** “全部关掉”的结果合成一句：全成功为 null；失败的说明相同就只说一次 */
export function summarizeDismissAll(results: DismissResult[]): string | null {
  const failed = results.filter((r) => !r.ok)
  if (failed.length === 0) return null
  const messages = [...new Set(failed.map((r) => r.message || '没能关掉'))]
  const head = failed.length === results.length ? '一条都没关掉' : `有 ${failed.length} 条没关掉`
  return `${head}：${messages.join('；')}`
}
