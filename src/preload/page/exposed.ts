/**
 * 输入框被浮层盖住一部分时，找出露着的那一块（RD-0104）。
 * 在框里按格子取点，看每个点上最上面一层是不是它自己，取全都露着的、面积最大的一块长方形。
 * 四条边都落在看过的点上，所以给出来的这一块真的露着；和真正的边最多差一格。
 */
import type { Rect } from '@shared/adapter'

/** 格子多大，像素 */
const STEP = 8
/** 每个方向最多取这么多格，框特别大时格子跟着变大 */
const MAX_CELLS = 60
/** 露着的比这还小就不点：太靠边，坐标一取整就可能点到外面 */
const MIN_WIDTH = 40
const MIN_HEIGHT = 12

export function exposedPart(rect: Rect, hit: (p: { x: number; y: number }) => boolean): Rect | undefined {
  if (rect.width < MIN_WIDTH || rect.height < MIN_HEIGHT) return undefined
  const line = (from: number, size: number): number[] => {
    const cells = Math.min(MAX_CELLS, Math.ceil((size - 2) / STEP))
    return Array.from({ length: cells + 1 }, (_, i) => from + 1 + ((size - 2) * i) / cells)
  }
  const xs = line(rect.x, rect.width)
  const ys = line(rect.y, rect.height)
  const open = ys.map((y) => xs.map((x) => hit({ x, y })))
  let best: Rect | undefined
  for (let top = 0; top < ys.length; top++) {
    // 从 top 这一行到 bottom 这一行，每一列是不是一直露着
    const column = xs.map(() => true)
    for (let bottom = top; bottom < ys.length; bottom++) {
      const height = ys[bottom]! - ys[top]!
      let from = -1
      for (let i = 0; i < xs.length; i++) {
        column[i] &&= open[bottom]![i]!
        if (!column[i]) {
          from = -1
          continue
        }
        if (from < 0) from = i
        const width = xs[i]! - xs[from]!
        if (width < MIN_WIDTH || height < MIN_HEIGHT || (best && width * height <= best.width * best.height)) continue
        best = { x: xs[from]!, y: ys[top]!, width, height }
      }
    }
  }
  // 点的是正中间，这个点也要真的露着
  return best && hit({ x: best.x + best.width / 2, y: best.y + best.height / 2 }) ? best : undefined
}
