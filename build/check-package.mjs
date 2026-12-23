// 检查打出来的 Windows 包：该有的文件都在、不该有的（mock/、源码）没进去、安装包和升级信息都生成了。
// 先 npm run pack:win（或 electron-builder --win --dir），再运行：node build/check-package.mjs
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { builtinModules, createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'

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
  'out/preload/screen.js',
  // 语音：隐藏的麦克风采集窗口（src/main/voice/electronMic.ts 按 ../preload/voice.js、../renderer/voice/index.html 找）
  'out/preload/voice.js',
  'out/renderer/voice/index.html',
  'out/preload/player.js',
  'out/renderer/player/index.html',
  'out/renderer/media-config/index.html',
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

// 预加载脚本跑在沙箱里，只能 require('electron')；引用了别的文件（比如被拆出去的 chunks/）窗口会起不来
for (const name of ['console', 'page', 'screen', 'voice', 'player']) {
  const rel = `out/preload/${name}.js`
  if (!files.has(rel)) continue
  const code = asar.extractFile(asarPath, join('out', 'preload', `${name}.js`)).toString('utf8')
  const bad = [...code.matchAll(/require\(["']([^"']+)["']\)/g)].map((m) => m[1]).filter((id) => id !== 'electron')
  if (bad.length > 0) problems.push(`${rel} 引用了沙箱里加载不到的模块：${[...new Set(bad)].join('、')}`)
}

// 界面用 loadFile 打开（file://），HTML 里引用资源必须是相对路径，不能以 / 开头
for (const name of ['console', 'config', 'prompter']) {
  const html = asar.extractFile(asarPath, join('out', 'renderer', name, 'index.html')).toString('utf8')
  if (/(src|href)="\/(?!\/)/.test(html)) problems.push(`out/renderer/${name}/index.html 里有以 / 开头的资源路径，打包后加载不到`)
}

// —— 运行时依赖：主进程产物里 require / import 的第三方模块，在安装版里必须加载得到 ——
// 做法：把 app.asar 解到临时目录，用 Node 自己的查找规则，从 out/main/index.js 的位置去找每一个模块；
// 再把每个运行时依赖自己的依赖（一层层往下）也找一遍；不依赖 electron 的模块还真的加载一次。
{
  const dir = mkdtempSync(join(tmpdir(), 'wzk-pack-check-'))
  try {
    asar.extractAll(asarPath, dir)
    const mainFile = join(dir, 'out', 'main', 'index.js')
    const mainCode = readFileSync(mainFile, 'utf8')
    const builtin = new Set(builtinModules)
    const isThirdParty = (name) => !name.startsWith('node:') && !name.startsWith('.') && name !== 'electron' && !builtin.has(name)
    const wanted = new Map()
    for (const m of mainCode.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) if (isThirdParty(m[1])) wanted.set(m[1], 'require')
    for (const m of mainCode.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) if (isThirdParty(m[1]) && !wanted.has(m[1])) wanted.set(m[1], 'import')
    // package.json 里写的运行时依赖，就算主进程产物里没搜到（比如拼出来的模块名），也要在包里
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    for (const name of Object.keys(pkg.dependencies ?? {})) if (!wanted.has(name)) wanted.set(name, 'package.json')

    const fromMain = createRequire(mainFile)
    const packageName = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0])
    /** 从 fromFile 的位置往上找 node_modules/<name>/package.json（和 Node 找包的顺序一样） */
    const findPackageJson = (name, fromFile) => {
      for (let at = dirname(fromFile); ; at = dirname(at)) {
        const candidate = join(at, 'node_modules', name, 'package.json')
        if (existsSync(candidate)) return candidate
        if (at === dirname(at) || at === dir) return undefined
      }
    }
    // 1. 主进程直接用到的模块：找得到入口文件
    for (const [spec, how] of wanted) {
      if (how === 'package.json') {
        if (!findPackageJson(spec, mainFile)) problems.push(`运行时依赖 ${spec}（package.json 的 dependencies）不在包里`)
        continue
      }
      try {
        fromMain.resolve(spec)
      } catch (error) {
        problems.push(`主进程 ${how}("${spec}")，但安装包里加载不到：${error.code ?? error.message}`)
      }
    }
    // 2. 这些模块自己的依赖，一层层都要在包里
    const seen = new Set()
    const walk = (name, fromFile, chain) => {
      const file = findPackageJson(name, fromFile)
      if (!file) {
        problems.push(`依赖 ${[...chain, name].join(' → ')} 不在包里`)
        return
      }
      if (seen.has(file)) return
      seen.add(file)
      const meta = JSON.parse(readFileSync(file, 'utf8'))
      for (const dep of Object.keys(meta.dependencies ?? {})) walk(dep, file, [...chain, name])
    }
    for (const spec of wanted.keys()) walk(packageName(spec), mainFile, [])
    // 3. 真的加载一次（electron-updater 一加载就要 electron，普通 Node 里加载不了，只做上面两项）
    const loadable = [...wanted].filter(([spec, how]) => how !== 'package.json' && !/^electron(-|$)/.test(spec))
    if (loadable.length) {
      // 探针文件放在 out/main/ 旁边：它 require / import 时的查找起点和主进程产物一样
      const lines = loadable.map(([spec, how]) => (how === 'import' ? `await import(${JSON.stringify(spec)})` : `require(${JSON.stringify(spec)})`))
      const probe = join(dir, 'out', 'main', '__load-check.cjs')
      writeFileSync(probe, `(async () => {\n${lines.join('\n')}\n})().catch((e) => { console.error(e); process.exit(1) })\n`)
      const run = spawnSync(process.execPath, [probe], { encoding: 'utf8' })
      if (run.status !== 0) problems.push(`运行时依赖在包里加载时出错：${(run.stderr || run.stdout).trim().split('\n').slice(0, 6).join(' | ')}`)
    }
    console.log(`运行时依赖：${[...wanted].map(([spec, how]) => `${spec}（${how}）`).join('、')}；连同它们的依赖共 ${seen.size} 个包，都在 app.asar 里`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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
