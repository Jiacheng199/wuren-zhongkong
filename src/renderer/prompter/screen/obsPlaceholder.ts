/**
 * 认 OBS 虚拟摄像头的占位图（RD-0088）。Windows 上装了 OBS 就一直有这个设备，虚拟摄像机没启动时
 * 照样打得开，给的是这张图，设备也不会断开，只能看画面认。
 * 图是 OBS 源码里的 plugins/win-dshow/data/placeholder.png，28 到 32 版是同一个文件；设备开成多大它都拉满整张。
 */
const GRID = 8
/** 先缩成这么大再按格子平均：直接缩到 8×8 会跳着取点，取不准 */
const SAMPLE = 64

/** 占位图缩成 8×8 的亮度 */
const PLACEHOLDER = [
  [44, 44, 44, 44, 44, 44, 44, 44],
  [50, 47, 44, 84, 77, 44, 44, 44],
  [51, 51, 51, 71, 74, 44, 44, 44],
  [51, 51, 51, 71, 61, 47, 44, 44],
  [51, 51, 51, 76, 75, 51, 49, 41],
  [51, 51, 50, 47, 39, 33, 28, 28],
  [39, 33, 28, 56, 54, 28, 28, 28],
  [28, 28, 28, 28, 28, 28, 28, 28]
].flat()

/** 把画面缩成 8×8 的亮度；读不出来是 undefined */
export function lumaGrid(picture: CanvasImageSource): number[] | undefined {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = SAMPLE
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return undefined
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(picture, 0, 0, SAMPLE, SAMPLE)
  const { data } = ctx.getImageData(0, 0, SAMPLE, SAMPLE)
  const cell = SAMPLE / GRID
  const grid = new Array<number>(GRID * GRID).fill(0)
  for (let i = 0; i < SAMPLE * SAMPLE; i++) {
    const at = Math.floor(i / SAMPLE / cell) * GRID + Math.floor((i % SAMPLE) / cell)
    grid[at]! += (0.299 * data[i * 4]! + 0.587 * data[i * 4 + 1]! + 0.114 * data[i * 4 + 2]!) / (cell * cell)
  }
  return grid
}

/** 比明暗分布（相关系数），不比绝对亮度：视频转换会让整体亮一点、暗一点 */
export function isPlaceholder(luma: ArrayLike<number> | undefined): boolean {
  if (!luma) return false
  const mean = (v: ArrayLike<number>): number => Array.from(v).reduce((a, b) => a + b, 0) / v.length
  const [ma, mb] = [mean(luma), mean(PLACEHOLDER)]
  let [ab, aa, bb] = [0, 0, 0]
  PLACEHOLDER.forEach((p, i) => {
    const [a, b] = [luma[i]! - ma, p - mb]
    ab += a * b
    aa += a * a
    bb += b * b
  })
  return ab / Math.sqrt(aa * bb) > 0.95
}
