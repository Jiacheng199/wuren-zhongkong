// 检查打出来的 Windows 包：该有的文件都在、不该有的（mock/、源码）没进去、安装包和升级信息都生成了。
// 先 npm run pack:win（或 electron-builder --win --dir），再运行：node build/check-package.mjs
import { existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, posix } from 'node:path'

const require = createRequire(import.meta.url)
const asar = require('@electron/asar')

const dist = join(process.cwd(), 'dist')
const asarPath = join(dist, 'win-unpacked', 'resources', 'app.asar')
const problems = []

if (!existsSync(asarPath)) {
  console.error(`找不到 ${asarPath}，先打包`)
  process.exit(1)
}
// asar 里的路径在 Windows 上是反斜杠，统一成正斜杠、去掉开头的斜杠
const files = new Set(asar.listPackage(asarPath, {}).map((f) => f.replace(/\\/g, '/').replace(/^\//, '')))

const required = [
  'package.json',
  'out/main/index.js',
  'out/preload/console.js',
  'out/preload/page.js',
  'out/renderer/console/index.html',
  'out/renderer/config/index.html',
  'out/renderer/prompter/index.html',
  'node_modules/electron-updater/package.json'
]
for (const f of required) if (!files.has(f)) problems.push(`缺少 ${f}`)

// windows.ts 里按 __dirname（= out/main）拼的相对路径，在包里要能找到
const mainDir = 'out/main'
for (const rel of ['../preload/console.js', '../preload/page.js', '../renderer/console/index.html', '../renderer/config/index.html', '../renderer/prompter/index.html']) {
  const target = posix.normalize(posix.join(mainDir, rel))
  if (!files.has(target)) problems.push(`主进程按 ${rel} 找不到 ${target}`)
}

// 界面用 loadFile 打开（file://），HTML 里引用资源必须是相对路径，不能以 / 开头
for (const name of ['console', 'config', 'prompter']) {
  const html = asar.extractFile(asarPath, join('out', 'renderer', name, 'index.html')).toString('utf8')
  if (/(src|href)="\/(?!\/)/.test(html)) problems.push(`out/renderer/${name}/index.html 里有以 / 开头的资源路径，打包后加载不到`)
}

const forbidden = [/^mock\//, /^src\//, /^docs\//, /^\.github\//, /\.test\.(js|ts)$/, /\.map$/, /^\.env/]
for (const f of files) for (const re of forbidden) if (re.test(f)) problems.push(`不该进包：${f}`)

const exes = readdirSync(dist).filter((f) => /Setup.*\.exe$/.test(f))
if (exes.length === 0) console.warn('提示：dist 里没有安装包（如果是 --dir 打的就正常）')
else {
  console.log('安装包：', exes.join(', '))
  if (!existsSync(join(dist, 'latest.yml'))) problems.push('缺少 latest.yml（在线升级要用）')
}

console.log(`app.asar 里共 ${files.size} 个文件；out/ 下：`)
for (const f of [...files].filter((f) => f.startsWith('out/')).sort()) console.log('  ' + f)

if (problems.length) {
  console.error('\n检查没通过：\n' + problems.map((p) => '  - ' + p).join('\n'))
  process.exit(1)
}
console.log('\n检查通过')
