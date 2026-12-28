import type { ObsPictureFrame } from '@shared/prompterScreen'

/**
 * 把一张张图片画出来：同一时间只解一张，来不及就丢掉中间的，只画最新的。
 * 解不开的（坏图）跳过，留着上一张。
 */
export function createFramePainter(draw: (bitmap: ImageBitmap) => void, decode: (blob: Blob) => Promise<ImageBitmap> = (b) => createImageBitmap(b)) {
  let latest: ObsPictureFrame | undefined
  let busy = false
  let stopped = false
  const run = async (): Promise<void> => {
    if (busy) return
    busy = true
    while (latest) {
      const frame = latest
      latest = undefined
      try {
        const bitmap = await decode(new Blob([frame.data as Uint8Array<ArrayBuffer>], { type: frame.mime }))
        if (!stopped) draw(bitmap)
        bitmap.close()
      } catch {
        // 坏图
      }
    }
    busy = false
  }
  return {
    push(frame: ObsPictureFrame): void {
      if (stopped) return
      latest = frame
      void run()
    },
    stop(): void {
      stopped = true
      latest = undefined
    }
  }
}
