/** 提词屏上中控发来的话（RD-0095）：放在顶栏里另起一行，把下面的内容往下推。只显示，不能操作。 */
import { useEffect } from 'react'
import type { PrompterMessage } from '@shared/prompterMessage'
import './operatorMessages.css'

/** 最后这一小段用来淡出（界面每 0.25 秒刷新一次，留两次刷新的余量） */
const LEAVE_MS = 500
/** 超过这么多字算长：紧急的字号降一档 */
const isLong = (m: PrompterMessage): boolean => [...m.text].length > 14

/** messages 是用 visibleMessages 挑好的；onShown 要传固定的函数，每次渲染都新建会反复重等两帧 */
export function OperatorMessages({ messages, now, onShown }: { messages: readonly PrompterMessage[]; now: number; onShown?(ids: string[]): void }) {
  const waiting = messages
    .filter((m) => m.shownAt === undefined)
    .map((m) => m.id)
    .join()
  // 过两帧才算真的画出来：窗口最小化、被整个盖住时不出帧，就不会回报
  useEffect(() => {
    if (!waiting || !onShown) return
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => onShown(waiting.split(',')))
    })
    return () => cancelAnimationFrame(frame)
  }, [waiting, onShown])
  if (messages.length === 0) return null
  return (
    <div className="pm" role="status" aria-label="中控发来的话" data-testid="prompter-operator-messages">
      {messages.map((m) => (
        <div
          key={m.id}
          className={`pm-item pm-${m.level}${isLong(m) ? ' pm-long' : ''}${m.until - now <= LEAVE_MS ? ' pm-leaving' : ''}`}
          data-message-id={m.id}
        >
          <span className="pm-from">{m.level === 'urgent' ? '紧急' : '中控'}</span>
          <span className="pm-text">{m.text}</span>
        </div>
      ))}
    </div>
  )
}
