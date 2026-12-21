// 真实百应直播中控台在桌面宽度下商品行右侧“讲解”按钮右边缘约 1378px，隐藏工作页至少保留 1500×800 以避免按钮落出视口右侧。
export const workPageMinimum = { width: 1500, height: 800 } as const

export function hiddenWorkBounds<T extends { width: number; height: number }>(bounds: T): T {
  const width = Math.max(bounds.width, workPageMinimum.width)
  const height = Math.max(bounds.height, workPageMinimum.height)
  return width === bounds.width && height === bounds.height ? bounds : { ...bounds, width, height }
}

export interface TabState {
  canBrowse: boolean
  browse: number
  prompt: number
  status: 'confirmable' | 'checking' | 'ready' | 'paused'
  active: number
  away: boolean
  notice: string
  back: boolean
  forward: boolean
  tabs: { id: number; title: string }[]
}

export function isLogin(url: URL) {
  return /(^|\.)(sso\.douyin\.com|douyinec\.com)$/.test(url.hostname) ||
    /\/(login|logout|passport|oauth2?|sso|auth)(\/|$)/i.test(url.pathname)
}
