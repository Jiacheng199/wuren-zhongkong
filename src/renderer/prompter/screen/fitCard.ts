/** 商品信息要用多大的字：先用能放下的最大的，太小了就从最后一项开始不显示。纯函数，量不量得下由外面给 */

/** 在 [min, max] 里找放得下的最大的一档（像素，精确到 0.5）；连 min 都放不下返回 undefined */
export function largestFit(fits: (px: number) => boolean, min: number, max: number): number | undefined {
  if (fits(max)) return max
  if (!fits(min)) return undefined
  let [lo, hi] = [min, max]
  while (hi - lo > 0.5) {
    const mid = (lo + hi) / 2
    if (fits(mid)) lo = mid
    else hi = mid
  }
  return lo
}

/** 重点列的字号，占窗口短边的比例。comfort：两三米外还看得清的下限 */
const MAX = 0.13
const COMFORT = 0.046
const COMFORT_PX = 20
const FLOOR_PX = 6

/**
 * 画成 px 大小、只留前 keep 项其余资料，看放不放得下。
 * 小到 COMFORT 还放不下就少留一项，一项一项减；其余的都不留了还放不下，才继续缩小重点列。
 */
export function fitCard(fits: (px: number, keep: number) => boolean, more: number, vmin: number): { px: number; keep: number } {
  const max = Math.max(vmin * MAX, COMFORT_PX)
  const comfort = Math.min(max, Math.max(vmin * COMFORT, COMFORT_PX))
  for (let keep = more; keep >= 0; keep--) {
    const px = largestFit((p) => fits(p, keep), comfort, max)
    if (px !== undefined) return { px, keep }
  }
  return { px: largestFit((p) => fits(p, 0), FLOOR_PX, comfort) ?? FLOOR_PX, keep: 0 }
}
