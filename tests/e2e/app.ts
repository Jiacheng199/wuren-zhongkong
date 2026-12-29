/**
 * 联调测试用：启动一份真的软件（Electron + 假中控台页面），并通过本地管道遥控它。
 *
 * 安全（见 CLAUDE.md“绝不拿正在直播的直播间做测试”）：
 * - 只用假页面（WZK_MOCK=1）；每次启动一个全新的临时用户数据目录（WZK_USER_DATA），不碰用户的登录状态；
 * - 窗口不显示（WZK_WINDOW=hidden），不注册 F12 全局快捷键，不会抢走用户正在直播的那个窗口的前台和快捷键；
 * - 外部网络请求全部拦掉（harness.cjs）；
 * - 跑的是单独构建到 out-e2e/ 的产物，不改写 out/（用户的开发版可能正开着）。
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const root = resolve(here, '../..')
/** 单独的构建目录。必须在仓库根目录下一层：主进程按 ../../mock/zhongkong 找假页面 */
export const outDir = join(root, 'out-e2e')

/** 构建一次（约 1 秒）。WZK_E2E_SKIP_BUILD=1 时直接用已有的 out-e2e/ */
export function buildApp(): void {
  if (process.env['WZK_E2E_SKIP_BUILD'] === '1' && existsSync(join(outDir, 'main', 'index.js'))) return
  const cli = join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')
  execFileSync(process.execPath, [cli, 'build', '--outDir', outDir], { cwd: root, stdio: 'pipe' })
  // 构建产物不进仓库（不用改 .gitignore）
  writeFileSync(join(outDir, '.gitignore'), '*\n')
}

export interface LaunchOptions {
  /** 写进临时用户数据目录的本场配置（session-config.json） */
  config?: unknown
  /** 语音回放脚本的内容（WZK_VOICE_REPLAY）；时间从软件启动算起 */
  replay?: string
  /** 额外的环境变量 */
  env?: Record<string, string>
  /** 接着用上一次的临时用户数据目录（测“重启以后”）：传上一个 App 的 dataRoot */
  dataRoot?: string
}

export interface App {
  userData: string
  /** 这次启动用的临时目录（用户数据目录在它下面）；close / kill 时传 keepData 才会留着 */
  dataRoot: string
  /** 在主进程里执行一段代码。代码里可以用 h（见 harness.cjs 的 helpers）和 arg */
  run<T = unknown>(code: string, arg?: unknown): Promise<T>
  /** 在某个界面里执行脚本：page（假中控台）、console、prompter、config */
  js<T = unknown>(target: 'navigation' | 'page' | 'console' | 'prompter' | 'config' | 'recap' | 'feedback', code: string): Promise<T>
  /** 主进程打印出来的全部内容 */
  output(): string
  /** 读操作日志文件（当天的），每行一条 */
  logs(): Array<Record<string, unknown>>
  close(options?: { keepData?: boolean }): Promise<void>
  /** 直接杀掉进程（模拟崩溃、断电），不给软件任何收尾的机会 */
  kill(options?: { keepData?: boolean }): Promise<void>
}

/**
 * GitHub 的机器时快时慢（2026-12-18 有一台冷启动超过 20 秒，3 个文件一起没过）：在那上面“等到出现为止”的时间放宽到 3 倍。
 * 只影响最多等多久，一出现就往下走；测试里对快慢的要求（比如 1 秒内停下）另外量，不受影响。
 */
export const PATIENCE = process.env['CI'] ? 3 : 1
const START_MS = 20_000 * PATIENCE

let seq = 0

export async function launchApp(options: LaunchOptions = {}): Promise<App> {
  const launchNo = seq++
  const dir = options.dataRoot ?? mkdtempSync(join(tmpdir(), 'wzk-e2e-'))
  // 安全：只认我们自己建的临时目录
  if (!/wzk-e2e-/.test(dir)) throw new Error(`dataRoot 必须是联调测试自己建的临时目录：${dir}`)
  const userData = join(dir, 'user-data')
  mkdirSync(userData, { recursive: true })
  if (options.config !== undefined) writeFileSync(join(userData, 'session-config.json'), JSON.stringify(options.config, null, 2), 'utf8')
  const env: Record<string, string | undefined> = { ...process.env }
  // 不带进任何会让软件连外网或用真麦克风的东西
  for (const key of ['DASHSCOPE_API_KEY', 'WZK_LLM_URL', 'WZK_LLM_MODEL', 'WZK_LLM_KEY', 'WZK_ASR_URL', 'WZK_ASR_MODEL', 'WZK_PAGE_URL', 'WZK_ALLOW_REAL_CLICKS', 'WZK_PAGE_WINDOW', 'WZK_UPDATE_URL', 'WZK_HOTFIX_URL', 'WZK_HOTFIX_PUBLIC_KEY', 'WZK_HOTFIX_MOCK', 'WZK_HOTFIX_WATCHDOG_MS', 'ELECTRON_RENDERER_URL', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']) delete env[key]
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\wzk-e2e-${process.pid}-${seq++}` : join(dir, `ctl-${seq++}.sock`)
  if (options.replay !== undefined) {
    const replayFile = join(dir, 'replay.txt')
    writeFileSync(replayFile, options.replay, 'utf8')
    env['WZK_VOICE_REPLAY'] = replayFile
  } else delete env['WZK_VOICE_REPLAY']
  Object.assign(env, { WZK_MOCK: '1', WZK_USER_DATA: userData, WZK_WINDOW: 'hidden', WZK_E2E_PIPE: pipe }, options.env)

  const electron = createRequire(import.meta.url)('electron') as unknown as string
  // Mac 锁屏或屏幕睡了以后，系统把显示着的窗口也当成被挡住、一帧都不出，要显示窗口的几条会一直等。Windows 上不加，照实测
  const visible = process.platform === 'darwin' ? ['--disable-backgrounding-occluded-windows'] : []
  const child: ChildProcess = spawn(electron, [...visible, '-r', join(here, 'harness.cjs'), join(outDir, 'main', 'index.js')], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  /** 没起来就收拾干净再报错：不然整套进程和临时目录会一直留着，拖慢后面的测试 */
  const giveUp = (why: string): Error => {
    child.kill('SIGKILL')
    if (!options.dataRoot) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    return new Error(why)
  }
  let out = ''
  child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
  child.stderr?.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
  let exited = false
  child.on('exit', () => (exited = true))

  // 等管道开出来
  const socket = await new Promise<Socket>((resolveSocket, reject) => {
    const deadline = Date.now() + START_MS
    const attempt = (): void => {
      if (exited) return reject(new Error(`软件启动后马上退出了：\n${out}`))
      const s = connect(pipe)
      s.once('connect', () => resolveSocket(s))
      s.once('error', () => {
        s.destroy()
        if (Date.now() > deadline) reject(giveUp(`${START_MS / 1000} 秒没连上软件的测试管道：\n${out}`))
        else setTimeout(attempt, 100)
      })
    }
    attempt()
  })
  socket.setEncoding('utf8')
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  let buffer = ''
  socket.on('data', (chunk: string) => {
    buffer += chunk
    let at: number
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      const message = JSON.parse(line) as { id: number; ok: boolean; result?: unknown; error?: string }
      const w = waiting.get(message.id)
      waiting.delete(message.id)
      if (!w) continue
      if (message.ok) w.resolve(message.result)
      else w.reject(new Error(`主进程里执行出错：${message.error}`))
    }
  })
  const dropAll = (why: string): void => {
    for (const w of waiting.values()) w.reject(new Error(why))
    waiting.clear()
  }
  let pipeClosed = false
  socket.on('close', () => {
    pipeClosed = true
    dropAll(`软件退出了，管道断开：\n${out.slice(-2000)}`)
  })
  socket.on('error', () => undefined)

  let nextId = 1
  const run = <T>(code: string, arg?: unknown): Promise<T> =>
    new Promise<T>((resolveRun, reject) => {
      // 软件已经退出：马上报错。不然这一问永远没人答，测试会一直卡到超时
      if (pipeClosed) return reject(new Error('软件已经退出了，管道断开'))
      const id = nextId++
      waiting.set(id, { resolve: resolveRun as (value: unknown) => void, reject })
      socket.write(JSON.stringify({ id, code, arg }) + '\n')
    })

  // 等左边的假页面和右边的控制台都加载完、控制台已经拿到引擎状态
  const readyDeadline = Date.now() + START_MS
  for (;;) {
    const ready = await run<boolean>(
      `const c = h.find('console'), p = h.find('page')
       if (!c || !p || c.isLoading() || p.isLoading()) return false
       return (await c.executeJavaScript('!!window.wzk && !!document.querySelector(".wzk")', true)) && (await p.executeJavaScript('!!window.__mock', true))`
    ).catch(() => false)
    if (ready) break
    if (exited || Date.now() > readyDeadline) throw giveUp(`软件启动后 ${START_MS / 1000} 秒界面还没准备好：\n${out}`)
    await sleep(100)
  }

  /** CI 上把这次启动的软件输出留下来（WZK_E2E_LOG_DIR），失败时好查 */
  const saveOutput = (): void => {
    const logDir = process.env['WZK_E2E_LOG_DIR']
    if (!logDir) return
    try {
      mkdirSync(logDir, { recursive: true })
      writeFileSync(join(logDir, `app-${process.pid}-${launchNo}.log`), out, 'utf8')
    } catch {
      /* 写不了不影响测试 */
    }
  }

  const app: App = {
    userData,
    dataRoot: dir,
    run,
    js: (target, code) => run('return h.js(arg.target, arg.code)', { target, code }),
    output: () => out,
    logs() {
      const logDir = join(userData, 'logs')
      if (!existsSync(logDir)) return []
      const lines: Array<Record<string, unknown>> = []
      for (const name of readdirSync(logDir).sort()) {
        for (const line of readFileSync(join(logDir, name), 'utf8').split('\n')) {
          if (!line.trim()) continue
          try {
            lines.push(JSON.parse(line) as Record<string, unknown>)
          } catch {
            /* 不是 JSON 的行跳过 */
          }
        }
      }
      return lines
    },
    async close(closeOptions = {}) {
      if (!exited) {
        await Promise.race([run('setTimeout(() => h.electron.app.quit(), 0)').catch(() => undefined), new Promise((r) => setTimeout(r, 2000))])
        await new Promise<void>((resolveExit) => {
          if (exited) return resolveExit()
          const killer = setTimeout(() => child.kill('SIGKILL'), 5000)
          child.once('exit', () => {
            clearTimeout(killer)
            resolveExit()
          })
        })
      }
      socket.destroy()
      saveOutput()
      if (!closeOptions.keepData) cleanUp(dir)
    },
    async kill(killOptions = {}) {
      if (!exited) {
        await new Promise<void>((resolveExit) => {
          child.once('exit', () => resolveExit())
          child.kill('SIGKILL')
        })
      }
      socket.destroy()
      saveOutput()
      if (!killOptions.keepData) cleanUp(dir)
    }
  }
  return app
}

/** 删临时目录。Windows 上软件刚退出时文件可能还被占着：多试几次，还删不掉就留着（不是测试没过） */
function cleanUp(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  } catch (error) {
    console.warn(`临时目录没删掉，不影响结果：${error instanceof Error ? error.message : String(error)}`)
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 每 100 毫秒看一次，直到 check 返回真值；超时就带着最后一次看到的东西报错 */
export async function until<T>(what: string, check: () => Promise<T | undefined | null | false>, limitMs = 10_000): Promise<T> {
  const timeoutMs = limitMs * PATIENCE
  const deadline = Date.now() + timeoutMs
  let last: unknown
  for (;;) {
    try {
      const value = await check()
      if (value) return value
      last = value
    } catch (error) {
      last = error
    }
    if (Date.now() > deadline) throw new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒也没等到：${what}（最后看到：${last instanceof Error ? last.message : JSON.stringify(last)}）`)
    await sleep(100)
  }
}

// 走正式标签入口，把原直播页留作唯一工作页。只打开本地的模拟主播大屏。
export async function launchWithScreen(options: LaunchOptions, narrow = false): Promise<App> {
  const app = await launchApp(options)
  try {
    await app.run(`
      const page = h.need('page')
      const host = h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===page))
      const original = host.contentView.children.find(v=>v.webContents===page)
      host.setOpacity(0)
      host.setIgnoreMouseEvents(true)
      if (arg) host.setContentSize(1024, 720)
      host.showInactive()
      await page.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
      await h.js('page', "(()=>{const a=document.createElement('a');a.href='screen.html';a.target='_blank';document.body.append(a);a.click();a.remove()})()")
      h.originalHidden = () => !original.getVisible() && !page.isFocused() && host.contentView.children.some(v=>v.getVisible() && v.webContents?.getURL().includes('/zhongkong/screen.html'))
    `, narrow)
    await until('大屏已打开，直播工作页隐藏', () => app.run<boolean>('return h.originalHidden()'))
    return app
  } catch (error) {
    await app.close()
    throw error
  }
}
