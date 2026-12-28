/** 实时评论（RD-0090）：把页面上读到的评论攒成“最近这些条”推给提词屏。纯逻辑，不依赖 electron。 */
import type { PageComment } from '@shared/adapter'
import type { LiveCommentsState } from '@shared/prompterScreen'

export interface LiveCommentFeed {
  getState(): LiveCommentsState
  setConfig(config: { enabled: boolean; showUser: boolean }): void
  ingest(comment: PageComment): void
  setLive(liveStartedAt: number | undefined): void
  dispose(): void
}

export function createLiveCommentFeed(_options: { onChange(state: LiveCommentsState): void; now?: () => number }): LiveCommentFeed {
  return { getState: () => ({ enabled: true, live: false, comments: [] }), setConfig: () => {}, ingest: () => {}, setLive: () => {}, dispose: () => {} }
}
