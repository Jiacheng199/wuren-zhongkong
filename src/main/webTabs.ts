import { WebContentsView, type BaseWindow, type Rectangle } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isLogin, workPageMinimum, type TabState } from '../shared/webTabs'

const mockUrl = (name: string) => pathToFileURL(join(__dirname, '../../mock/zhongkong', name)).href
export const liveUrl = 'https://buyin.jinritemai.com/dashboard/live/control'

export function trustedPage(raw: string, mock = false) {
  try {
    const url = new URL(raw)
    if (url.username || url.password || url.port) return false
    if (mock) {
      url.hash = url.search = ''
      return [mockUrl('index.html'), mockUrl('screen.html')].includes(url.href)
    }
    return url.protocol === 'https:' && ['jinritemai.com', 'douyin.com', 'douyinec.com']
      .some(host => url.hostname === host || url.hostname.endsWith('.' + host))
  } catch { return false }
}

const route = (url: URL) => url.origin + url.pathname.replace(/\/$/, '') +
  (/^#!?\//.test(url.hash) ? url.hash.split('?')[0] : '')

export function installWebTabs(host: BaseWindow, page: WebContentsView, start: string, mock: boolean) {
  const root = host.contentView
  const home = page.webContents
  let restoring: Promise<void> | undefined
  let selection = 0
  const bar = new WebContentsView({ webPreferences: {
    sandbox: true, contextIsolation: true, preload: join(__dirname, '../preload/webTabs.js')
  } })
  root.addChildView(bar)
  bar.setBackgroundColor('#19212b')
  const ui = bar.webContents
  const allowed = (url: string) => trustedPage(url, mock)
  const startRoute = route(new URL(start))
  let homeQuery = new URL(start).search
  const isHome = (url: string) => allowed(url) && route(new URL(url)) === startRoute && new URL(url).search === homeQuery
  home.on('did-navigate', (_, url) => {
    if (allowed(url) && route(new URL(url)) === startRoute) homeQuery = new URL(url).search
  })
  const children = new Map<number, { view: WebContentsView; initial: string }>()
  let active = 0
  let browse = 0
  let prompt = 0
  let pending = false
  let area: Rectangle | undefined
  let available = false
  let status: TabState['status'] = 'checking'
  const canBrowse = () => available && isHome(home.getURL()) && !home.isLoadingMainFrame() &&
    (mock || startRoute === route(new URL(liveUrl)))
  const events: NodeJS.EventEmitter = home
  events.on('wzk-browse-ready', (ready: boolean) => {
    available = ready === true
    if (!available) status = 'paused'
    notify()
  })
  events.on('wzk-browse-status', (sender: Electron.WebContents, next: TabState['status']) => {
    if (!browse || children.get(browse)?.view.webContents !== sender || sender.isDestroyed()) return
    status = canBrowse() && isHome(sender.getURL()) && !sender.isLoadingMainFrame() &&
      (next === 'ready' || next === 'checking' || next === 'confirmable') ? next : 'paused'
    notify()
  })
  let shown = false
  let bounds: Rectangle
  let closed = false
  let notice = ''
  let timeout: ReturnType<typeof setTimeout> | undefined
  const current = () => children.get(active)?.view ?? page
  // 原页隐藏后保留桌面布局，窄窗口下商品按钮和回复框不被列宽裁掉。浏览页始终按窗口显示。
  // 已有桌面尺寸时不重新排版，避免隐藏瞬间重建渲染表面，拖慢后台刷新。
  const workBounds = () => bounds.width >= 1024 && bounds.height >= 720
    ? bounds
    : { ...bounds, width: Math.max(bounds.width, workPageMinimum.width), height: Math.max(bounds.height, workPageMinimum.height) }
  function arrange(rect: Rectangle) {
    const height = Math.min(rect.height, pending ? 80 : 40)
    bar.setBounds({...rect, height})
    bounds = {...rect, y: rect.y + height, height: rect.height - height}
    page.setBounds(page.getVisible() ? bounds : workBounds())
    for (const {view} of children.values()) if (!view.webContents.isDestroyed()) view.setBounds(bounds)
  }
  function notify() {
    if (closed || ui.isDestroyed() || home.isDestroyed()) return
    const wc = current().webContents
    if (wc.isDestroyed()) return
    const ask = !!browse && shown && (!active || active === browse) && status === 'confirmable'
    if (pending !== ask) {
      pending = ask
      prompt++
      if (area) arrange(area)
    }
    const history = wc.navigationHistory
    const state: TabState = {
      active, notice, browse, status, prompt: pending ? prompt : 0, canBrowse: canBrowse(), away: !isHome(home.getURL()),
      back: history.canGoBack(), forward: history.canGoForward(),
      tabs: [...children].map(([id, {view}]) => ({
        id, title: id === browse ? '直播浏览' : view.webContents.isDestroyed() ? '' : view.webContents.getTitle().trim().slice(0, 90) || '业务页面'
      }))
    }
    ui.send('tabs:state', state)
  }
  function warn(text: string) {
    notice = text
    clearTimeout(timeout)
    timeout = setTimeout(() => { notice = ''; notify() }, 4200)
    notify()
  }
  function display() {
    for (const [id, {view}] of children) {
      if (view.webContents.isDestroyed()) continue
      view.setBounds(bounds)
      view.setVisible(shown && active === id)
    }
  }
  // 原生隐藏后 Chromium 仍会把长期未合成的页面降到约 1 帧/秒。
  // 只让合成器绘制左上角 1 个逻辑像素，结果直接丢弃，不显示页面、不阻止休眠。
  let paintTimer: ReturnType<typeof setInterval> | undefined
  let painting = false
  async function paintHiddenPage() {
    if (painting || closed || home.isDestroyed() || page.getVisible() || home.isLoadingMainFrame() || !isHome(home.getURL())) return
    painting = true
    try {
      await home.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true, stayAwake: false })
    } catch {
      // 导航或关闭时渲染表面可能消失。实际帧心跳仍由页面报告。
    } finally {
      painting = false
    }
  }
  const stopPainting = () => { clearInterval(paintTimer); paintTimer = undefined }
  home.once('destroyed', stopPainting)
  function syncVisibility() {
    if (closed || home.isDestroyed()) return
    if (!shown || active) {
      display()
      if (page.getVisible()) {
        page.setBounds(workBounds())
        page.setVisible(false)
        paintTimer = setInterval(paintHiddenPage, 250)
        home.emit('wzk-work-page-visibility', false)
      }
      return
    }
    if (page.getVisible()) return display()
    if (restoring) return restoring
    // 先同步锁停。恢复期间保持旧业务页，任何过期的切页请求都不能重新显示工作页。
    const waits: Promise<void>[] = []
    home.emit('wzk-work-page-visibility', true, (pending: Promise<void>) => waits.push(pending))
    const finish = () => {
      restoring = undefined
      if (closed || home.isDestroyed()) return
      if (shown && !active) {
        stopPainting()
        page.setBounds(bounds)
        page.setVisible(true)
      } else home.emit('wzk-work-page-visibility', false)
      display()
    }
    if (!waits.length) return finish()
    restoring = new Promise<void>(resolve => {
      const limit = setTimeout(resolve, 600)
      void Promise.allSettled(waits).then(() => { clearTimeout(limit); resolve() })
    }).then(finish)
    return restoring
  }
  function select(id: number) {
    if (closed || (id && !children.has(id))) return
    selection++
    prompt++
    active = id
    notice = ''
    notify()
    return syncVisibility()
  }
  async function remove(id: number) {
    const child = children.get(id)
    if (!child || closed) return
    if (active === id) {
      const ids = [...children.keys()]
      const previous = ids[ids.indexOf(id)-1]
      await select(previous ?? 0)
      if (closed || active === id) return
    }
    if (!children.delete(id)) return
    if (id === browse) {
      browse = 0
      if (!home.isDestroyed()) home.emit('wzk-browse-page', null)
    }
    root.removeChildView(child.view)
    notify()
    if (!child.view.webContents.isDestroyed()) child.view.webContents.close()
  }
  function load(view: WebContentsView, url: string) {
    if (!allowed(url)) return warn('已拦截不受信任的链接')
    void view.webContents.loadURL(url).catch(() => {
      if (!closed && !view.webContents.isDestroyed() && current() === view) warn('页面未能打开，可刷新重试或返回直播中控台')
    })
  }
  async function returnHome() {
    const pending = select(0)
    const ticket = selection
    await pending
    if (closed || ticket !== selection || !shown || active || home.isDestroyed()) return
    if (isHome(home.getURL())) return
    const history = home.navigationHistory
    const index = history.getAllEntries().reduce((last,entry,i) => isHome(entry.url) ? i : last, -1)
    if (index >= 0 && index !== history.getActiveIndex()) history.goToIndex(index)
    else load(page, start)
  }
  function open(url: string, duplicate = false) {
    if (!allowed(url)) return warn('已拦截不受信任的链接')
    if (duplicate) {
      if (!canBrowse() || active || restoring || !shown || browse || url !== home.getURL()) return
    } else if (isHome(url)) return browse ? select(browse) : returnHome()
    const href = new URL(url).href
    if (!duplicate) for (const [id, {view, initial}] of children) {
      const wc = view.webContents
      if (!wc.isDestroyed() && (wc.getURL() || initial) === href) return select(id)
    }
    if (children.size >= 10) return warn('已打开 10 个业务页，请先关闭不用的标签')
    // 普通业务页只共享会话。直播浏览副本另有身份核对和人工接管信号。
    const view = new WebContentsView({ webPreferences: {
      session: home.session, sandbox: true, contextIsolation: true, nodeIntegration: false,
      ...(duplicate ? {
        preload: join(__dirname, '../preload/page.js'),
        additionalArguments: ['--wzk-browse-only']
      } : {})
    } })
    view.setBackgroundColor('#19212b')
    const wc = view.webContents
    const id = wc.id
    children.set(id, {view, initial:href})
    view.setVisible(false)
    root.addChildView(view)
    if (duplicate) {
      browse = id
      status = 'checking'
      // 工作页隐藏前让执行方同步锁停，直到同场检查通过。
      home.emit('wzk-browse-page', wc)
    }
    watch(view)
    wc.once('destroyed', () => remove(id))
    wc.once('render-process-gone', () => { remove(id); warn('业务页已意外关闭') })
    select(id)
    load(view, href)
  }
  function watch(view: WebContentsView) {
    const wc = view.webContents
    wc.setWindowOpenHandler(({url, postBody}) => {
      if (postBody || !allowed(url)) warn('已拦截无法安全打开的弹窗')
      else open(url)
      return {action:'deny'}
    })
    wc.on('will-redirect', event => {
      if (!allowed(event.url)) {
        event.preventDefault()
        warn('已拦截不受信任的重定向')
      }
    })
    wc.on('will-navigate', event => {
      const url = event.url
      if (!allowed(url)) {
        event.preventDefault()
        warn('已拦截不受信任的链接')
        return
      }
      if (wc.id === browse && !isHome(url)) {
        event.preventDefault()
        if (isLogin(new URL(url))) warn('请返回原页重新登录')
        else open(url)
      } else if (view !== page && isHome(url)) {
        event.preventDefault()
        if (browse) select(browse)
        else returnHome()
      } else if (view === page && allowed(wc.getURL()) && !isLogin(new URL(wc.getURL())) && !isHome(url) && !isLogin(new URL(url))) {
        event.preventDefault()
        open(url)
      }
    })
    wc.on('did-start-navigation', event => {
      if (!event.isMainFrame || event.isSameDocument || closed) return
      if (wc === home) available = false
      if (wc === home || wc.id === browse) {
        status = wc.id === browse && canBrowse() && isHome(event.url) ? 'checking' : 'paused'
        notify()
      }
    })
    wc.on('page-title-updated', notify)
    wc.on('did-navigate', notify)
    wc.on('did-navigate-in-page', (_, url, main) => {
      if (main && (wc === home || wc.id === browse) && !isHome(url)) status = 'paused'
      notify()
    })
    wc.on('did-stop-loading', notify)
  }
  watch(page)
  home.ipc.on('tabs:link', (event, url) => {
    if (closed || event.senderFrame !== home.mainFrame || typeof url !== 'string' || !allowed(home.getURL())) return
    open(url)
  })
  ui.setWindowOpenHandler(() => ({action:'deny'}))
  ui.on('will-navigate', event => event.preventDefault())
  ui.on('did-finish-load', notify)
  ui.ipc.on('tabs:command', (event, action, id) => {
    if (closed || event.senderFrame !== ui.mainFrame || !Number.isInteger(id)) return
    if (action === 'confirm' || action === 'cancel') {
      const copy = children.get(browse)?.view.webContents
      if (!pending || !shown || restoring || id !== prompt || !copy || copy.isDestroyed() ||
          !current().getVisible() || status !== 'confirmable' || !canBrowse() ||
          copy.isLoadingMainFrame() || !isHome(copy.getURL())) return
      status = 'checking'
      notify()
      if (action === 'confirm') home.emit('wzk-browse-confirm', copy)
      else {
        const closing = browse
        void Promise.resolve(select(0)).then(() => remove(closing))
      }
      return
    }
    if (action === 'browse') return open(home.getURL(), true)
    if (action === 'close') return remove(id)
    if (action === 'select') return id === 0 ? returnHome() : select(id)
    if (active !== id || restoring) return
    const wc = current().webContents
    if (wc.isDestroyed()) return
    const history = wc.navigationHistory
    if (action === 'reload') wc.reload()
    if (action === 'back' && history.canGoBack()) history.goBack()
    if (action === 'forward' && history.canGoForward()) history.goForward()
  })
  host.once('closed', () => {
    closed = true
    stopPainting()
    if (browse && !home.isDestroyed()) home.emit('wzk-browse-page', null)
    clearTimeout(timeout)
    for (const wc of [ui, ...[...children.values()].map(c => c.view.webContents)]) {
      if (!wc.isDestroyed()) wc.close()
    }
    children.clear()
  })
  return {
    ui, current,
    layout(rect: Rectangle, visible: boolean) {
      if (shown !== visible) selection++
      shown = visible
      bar.setVisible(shown)
      area = rect
      arrange(rect)
      notify()
      syncVisibility()
    }
  }
}
