/**
 * 把仓库里的 Mac 管理后台拼成一个文件，给 launchd 常驻用。只生成，不替换、不重启。
 *   node scripts/build-admin.mjs <现在部署的 server.mjs> <输出文件> [多维表格编号/数据表编号]
 * 群号、飞书产品信息表的编号和“功能架构”图册只在部署的那份里有（不进公开仓库），所以从现有的那份里取；
 * 产品信息表的编号第一次部署时用第三个参数给。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'

const [live, out, productTable] = process.argv.slice(2)
assert(live && out && live !== out, '用法：node scripts/build-admin.mjs <现在部署的 server.mjs> <输出文件> [多维表格编号/数据表编号]')
const root = fileURLToPath(new URL('..', import.meta.url))
const read = f => readFileSync(root + f, 'utf8')
const old = readFileSync(live, 'utf8')

const chat = /^process\.env\.WZK_FEEDBACK_CHAT_ID = '[^'\n]+'$/m.exec(old)
const assetLine = /^const assets = (.+)$/m.exec(old)
assert(chat && assetLine, '现有文件里找不到群号或界面资源')
assert(!productTable || /^[A-Za-z0-9]+\/tbl[A-Za-z0-9]+$/.test(productTable), '产品信息表的编号写法不对')
const product = productTable ? `process.env.WZK_PRODUCT_TABLE = '${productTable}'` : /^process\.env\.WZK_PRODUCT_TABLE = '[^'\n]+'$/m.exec(old)?.[0]
assert(product, '现有文件里没有产品信息表的编号，请用第三个参数给一次')
const oldAssets = JSON.parse(assetLine[1])
const cut = (text, mark) => { const i = text.indexOf(mark); assert(i > 0, '找不到图册资源 ' + mark); return text.slice(i) }
const head = '<b>无人中控台</b>　/　设备管理</div>'
assert(read('admin/index.html').includes(head) && oldAssets.flows, '页头或图册内容变了')
const assets = {
  '/index.html': read('admin/index.html').replace(head, '<b>无人中控台</b>　/　设备管理 <button id="guide">功能架构</button></div>'),
  '/style.css': read('admin/style.css') + '\n' + cut(oldAssets['/style.css'], '\n#guide{'),
  '/admin.js': read('admin/admin.js') + '\n' + cut(oldAssets['/admin.js'], "\n$('guide').onclick ="),
  flows: oldAssets.flows
}

const ENTRY = '\nif (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)'
const swap = (s, a, b) => { assert(s.split(a).length === 2, '找不到要替换的一行：' + a); return s.replace(a, () => b) }
/** 去掉 import 和命令行入口；各模块拼进同一个作用域，顶层名字不能重复（node --check 会拦） */
function part(file) {
  let s = read(file)
  if (file.endsWith('.ts')) s = stripTypeScriptTypes(s)
  const i = s.indexOf(ENTRY)
  if (i > 0) s = s.slice(0, i)
  s = s.replace(/^import .+$/gm, '')
  assert(!/^import\b/m.test(s), file + ' 里的 import 要写成一行')
  return `// --- ${file} ---\n${s.trim()}\n`
}
let server = part('admin/server.mjs').replaceAll('UUID_RE', 'PROBE_UUID_RE')
server = swap(server, "return readFileSync(new URL('.' + file, import.meta.url), 'utf8')", 'return assets[file]')
server = swap(server, "    if (x.action === 'list') {", "    if (x.action === 'architecture') return { flows: assets.flows }\n    if (x.action === 'list') {")
const main = read('admin/server.mjs').split(ENTRY)[1]
assert(main, '找不到后台的启动入口')
// 常驻服务不自动弹浏览器
const start = main.replace(/^\s*open\(\)\n/gm, '').replace(/^\s*console\.log\(.+\)\n/gm, '').replace(/  function open\(\) \{[\s\S]+?\n  \}\n/, '').replace(/  ui\.on\('error'[\s\S]+?\n  \}\)\n/, '')
assert(!start.includes('open('), '启动入口变了，请核对')

const commit = execFileSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
writeFileSync(out, [
  chat[0],
  product,
  `// Mac 局域网管理后台，由 scripts/build-admin.mjs 从 ${commit} 生成，不要直接改这个文件。`,
  "import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'",
  "import { isIPv4 } from 'node:net'",
  "import { createServer } from 'node:http'",
  "import { constants, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, watch, writeFileSync } from 'node:fs'",
  "import { lstat, mkdir, open, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises'",
  "import { homedir, networkInterfaces } from 'node:os'",
  "import { extname, isAbsolute, join, resolve, sep } from 'node:path'",
  "import { execFile } from 'node:child_process'",
  '',
  'const assets = ' + JSON.stringify(assets),
  ...['src/shared/productCatalog.ts', 'src/shared/replyBook.ts', 'src/shared/mediaLibrary.ts', 'src/main/admin/wire.ts',
    'admin/feedback.mjs', 'admin/acceptance.mjs', 'admin/products.mjs', 'admin/replyBook.mjs', 'admin/mediaLibrary.mjs'].map(part),
  server,
  'if (!process.env.WZK_ADMIN_IMPORT_ONLY)' + start
].join('\n'), { mode: 0o600 })
execFileSync(process.execPath, ['--check', out], { stdio: 'inherit' })
console.log('已生成', out)
