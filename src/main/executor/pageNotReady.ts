/**
 * 页面这一下没读全、没就绪（商品列表正在重画、页面还在加载、原页刚拿到焦点之类）。
 * 只算这一次动作没成，不停掉别的自动操作（RD-0087）。登录失效、断网、下播、换场、弹窗挡住不用它，那些要停掉全部。
 */
export class PageNotReadyError extends Error {}

/** 点之前最后一次核对，只有按钮的位置变了（页面刚重画、宽度刚变、列表刚挪动），一下都没点：可以重新找一次再点 */
export class ButtonMovedError extends PageNotReadyError {}

type Box = { x: number; y: number; width: number; height: number }
export function buttonMoved(from: Box, to: Box): ButtonMovedError {
  const at = (b: Box): string => `(${Math.round(b.x)}, ${Math.round(b.y)}) ${Math.round(b.width)}×${Math.round(b.height)}`
  return new ButtonMovedError(`讲解按钮的位置有变化（刚才在 ${at(from)}，点之前到了 ${at(to)}）`)
}
