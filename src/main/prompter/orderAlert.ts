/** 下单提示（RD-0089）：盯直播大屏的累计成交数，涨了就提示。纯逻辑，不依赖 electron。 */
import type { OrderAlertState } from '@shared/prompterScreen'

export interface OrderAlertTracker {
  getState(): OrderAlertState
  setEnabled(enabled: boolean): void
  /** 大屏标签接上 / 断开 */
  setConnected(connected: boolean): void
  /** 一帧大屏快照（来自页面，按不可信数据校验）。sourceId 是哪个大屏标签，换了标签要重新取基准 */
  ingest(sample: unknown, sourceId: number): void
  /** 开播时间变了（换了一场、下播） */
  setLive(liveStartedAt: number | undefined): void
}

export function createOrderAlertTracker(_options: { onChange(state: OrderAlertState): void; now?: () => number }): OrderAlertTracker {
  return { getState: () => ({ status: 'noScreen', recent: [] }), setEnabled: () => {}, setConnected: () => {}, ingest: () => {}, setLive: () => {} }
}
