import type { RecapSession } from '@shared/recap'

/** 仅在主进程传递。由已授权来源提供本场的显式对应关系，时间只用于排除冲突。 */
export interface SessionBinding {
  sessionId: string
  from: number
  to: number
  roomId: string
  awemeId: string
  shopId?: string
  externalSessionId?: string
  accountId?: string
  advertiserId?: string
  startedAt: number
  endedAt: number
  timezone: string
}

const identifier = (id: unknown) => typeof id === 'string' && !!id.trim() && id.trim() === id && id !== '0' && id !== 'default'

export function verifyBinding(session: RecapSession, b?: SessionBinding): SessionBinding | undefined {
  if (!b || session.state !== 'ended' || b.sessionId !== session.id || b.from !== session.startedAt || b.to !== session.endedAt) return
  if (!identifier(b.roomId) || !identifier(b.awemeId)) return
  if ([b.shopId, b.externalSessionId, b.accountId, b.advertiserId].some((v) => v !== undefined && !identifier(v))) return
  if (!Number.isSafeInteger(b.startedAt) || !Number.isSafeInteger(b.endedAt) ||
      Math.max(b.from, b.startedAt) >= Math.min(b.to, b.endedAt)) return
  if (!b.timezone || typeof b.timezone !== 'string') return
  try {
    new Intl.DateTimeFormat('zh-CN', { timeZone: b.timezone })
  } catch {
    return
  }
  return Object.freeze({ ...b })
}
