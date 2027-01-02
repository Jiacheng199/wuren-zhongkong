/**
 * 联调测试的“遥控器”：用 electron 的 -r 参数在主程序之前加载，主程序本身一行不改、照常启动。
 *
 *   electron -r tests/e2e/harness.cjs <构建产物>/main/index.js
 *
 * 它做三件事：
 * 1. 安全检查：必须是假页面模式（WZK_MOCK=1）、临时用户数据目录（WZK_USER_DATA）、窗口不抢前台（WZK_WINDOW），
 *    缺一项就拒绝启动。这样测试不可能碰到真实的百应页面和用户的登录状态。
 * 2. 拦掉所有外部网络请求：只放行本地文件（file:）、开发者工具，以及（只在开发服务器模式下）本机的界面开发服务器。
 *    被拦下的网址都记下来，测试里检查“软件在假页面模式下没有往外发任何请求”。
 * 3. 开一个本地管道（WZK_E2E_PIPE：Unix 套接字 / Windows 命名管道，不走网络），测试进程通过它
 *    在主进程里执行一小段代码（读界面、在假页面上发鼠标点击、读内存占用……）。
 *
 * 不设 WZK_E2E_PIPE 时这个文件什么都不做。
 */
const pipePath = process.env['WZK_E2E_PIPE']
if (pipePath) {
  const { app, webContents, BaseWindow, BrowserWindow } = require('electron')
  const electron = require('electron')
  const net = require('node:net')

  const userData = process.env['WZK_USER_DATA']
  const windowMode = process.env['WZK_WINDOW']
  if (process.env['WZK_MOCK'] !== '1' || !userData || (windowMode !== 'hidden' && windowMode !== 'inactive') || app.isPackaged) {
    console.error('[e2e] 拒绝启动：联调测试必须同时设 WZK_MOCK=1、WZK_USER_DATA=<临时目录>、WZK_WINDOW=hidden 或 inactive，并且不能是安装版')
    app.exit(3)
  } else {
    const devServer = process.env['ELECTRON_RENDERER_URL'] || ''
    const devOrigin = /^http:\/\/(localhost|127\.0\.0\.1):\d+/.exec(devServer)?.[0]
    const devWs = devOrigin ? devOrigin.replace(/^http/, 'ws') : undefined
    /** 被拦下的外部请求 */
    const blocked = []
    const headerListeners = new WeakMap()
    if (process.env.WZK_E2E_ROOM === '1') app.on('session-created', (ses) => {
      const request = ses.webRequest
      const observe = request.onSendHeaders.bind(request)
      request.onSendHeaders = (filter, listener) => {
        headerListeners.set(ses, listener)
        return observe(filter, listener)
      }
    })
    const allowed = (url) =>
      url.startsWith('file:') || url.startsWith('devtools:') || url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('chrome-extension:') || (devOrigin !== undefined && (url.startsWith(devOrigin) || url.startsWith(devWs)))
    // 仅货号联调在播放窗口里取静音 WAV，限定本机随机端口、服务口令和扫描令牌。
    const localFixture = (details) =>
      process.env['WZK_E2E_MEDIA'] === '1' && details.resourceType === 'media' &&
      /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{32}\/pm-[a-f0-9]{24}\.wav$/.test(details.url) &&
      /\/player\/index\.html(?:\?|$)/.test(details.webContents?.getURL() ?? '')
    const guard = (ses) => {
      ses.webRequest.onBeforeRequest((details, callback) => {
        const ok = allowed(details.url) || localFixture(details)
        if (!ok) blocked.push(details.url)
        callback({ cancel: !ok })
      })
    }
    // 所有会话（默认会话、店铺会话 persist:shop-*）一建出来就装上拦截
    app.on('session-created', guard)
    void app.whenReady().then(() => guard(electron.session.defaultSession))

    /** 主进程里打印的错误、没人接的异常，测试里检查应该是空的 */
    const mainErrors = []
    process.on('uncaughtExceptionMonitor', (error) => mainErrors.push(`uncaught: ${error && error.stack ? error.stack : String(error)}`))
    process.on('unhandledRejection', (reason) => mainErrors.push(`unhandledRejection: ${reason && reason.stack ? reason.stack : String(reason)}`))

    /** 各个界面里的报错（console.error、页面脚本异常、加载失败） */
    const uiErrors = []
    app.on('web-contents-created', (_e, wc) => {
      wc.on('console-message', (event) => {
        if (event.level === 'error') uiErrors.push(`${wc.getURL()} | ${event.message}`)
      })
      wc.on('did-fail-load', (_ev, code, desc, url, isMainFrame) => {
        if (isMainFrame && code !== -3) uiErrors.push(`加载失败 ${code} ${desc} ${url}`)
      })
      wc.on('preload-error', (_ev, path, error) => uiErrors.push(`预加载脚本出错 ${path}: ${error}`))
    })

    const kinds = { navigation: /\/navigation\/index\.html/, page: /mock\/zhongkong\/index\.html/, console: /\/console\/index\.html/, prompter: /\/prompter\/index\.html/, config: /\/config\/index\.html/, recap: /\/recap\/index\.html/, feedback: /\/feedback\/index\.html/, voice: /\/voice\/index\.html/ }
    /** 按名字找界面：page（假中控台）、console、prompter、config */
    const find = (name) => webContents.getAllWebContents().find((wc) => {
      if (wc.isDestroyed()) return false
      if (name === 'background') return wc.isOffscreen() && kinds.page.test(wc.getURL())
      return (name !== 'page' || !wc.isOffscreen()) && kinds[name].test(decodeURI(wc.getURL()).replace(/\\/g, '/'))
    })
    const need = (name) => {
      const wc = find(name)
      if (!wc) throw new Error(`没有找到界面：${name}`)
      return wc
    }
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const helpers = {
      electron,
      reportRoom(id) {
        const page = need('page')
        headerListeners.get(page.session)({
          webContentsId: page.id,
          url: 'https://buyin.jinritemai.com/api/anchor/livepc/promotions_v2?room_id=' + id
        })
      },
      find,
      need,
      wait,
      blocked,
      mainErrors,
      uiErrors,
      /** 在某个界面里执行一段脚本，返回结果 */
      js: (name, code) => need(name).executeJavaScript(code, true),
      /** 模拟运营用鼠标在某个界面上点一下（不经过软件自己的点击通道） */
      async mouseClick(name, x, y) {
        const wc = need(name)
        wc.sendInputEvent({ type: 'mouseMove', x, y })
        wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
        wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
      },
      windows: () => [...new Set([...BaseWindow.getAllWindows(), ...BrowserWindow.getAllWindows()])].map((w) => ({ title: w.getTitle(), visible: w.isVisible(), focused: w.isFocused() }))
    }

    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
    const server = net.createServer((socket) => {
      let buffer = ''
      socket.setEncoding('utf8')
      socket.on('error', () => undefined)
      socket.on('data', (chunk) => {
        buffer += chunk
        let at
        while ((at = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, at)
          buffer = buffer.slice(at + 1)
          if (!line.trim()) continue
          let message
          try {
            message = JSON.parse(line)
          } catch {
            continue
          }
          const reply = (body) => {
            if (!socket.destroyed) socket.write(JSON.stringify({ id: message.id, ...body }) + '\n')
          }
          Promise.resolve()
            .then(() => new AsyncFunction('h', 'arg', message.code)(helpers, message.arg))
            .then(
              (result) => reply({ ok: true, result: result === undefined ? null : result }),
              (error) => reply({ ok: false, error: error && error.stack ? error.stack : String(error) })
            )
        }
      })
    })
    server.on('error', (error) => {
      console.error('[e2e] 管道开不了：', error)
      app.exit(4)
    })
    server.listen(pipePath)
    app.on('will-quit', () => server.close())
  }
}
