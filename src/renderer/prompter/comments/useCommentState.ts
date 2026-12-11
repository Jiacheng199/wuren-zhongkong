import { useEffect, useState } from 'react'
import type { CommentAssistantState, CommentsApi } from './types'

/**
 * 订阅评论助手状态。window.wzk 还没有 getComments / onComments（等集成会话加）时返回 null，
 * 界面显示“暂时没有集中的问题”，不报错。
 */
export function useCommentState(): CommentAssistantState | null {
  const [state, setState] = useState<CommentAssistantState | null>(null)
  useEffect(() => {
    const api = (window as unknown as { wzk?: Partial<CommentsApi> }).wzk
    if (!api || typeof api.getComments !== 'function' || typeof api.onComments !== 'function') return
    let alive = true
    void api
      .getComments()
      .then((s) => {
        if (alive) setState(s)
      })
      .catch(() => undefined)
    const off = api.onComments(setState)
    return () => {
      alive = false
      off()
    }
  }, [])
  return state
}
