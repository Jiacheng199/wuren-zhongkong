import type { Rect } from '@shared/adapter'
import type { LocateResultEx, PageBlockerKind } from '../../preload/page/protocol'
import { formatRecheckCoveredMessage } from './blockerMessage'

/**
 * 页面这一下没读全、没就绪（商品列表正在重画、页面还在加载、原页刚拿到焦点之类）。
 * 只算这一次动作没成，不停掉别的自动操作（RD-0087）。登录失效、断网、下播、换场、弹窗挡住不用它，那些要停掉全部。
 */
export class PageNotReadyError extends Error {}

/** 点之前最后一次核对时页面没有在刷新，看到的位置可能是旧的：不点，只算这一次没成（RD-0026） */
export function assertDrawn(found: Pick<LocateResultEx, 'undrawn'>): void {
  if (found.undrawn) throw new PageNotReadyError('百应页面没有在刷新，看到的位置可能是旧的')
}

/** 点之前最后一次核对时被挡住了。左边展开的菜单只算这一次没成（RD-0104），弹窗照旧 */
export function coveredAtLast(kind: PageBlockerKind | undefined, label?: string): Error {
  const message = formatRecheckCoveredMessage(kind, label)
  return kind === 'sideMenu' ? new PageNotReadyError(message) : Error(message)
}

/** 点之前最后一次核对，只有按钮的位置变了（页面刚重画、宽度刚变、列表刚挪动），一下都没点：可以重新找一次再点 */
export class ButtonMovedError extends PageNotReadyError {}

/** 点之前核对到的按钮和刚才找到的不在同一个位置，或者已经出了屏幕（重新找的时候会再滚进来）；没变返回 undefined */
export function buttonMoved(from: Rect, now: Pick<LocateResultEx, 'rect' | 'hidden'>): ButtonMovedError | undefined {
  const to = now.rect
  if (!to || (now.hidden !== 'offscreen' && to.x === from.x && to.y === from.y && to.width === from.width && to.height === from.height)) return
  const at = (b: Rect): string => `(${Math.round(b.x)}, ${Math.round(b.y)}) ${Math.round(b.width)}×${Math.round(b.height)}`
  return new ButtonMovedError(`讲解按钮的位置有变化（刚才在 ${at(from)}，点之前到了 ${at(to)}${now.hidden === 'offscreen' ? '，不在屏幕内' : ''}）`)
}
