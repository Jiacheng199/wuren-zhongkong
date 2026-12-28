/** 排版测试里代替 ObsView：画一张指定横竖的图，不碰摄像头和 OBS */
import { useEffect, useRef } from 'react'

export function ObsView({ status }: { status?: { sourceName?: string } }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const wide = status?.sourceName === 'wide'
  useEffect(() => {
    const el = canvas.current!
    ;[el.width, el.height] = wide ? [1920, 1080] : [1080, 1920]
    const g = el.getContext('2d')!
    g.fillStyle = '#5b3fa8'
    g.fillRect(0, 0, el.width, el.height)
    g.strokeStyle = '#ffd84c'
    g.lineWidth = 24
    g.strokeRect(12, 12, el.width - 24, el.height - 24)
  }, [wide])
  return (
    <div style={{ position: 'absolute', inset: 0, background: '#000' }}>
      <canvas ref={canvas} style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
    </div>
  )
}
