/**
 * 给播放窗口取素材文件用的本机小服务：只监听 127.0.0.1，随机端口，地址里带随机口令。
 *
 * 为什么不直接用 file://：开发版的界面从 http://localhost 加载，浏览器内核不让 http 页面读本地文件；
 * 自定义协议要在 app ready 之前注册、而且全程序只能注册一次（registerSchemesAsPrivileged），不适合在模块里做。
 * 本机服务支持 Range（视频要用），只监听回环地址，Windows 防火墙不会弹窗（未在 Windows 上实测）。
 *
 * 只给 media 文件夹里的文件，文件名不许带目录；口令不对一律 404。
 */
import { randomBytes } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { extname } from 'node:path'

const MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm'
}

export interface MediaServer {
  /** 文件名 → 播放地址 */
  urlFor(name: string): string
  readonly port: number
  close(): Promise<void>
}

/** 解析 Range 头，只认单段 bytes=a-b / a- / -n；不合法返回 'invalid' */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | 'invalid' {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid'
  let start: number
  let end: number
  if (m[1] === '') {
    const n = Number(m[2])
    if (n === 0) return 'invalid'
    start = Math.max(0, size - n)
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  if (start > end || start >= size) return 'invalid'
  return { start, end }
}

export async function startMediaServer(resolve: (name: string) => string | null): Promise<MediaServer> {
  const token = randomBytes(16).toString('hex')
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const parts = url.pathname.split('/').filter(Boolean)
      const name = parts.length === 2 && parts[0] === token ? decodeURIComponent(parts[1]!) : null
      const path = name ? resolve(name) : null
      if (!path || (req.method !== 'GET' && req.method !== 'HEAD')) {
        res.writeHead(404).end()
        return
      }
      const size = statSync(path).size
      const type = MIME[extname(path).toLowerCase()] ?? 'application/octet-stream'
      const range = parseRange(req.headers.range, size)
      const common = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }
      if (range === 'invalid') {
        res.writeHead(416, { ...common, 'Content-Range': `bytes */${size}` }).end()
        return
      }
      const { start, end } = range ?? { start: 0, end: size - 1 }
      res.writeHead(range ? 206 : 200, { ...common, 'Content-Length': String(end - start + 1), ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) })
      if (req.method === 'HEAD' || size === 0) {
        res.end()
        return
      }
      const stream = createReadStream(path, { start, end })
      stream.on('error', () => res.destroy())
      stream.pipe(res)
    } catch {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  }
  const server: Server = createServer(handler)
  server.on('error', (e) => console.warn('[media] 本机素材服务出错:', e.message))
  await new Promise<void>((ok, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', fail)
      ok()
    })
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    port,
    urlFor: (name) => `http://127.0.0.1:${port}/${token}/${encodeURIComponent(name)}`,
    close: () =>
      new Promise<void>((ok) => {
        server.close(() => ok())
        server.closeAllConnections()
      })
  }
}
