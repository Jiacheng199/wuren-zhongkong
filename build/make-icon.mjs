// 生成占位图标 build/icon.png（512×512）：蓝底圆角方块 + 白色圆环和中心圆点。
// 只用 Node 自带的 zlib 写 PNG，不需要装图像工具。正式图标出来后直接替换 icon.png 即可。
// 运行：node build/make-icon.mjs
import { writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const S = 512
const px = Buffer.alloc(S * S * 4)
const inRoundRect = (x, y, r) => {
  const m = 24
  const cx = Math.min(Math.max(x, m + r), S - m - r)
  const cy = Math.min(Math.max(y, m + r), S - m - r)
  return x >= m && x < S - m && y >= m && y < S - m && (x - cx) ** 2 + (y - cy) ** 2 <= r * r
}
for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const i = (y * S + x) * 4
    if (!inRoundRect(x + 0.5, y + 0.5, 96)) continue
    const d = Math.hypot(x + 0.5 - S / 2, y + 0.5 - S / 2)
    const white = (d > 130 && d < 170) || d < 60
    const [r, g, b] = white ? [255, 255, 255] : [22, 119, 255]
    px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = 255
  }
}
const raw = Buffer.alloc((S * 4 + 1) * S)
for (let y = 0; y < S; y++) px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4)

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc = (buf) => {
  let c = 0xffffffff
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type), data])
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td))
  return Buffer.concat([len, td, c])
}
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4)
ihdr[8] = 8; ihdr[9] = 6
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw)),
  chunk('IEND', Buffer.alloc(0))
])
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), 'icon.png'), png)
console.log('已生成 build/icon.png')
