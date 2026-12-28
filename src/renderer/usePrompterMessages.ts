import { useEffect, useState } from 'react'
import type { PrompterMessagesState } from '@shared/prompterMessage'

/** 中控发给主播的话：控制台和提词屏都用。旧版主程序没有这个接口时一直是 null，两边都不显示 */
export function usePrompterMessages(): PrompterMessagesState | null {
  const [state, setState] = useState<PrompterMessagesState | null>(null)
  useEffect(() => {
    const api = window.wzkPrompter?.messages
    if (!api) return
    let alive = true
    let pushed = false
    const off = api.onChange((s) => {
      pushed = true
      if (alive) setState(s)
    })
    // 返回之前先到的推送比返回值新
    void api.get().then((s) => alive && !pushed && setState(s)).catch(() => undefined)
    return () => {
      alive = false
      off()
    }
  }, [])
  return state
}
