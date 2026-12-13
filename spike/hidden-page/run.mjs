#!/usr/bin/env node
/**
 * “后台操作页”验证的启动器：构建 → 建临时用户数据目录 → 启动 Electron 跑实验 → 打印数字表。
 *
 *   node spike/hidden-page/run.mjs                         全部实验（Mac 上约 15 分钟）
 *   node spike/hidden-page/run.mjs --suites clicks,viewport 只跑其中几组
 *   node spike/hidden-page/run.mjs --start-hidden           主窗口从头到尾不显示（WZK_WINDOW=hidden 那种）
 *   node spike/hidden-page/run.mjs --scale 1.25             强制显示缩放（Windows 上有效，macOS 忽略）
 *   node spike/hidden-page/run.mjs --save mac-全部           结果另存到 spike/hidden-page/results/mac-全部.json
 *   node spike/hidden-page/run.mjs --summarize <json>       只把已有结果打印成表
 *   其他：--clicks 200  --modes B-hiddenWindow,D-hiddenBaseWindow  --states fg,minimized  --skip-build
 *
 * 安全：只打开仓库里的假页面，所有网络请求都拦掉；用 wzk-spike-* 临时目录当用户数据目录，跑完删掉；
 * 不碰用户正在用的软件和登录状态。构建产物在 out/spike-hidden/（不进仓库）。
 * 跑的时候屏幕右下角会闪出一个小窗口（测“主窗口在前台 / 被挡住 / 最小化”要用到），不会抢键盘焦点。
 */
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const args = process.argv.slice(2)
const opt = (name) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : '1') : undefined
}

const fmt = (v) => (v === undefined || v === null || Number.isNaN(v) ? '—' : typeof v === 'boolean' ? (v ? '是' : '否') : String(v))

export function summarize(data) {
  const lines = []
  const m = data.meta ?? {}
  lines.push(`### 环境：${m.platform} ${m.arch} ${m.osRelease ?? ''}，Electron ${m.electron}（Chromium ${m.chrome}），屏幕缩放 ${m.display?.scaleFactor}${m.forcedScale ? `（强制 ${m.forcedScale}）` : ''}${m.startHidden ? '，主窗口从头到尾不显示' : ''}`)
  lines.push('')
  const s = data.suites ?? {}
  if (s.clicks?.results) {
    lines.push(`#### 问题 1：看不见的页面（${s.clicks.tallViewport?.width}×${s.clicks.tallViewport?.height}）× 主窗口状态，每格连点 ${s.clicks.clicksPerRun} 次`)
    lines.push('')
    lines.push('| 主窗口 | 做法 | 点击成功 | 耗时 p50/p95 ms | isTrusted 全真 | 定时器 次/秒 | rAF 次/秒 | IO 次/秒 | visibility | hasFocus | 视口高 | 滚轮 | 页面自己改 scrollTop 有 scroll 事件 | 键盘输入+回车 | 自己滚动找第 150 行 |')
    lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
    for (const r of s.clicks.results) {
      if (r.user) {
        lines.push(`| ${r.state} | （用户看的页面） | | | | ${fmt(r.health?.intervalPerSec)} | ${fmt(r.health?.rafPerSec)} | ${fmt(r.health?.ioPerSec)} | ${fmt(r.health?.env?.visibilityState)} | ${fmt(r.health?.env?.hasFocus)} | ${fmt(r.health?.env?.innerHeight)} | | | | |`)
        continue
      }
      const c = r.clicks ?? {}
      const h = r.health ?? {}
      const w = r.wheel ?? {}
      const k = r.keyboard ?? {}
      const sk = r.seek ?? {}
      lines.push(
        `| ${r.state} | ${r.mode} | ${c.ok}/${c.attempts}${c.firstError ? `（${c.firstError.slice(0, 30)}）` : ''} | ${fmt(c.latencyMs?.p50)}/${fmt(c.latencyMs?.p95)} | ${fmt(c.attempts > 0 && c.notTrusted === 0 && c.ok > 0)} | ${fmt(h.intervalPerSec)} | ${fmt(h.rafPerSec)} | ${fmt(h.ioPerSec)} | ${fmt(h.env?.visibilityState)} | ${fmt(h.env?.hasFocus)} | ${fmt(h.env?.innerHeight)} | ${w.error ? '出错' : w.wheelScrolledPx > 0 ? `滚了 ${w.wheelScrolledPx}` : '没滚'} | ${fmt(w.scriptScrollEvents > 0)} | ${k.error ? '出错' : fmt(k.typedOk && k.enterSent && k.enterTrusted)} | ${sk.ok ? `成功 ${sk.steps} 步 ${sk.ms}ms` : `失败：${String(sk.why ?? '').slice(0, 40)}`} |`
      )
    }
    lines.push('')
  }
  if (s.viewport?.results) {
    lines.push('#### 问题 2：视口能开多高（200 个商品，每行 208，列表区域高 = 视口高 − 140）')
    lines.push('')
    lines.push('| 做法 | 要的高度 | 实际视口高 | 画出的行 | 能点到的行 | 最远能点到 | 点 1/50/100/150/200 号 | 渲染进程 MB | GPU 进程 MB | 出错 |')
    lines.push('|---|---|---|---|---|---|---|---|---|---|')
    for (const r of s.viewport.results) {
      lines.push(`| ${r.mode} | ${r.requested?.height} | ${fmt(r.env?.innerHeight)} | ${fmt(r.env?.rendered)} | ${fmt(r.env?.clickable)} | ${fmt(r.farthestClickable)} | ${r.clicks ? `${r.clicks.ok}/${r.clicks.attempts}` : '—'} | ${fmt(r.memMB?.renderer)} | ${fmt(r.memMB?.gpu)} | ${r.error ?? r.clicks?.firstError ?? ''} |`)
    }
    lines.push('')
    lines.push('| 做法 | 视口高 | 列表写法 | 商品数×行高 | 画出 | 能点到 | 全部能点到 |')
    lines.push('|---|---|---|---|---|---|---|')
    for (const r of s.viewport.styles ?? []) lines.push(`| ${r.mode} | ${r.height} | ${r.vl} | ${r.n}×${r.rowH} | ${fmt(r.rendered)} | ${fmt(r.clickable)} | ${fmt(r.allClickable)}${r.error ? ` ${r.error}` : ''} |`)
    lines.push('')
    lines.push('| 做法 | 页面缩放 | devicePixelRatio | 视口高 | 点击成功 | 最大坐标误差 px |')
    lines.push('|---|---|---|---|---|---|')
    for (const r of s.viewport.zoom ?? []) lines.push(`| ${r.mode} | ${r.zoom} | ${fmt(r.dpr)} | ${fmt(r.innerHeight)} | ${r.clicks ? `${r.clicks.ok}/${r.clicks.attempts}` : r.error} | ${fmt(r.clicks?.maxCoordErrPx)} |`)
    lines.push('')
  }
  if (s.cost?.results) {
    lines.push('#### 问题 3：两份页面并存的代价（假中控台“开播中”50 个商品；CPU 是全部进程加起来，100% = 一个核）')
    lines.push('')
    lines.push('| 情况 | CPU % | 内存 MB（全部进程） | 后台页渲染进程 MB | 用户页面帧间隔 p50/p95/max ms | 后台页读一次 p50/max ms |')
    lines.push('|---|---|---|---|---|---|')
    for (const r of s.cost.results) {
      if (r.label) {
        lines.push(`| ${r.label} | ${r.totalCpuPct} | ${r.totalMemMB} | | ${r.userFrameGapMs.p50}/${r.userFrameGapMs.p95}/${r.userFrameGapMs.max} | |`)
        continue
      }
      if (r.error) {
        lines.push(`| ${r.mode} ${r.height} | 出错：${r.error} | | | | |`)
        continue
      }
      for (const x of [r.idle, r.busy]) lines.push(`| ${x.label} | ${x.totalCpuPct} | ${x.totalMemMB} | ${r.targetRendererMB} | ${x.userFrameGapMs.p50}/${x.userFrameGapMs.p95}/${x.userFrameGapMs.max} | ${x === r.busy ? `${r.readMs.p50}/${r.readMs.max}` : ''} |`)
    }
    lines.push('')
  }
  if (s.faults?.results) {
    lines.push('#### 问题 4：后台页出状况')
    lines.push('')
    for (const r of s.faults.results) {
      lines.push(`- **${r.mode}**${r.error ? `（出错：${r.error}）` : ''}`)
      for (const k of ['normal', 'crash', 'hang', 'loadFail', 'redirect', 'blank', 'login', 'overlay']) if (r[k]) lines.push(`  - ${k}：\`${JSON.stringify(r[k])}\``)
      lines.push(`  - 事件：\`${JSON.stringify(r.events)}\``)
    }
    lines.push('')
  }
  if (s.executor?.results) {
    lines.push(`#### 问题 5：现有页面桥 + 执行器原样接到后台页（视口 ${s.executor.viewport?.width}×${s.executor.viewport?.height}，假中控台贴近真实结构，50 个商品×208）`)
    lines.push('')
    lines.push('| 主窗口 | 做法 | 讲解（列表全排出来）| 讲解（列表固定 856 高，要滚动找） | 滚动找行耗时 ms | 回复评论 | 出错 |')
    lines.push('|---|---|---|---|---|---|---|')
    for (const r of s.executor.results) {
      const seekMs = (r.fixed?.seeks ?? []).map((x) => x.ms).join(' / ')
      const fixedFail = (r.fixed?.seeks ?? []).find((x) => !x.ok)
      lines.push(`| ${r.state} | ${r.mode} | ${r.tall ? `${r.tall.ok}/${r.tall.of}` : '—'} | ${r.fixed ? `${r.fixed.ok}/${r.fixed.of}` : '—'}${fixedFail ? `（${String(fixedFail.detail ?? '').slice(0, 50)}）` : ''} | ${seekMs} | ${r.reply ? fmt(r.reply.ok) : '—'} | ${r.error ?? ''} |`)
    }
    lines.push('')
  }
  if (s.toggle?.results) {
    lines.push(`#### 单页方案：同一个页面在“后台 ${s.toggle.tall?.width}×${s.toggle.tall?.height} / 调出给运营看 / 再收回”之间切换，每格 ${s.toggle.cycles} 次`)
    lines.push('')
    lines.push('单数次（第 2、4、6、8 次）收回后页面重新加载一次（主窗口最小化那一格是最小化之后才重新加载）。')
    lines.push('')
    lines.push('| 做法 | 收回后主窗口 | 调出后视口高 | 调出时点击 | 收回瞬间就点 45 号 | 收回到能点 ms（每次） | 收回后 rAF（每次） | 收回后连点 20 次 | 自己滚动找第 120 行：没重新加载 / 重新加载后 | 出错 |')
    lines.push('|---|---|---|---|---|---|---|---|---|---|')
    for (const r of s.toggle.results) {
      const c = r.cycles ?? []
      const sum = (f) => c.map(f).join(' ')
      lines.push(`| ${r.mode} | ${r.state === 'minimized' ? '最小化' : r.state === 'fg' ? '在前台' : r.state} | ${fmt(c[0]?.shownInnerHeight)} | ${sum((x) => x.shownClicks)} | ${c.filter((x) => x.immediate?.ok).length}/${c.length} | ${sum((x) => x.hideLayoutMs)} | ${sum((x) => x.raf)} | ${c.reduce((a, x) => a + (x.clicksOk ?? 0), 0)}/${c.reduce((a, x) => a + (x.clicksOf ?? 0), 0)} | ${c.filter((x) => x.seek && !x.reloaded && x.seek.ok).length}/${c.filter((x) => x.seek && !x.reloaded).length} / ${c.filter((x) => x.seek && x.reloaded && x.seek.ok).length}/${c.filter((x) => x.seek && x.reloaded).length} | ${r.error ?? ''} |`)
    }
    lines.push('')
  }
  if (s.watch?.samples) {
    lines.push(`#### 锁屏 / 显示器休眠：持续观察 ${s.watch.minutes} 分钟`)
    lines.push('')
    lines.push(`系统事件：${(s.watch.events ?? []).map((e) => `${e.at.slice(11, 19)} ${e.what}`).join('，') || '没有'}`)
    lines.push('')
    lines.push('| 时间 | 做法 | 锁屏中 | 系统空闲秒 | rAF 次/秒 | 定时器 次/秒 | visibility | 点击 | 自己滚动找行 |')
    lines.push('|---|---|---|---|---|---|---|---|---|')
    for (const r of s.watch.samples) lines.push(`| ${r.at.slice(11, 19)} | ${r.mode} | ${fmt(r.locked)} | ${r.idleSec} | ${fmt(r.raf)} | ${fmt(r.interval)} | ${fmt(r.vis)} | ${r.clicksOk}/${r.clicksOf} | ${r.seekOk ? '成功' : `失败 ${String(r.seekWhy ?? '').slice(0, 30)}`} |`)
    lines.push('')
  }
  if (data.blocked?.length) lines.push(`被拦下的网络请求：${data.blocked.length} 个（${data.blocked.slice(0, 3).join(', ')}）`)
  else lines.push('被拦下的网络请求：0 个（没有往外发任何请求）')
  return lines.join('\n')
}

async function main() {
  const summarizeFile = opt('summarize')
  if (summarizeFile) {
    console.log(summarize(JSON.parse(readFileSync(summarizeFile, 'utf8'))))
    return
  }
  if (!opt('skip-build')) {
    const cli = join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
    execFileSync(process.execPath, [cli, 'build', '--config', join(here, 'electron.vite.config.ts')], { cwd: root, stdio: 'inherit' })
  }
  const dir = mkdtempSync(join(tmpdir(), 'wzk-spike-'))
  const out = join(dir, 'result.json')
  const env = { ...process.env, WZK_SPIKE_ROOT: root, WZK_SPIKE_OUT: out, WZK_SPIKE_USERDATA: join(dir, 'user-data') }
  // 不带进任何会连外网的东西
  for (const k of ['DASHSCOPE_API_KEY', 'WZK_PAGE_URL', 'WZK_ALLOW_REAL_CLICKS', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELECTRON_RENDERER_URL']) delete env[k]
  const map = { suites: 'WZK_SPIKE_SUITES', clicks: 'WZK_SPIKE_CLICKS', modes: 'WZK_SPIKE_MODES', states: 'WZK_SPIKE_STATES', scale: 'WZK_SPIKE_SCALE', tall: 'WZK_SPIKE_TALL', heights: 'WZK_SPIKE_HEIGHTS', minutes: 'WZK_SPIKE_MINUTES' }
  for (const [k, e] of Object.entries(map)) if (opt(k)) env[e] = opt(k)
  if (opt('start-hidden')) env['WZK_SPIKE_START_HIDDEN'] = '1'
  const electron = createRequire(import.meta.url)('electron')
  const started = Date.now()
  const code = await new Promise((resolveExit) => {
    const child = spawn(electron, [join(root, 'out', 'spike-hidden', 'main', 'index.js')], { cwd: root, env, stdio: ['ignore', 'inherit', 'inherit'] })
    const killer = setTimeout(() => child.kill('SIGKILL'), 60 * 60 * 1000)
    child.on('exit', (c) => {
      clearTimeout(killer)
      resolveExit(c)
    })
  })
  console.log(`[spike] Electron 退出，代码 ${code}，用时 ${Math.round((Date.now() - started) / 1000)} 秒`)
  if (!existsSync(out)) {
    rmSync(dir, { recursive: true, force: true })
    throw new Error('没有结果文件')
  }
  const data = JSON.parse(readFileSync(out, 'utf8'))
  const label = opt('save')
  if (label) {
    mkdirSync(join(here, 'results'), { recursive: true })
    writeFileSync(join(here, 'results', `${label}.json`), JSON.stringify(data, null, 1), 'utf8')
  }
  const text = summarize(data)
  console.log('\n' + text)
  if (process.env['GITHUB_STEP_SUMMARY']) appendFileSync(process.env['GITHUB_STEP_SUMMARY'], `\n## ${label ?? '后台操作页验证'}\n\n${text}\n`)
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
