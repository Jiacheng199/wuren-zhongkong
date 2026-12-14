/** OBS 地址（纯函数，不引用 node，界面里校验也用） */
export const DEFAULT_OBS_URL = 'ws://127.0.0.1:4455'

/** OBS 地址：只认 ws:// 和 wss://，要有主机和端口 */
export function obsUrlProblem(url: string): string | null {
  try {
    const u = new URL(url)
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return 'OBS 地址要以 ws:// 开头，比如 ws://127.0.0.1:4455'
    if (!u.hostname) return 'OBS 地址里没有主机名'
    return null
  } catch {
    return 'OBS 地址格式不对，比如 ws://127.0.0.1:4455'
  }
}

