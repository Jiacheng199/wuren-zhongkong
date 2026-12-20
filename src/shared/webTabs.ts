export const workPageMinimum = { width: 1280, height: 800 } as const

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
