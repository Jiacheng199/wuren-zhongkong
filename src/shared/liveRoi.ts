export const ROI_FRESH_MS = 180_000

export type LiveRoiView =
  | { status: 'off' | 'idle' | 'waiting' | 'loading' | 'login' | 'forbidden' | 'offline' | 'missing' | 'ambiguous' | 'stale' }
  | { status: 'data'; observedAt: number; spend: number; basis?: 'marketing' | 'payment'; amount?: number; roi?: number }
