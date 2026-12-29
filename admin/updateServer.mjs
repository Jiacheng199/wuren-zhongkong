/**
 * 办公室 Mac mini 局域网只读升级与热更新静态服务（RD-0071）。
 *
 * 安全与运行特性：
 * - 零外部依赖，仅用 Node 内置 http/fs/path；
 * - 仅允许 GET / HEAD，只读暴露固定目录（默认 ~/Library/Application Support/无人中控台管理/updates）；
 * - 严格后缀白名单（.yml / .sig / .json / .exe / .blockmap / .tar.gz / .json.gz），拒绝隐藏文件、路径穿越与符号链接；
 * - 支持 HTTP Range（206 Partial Content），兼容 electron-updater .blockmap 差分增量下载；
 * - 提供 /health 只读健康探针（不暴露绝对路径与任何密钥）。
 */
import { createServer } from 'node:http'
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

export const DEFAULT_UPDATES_DIR = join(homedir(), 'Library', 'Application Support', '无人中控台管理', 'updates')
export const DEFAULT_UPDATES_PORT = 18740

const ALLOWED_EXT_RE = /\.(?:yml|sig|json|exe|blockmap|tar\.gz|json\.gz)$/i

const CONTENT_TYPES = [
  [/\.yml$/i, 'text/yaml; charset=utf-8'],
  [/\.(?:sig|json)$/i, 'application/json; charset=utf-8'],
  [/\.(?:tar|json)\.gz$/i, 'application/gzip'],
  [/\.blockmap$/i, 'application/octet-stream'],
  [/\.exe$/i, 'application/octet-stream']
]

function contentTypeFor(name) {
  for (const [re, type] of CONTENT_TYPES) if (re.test(name)) return type
  return 'application/octet-stream'
}

function resolveSafeFile(rootDir, rawPathname) {
  let decoded
  try {
    decoded = decodeURIComponent(rawPathname)
  } catch {
    return { error: 400 }
  }
  const clean = decoded.replace(/^\/+/, '')
  if (!clean || clean.includes('\0') || clean.includes('\\')) return { error: 400 }
  const segments = clean.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) return { error: 403 }
  }
  if (!ALLOWED_EXT_RE.test(clean)) return { error: 403 }

  const absRoot = resolve(rootDir)
  const target = resolve(absRoot, clean)
  if (target !== absRoot && !target.startsWith(absRoot + sep)) return { error: 403 }

  // 逐级检查，禁止通过符号链接逃逸目录
  let cur = absRoot
  for (const seg of segments) {
    cur = join(cur, seg)
    if (!existsSync(cur)) return { error: 404 }
    const st = lstatSync(cur)
    if (st.isSymbolicLink()) return { error: 403 }
  }
  const stat = lstatSync(target)
  if (!stat.isFile()) return { error: 404 }
  return { file: target, stat }
}

function readLatestVersion(rootDir) {
  try {
    const yml = readFileSync(join(rootDir, 'latest.yml'), 'utf8')
    const m = /^version:[ \t]*(\S+)/m.exec(yml)
    return m ? m[1] : null
  } catch {
    return null
  }
}

export function createUpdateServer(options = {}) {
  const rootDir = resolve(options.dir || DEFAULT_UPDATES_DIR)
  mkdirSync(rootDir, { recursive: true })

  const server = createServer((req, res) => {
    const method = req.method || 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' })
      res.end('Method Not Allowed')
      return
    }

    let pathname = '/'
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Bad Request')
      return
    }

    if (pathname === '/health') {
      const body = JSON.stringify({
        ok: true,
        latestVersion: readLatestVersion(rootDir),
        hasSignature: existsSync(join(rootDir, 'latest.yml.sig'))
      })
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': String(Buffer.byteLength(body))
      })
      if (method === 'HEAD') res.end()
      else res.end(body)
      return
    }

    const resolved = resolveSafeFile(rootDir, pathname)
    if (resolved.error) {
      res.writeHead(resolved.error, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(resolved.error === 404 ? 'Not Found' : resolved.error === 403 ? 'Forbidden' : 'Bad Request')
      return
    }

    const { file, stat } = resolved
    const total = stat.size
    const baseHeaders = {
      'Content-Type': contentTypeFor(file),
      'Accept-Ranges': 'bytes',
      'Cache-Control': /\.(?:yml|sig|json)$/i.test(file) ? 'no-store' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff'
    }

    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : ''
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader)
      if (!m || (!m[1] && !m[2])) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` })
        res.end()
        return
      }
      let start = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]))
      let end = m[2] && m[1] ? Number(m[2]) : total - 1
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` })
        res.end()
        return
      }
      end = Math.min(end, total - 1)
      const length = end - start + 1
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(length)
      })
      if (method === 'HEAD') {
        res.end()
        return
      }
      createReadStream(file, { start, end }).pipe(res)
      return
    }

    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': String(total)
    })
    if (method === 'HEAD') {
      res.end()
      return
    }
    createReadStream(file).pipe(res)
  })

  return { server, rootDir }
}

function isEntrypoint() {
  return process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
}

if (isEntrypoint()) {
  const dir = process.env['WZK_UPDATES_DIR'] || DEFAULT_UPDATES_DIR
  const host = process.env['WZK_UPDATES_HOST'] || '0.0.0.0'
  const port = Number(process.env['WZK_UPDATES_PORT']) || DEFAULT_UPDATES_PORT
  const { server, rootDir } = createUpdateServer({ dir })
  server.listen(port, host, () => {
    console.log(`[wzk-updates] 局域网只读升级服务已启动：http://${host}:${port}/ -> ${rootDir}`)
  })
}
