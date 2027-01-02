export const ROI_FRESH_MS = 180_000

export type LiveRoiView =
  | { status: 'off' | 'idle' | 'waiting' | 'loading' | 'login' | 'forbidden' | 'offline' | 'missing' | 'ambiguous' | 'stale' }
  | { status: 'data'; observedAt: number; spend: number; basis?: 'marketing' | 'payment'; amount?: number; roi?: number }

export function sentinelOrigin(raw: string): string | undefined {
  // 先看原文，URL 会悄悄丢掉 :443、空用户名和 /..。
  if (typeof raw !== 'string') return
  const domain = /^https:\/\/([a-z0-9.-]{3,253})\/?$/i.exec(raw.trim())?.[1]?.toLowerCase()
  if (!domain || !/\.[a-z]{2,63}$/.test(domain) || /\.(localhost|local|localdomain|internal|lan|home)$/.test(domain)) return
  if (domain.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) || label.startsWith('xn--'))) return
  return 'https://' + domain
}
