import { WebContentsView, type BaseWindow, type Rectangle } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hiddenWorkBounds, isLogin, type TabState } from '../shared/webTabs'
import type { LiveScreenVariant } from '../shared/productMetrics'

const mockUrl = (name: string) => pathToFileURL(join(__dirname, '../../mock/zhongkong', name)).href
export const liveUrl = 'https://buyin.jinritemai.com/dashboard/live/control'
/** 罗盘·经营（商家版）直播大屏：店铺自播号完整展示当前购物车商品、讲解成交与实时识别（RD-0074） */
export const liveScreenShopUrl = 'https://compass.jinritemai.com/screen/live/shop'
/** 罗盘·达人（百应达人版）直播大屏 */
export const liveScreenTalentUrl = 'https://compass.jinritemai.com/screen/live/talent'
/** 默认打开罗盘·经营商家大屏，兼容通过 openLiveScreen('talent') 一键切换达人版 */
export const liveScreenUrl = liveScreenShopUrl

export function isLiveScreenUrl(raw: string, mock = false): boolean {
  try {
    const url = new URL(raw)
    if (url.username || url.password || url.port) return false
    if (mock) {
      url.hash = url.search = ''
      return url.href === mockUrl('screen.html')
    }
    return (
      url.protocol === 'https:' &&
      url.hostname === 'compass.jinritemai.com' &&
      (url.pathname.startsWith('/screen/live') || url.pathname.startsWith('/live/screen'))
    )
  } catch { return false }
}

/** 从大屏网址路径提取脱敏视角枚举（仅读 pathname，不触碰 query/hash） */
export function detectLiveScreenVariant(raw: string): LiveScreenVariant | undefined {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.hostname !== 'compass.jinritemai.com') return undefined
    if (url.pathname.startsWith('/screen/live/shop') || url.pathname.startsWith('/live/screen/shop')) return 'shop'
    if (url.pathname.startsWith('/screen/live/talent') || url.pathname.startsWith('/live/screen/talent')) return 'talent'
    return undefined
  } catch {
    return undefined
  }
}

const WEB_PROTOCOLS = new Set(['http:', 'https:', 'about:', 'blob:', 'data:', 'javascript:', 'file:'])

/** 判断是否为需要交给操作系统处理的外部自定义协议（如 bytedance://、douyin://、mailto: 等）。 */
export function isExternalProtocol(raw: string): boolean {
  try {
    return !WEB_PROTOCOLS.has(new URL(raw).protocol)
  } catch {
    return false
  }
}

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

export interface WebTabsBrowseState {
  shown: boolean
  active: number
  hasBrowse: boolean
  canBrowse: boolean
  status: TabState['status']
  away: boolean
  available: boolean
  loading: boolean
  isHome: boolean
  reason?: string
}

export interface EnterBrowseResult {
  ok: boolean
  message?: string
}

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
  const children = new Map<number, { view: WebContentsView; wc: Electron.WebContents; initial: string }>()
  const wcAlive = (wc: Electron.WebContents | undefined | null): wc is Electron.WebContents => !!wc && !wc.isDestroyed()
  const screenPreloadIds = new Set<number>()
  const screenTabs = new Map<number, { timer?: ReturnType<typeof setInterval>; painting: boolean }>()
  let active = 0
  let browse = 0
  let browseDocReady = false
  let lastBrowseStatus: TabState['status'] = 'checking'
  let prompt = 0
  let pending = false
  let area: Rectangle | undefined
  let available = false
  let status: TabState['status'] = 'checking'
  const routeAllowed = () => mock || startRoute === route(new URL(liveUrl))
  const canBrowse = () => available && isHome(home.getURL()) && !home.isLoadingMainFrame() && routeAllowed()
  const copyBusy = (wc: Electron.WebContents) => wc.isLoadingMainFrame() && !browseDocReady
  const events: NodeJS.EventEmitter = home
  const queryReady = () => {
    if (!closed && !home.isDestroyed() && !available && !home.isLoadingMainFrame()) {
      events.emit('wzk-browse-query-ready')
    }
  }
  events.on('wzk-browse-ready', (ready: boolean) => {
    const nextAvailable = ready === true
    const nextStatus = !nextAvailable ? 'paused' : status
    if (available === nextAvailable && status === nextStatus) return
    available = nextAvailable
    status = nextStatus
    notify()
  })
  const resolveBrowseStatus = (sender: Electron.WebContents, next: TabState['status']): TabState['status'] =>
    canBrowse() && isHome(sender.getURL()) && !copyBusy(sender) &&
      (next === 'ready' || next === 'checking' || next === 'confirmable') ? next : 'paused'
  events.on('wzk-browse-status', (sender: Electron.WebContents, next: TabState['status']) => {
    if (!browse || children.get(browse)?.view.webContents !== sender || sender.isDestroyed()) return
    lastBrowseStatus = next
    status = resolveBrowseStatus(sender, next)
    notify()
  })
  let shown = false
  let bounds: Rectangle
  let closed = false
  let notice = ''
  let timeout: ReturnType<typeof setTimeout> | undefined
  const current = () => children.get(active)?.view ?? page
  // 原页隐藏后保留足够容纳真实百应右侧按钮的桌面布局（含 1124×773、1280×800 等窗口），浏览页始终按窗口显示。
  // 已有足够桌面尺寸（>= workPageMinimum）时不重新排版；返回可见时恢复原浏览尺寸 bounds。
  const workBounds = () => hiddenWorkBounds(bounds)
  function arrange(rect: Rectangle) {
    const height = Math.min(rect.height, pending ? 80 : 40)
    bar.setBounds({...rect, height})
    bounds = {...rect, y: rect.y + height, height: rect.height - height}
    page.setBounds(page.getVisible() ? bounds : workBounds())
    for (const {view, wc} of children.values()) if (wcAlive(wc)) view.setBounds(bounds)
  }
  function notify() {
    if (closed || ui.isDestroyed() || home.isDestroyed()) return
    const wc = current().webContents
    if (!wcAlive(wc)) return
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
      tabs: [...children].map(([id, {wc: childWc}]) => ({
        id, title: id === browse ? '直播浏览' : !wcAlive(childWc) ? '' : childWc.getTitle().trim().slice(0, 90) || '业务页面'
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
    for (const [id, {view, wc}] of children) {
      if (!wcAlive(wc)) continue
      view.setBounds(bounds)
      view.setVisible(shown && active === id)
    }
    syncScreenKeepalive()
  }
  const isScreenTabUrl = (id: number): boolean => {
    const child = children.get(id)
    if (!child || !wcAlive(child.wc)) return false
    return isLiveScreenUrl(child.wc.getURL() || child.initial, mock)
  }
  const findScreenTab = (): number | undefined => {
    for (const id of screenTabs.keys()) {
      const child = children.get(id)
      if (child && wcAlive(child.wc) && isScreenTabUrl(id)) return id
    }
    for (const id of screenPreloadIds) {
      const child = children.get(id)
      if (child && wcAlive(child.wc) && isScreenTabUrl(id)) return id
    }
    return undefined
  }
  const handoffToScreenTab = (view: WebContentsView, url: string): boolean => {
    const wc = view.webContents
    if (closed || !wcAlive(wc) || view === page || wc.id === browse || screenPreloadIds.has(wc.id) || !isLiveScreenUrl(url, mock)) {
      return false
    }
    const oldId = wc.id
    open(url, false)
    void remove(oldId)
    return true
  }
  const stopScreenKeepalive = (id: number) => {
    const entry = screenTabs.get(id)
    if (entry?.timer) {
      clearInterval(entry.timer)
      entry.timer = undefined
    }
  }
  async function paintHiddenScreen(id: number) {
    const entry = screenTabs.get(id)
    const child = children.get(id)
    if (!entry || entry.painting || closed || !child) return
    const wc = child.wc
    if (!wcAlive(wc) || child.view.getVisible() || wc.isLoadingMainFrame() || !isScreenTabUrl(id)) return
    entry.painting = true
    try {
      await wc.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true, stayAwake: false })
    } catch {
      // 导航或关闭时渲染表面可能消失，忽略即可。
    } finally {
      entry.painting = false
    }
  }
  function syncScreenKeepalive() {
    for (const [id, entry] of screenTabs) {
      const child = children.get(id)
      if (closed || !child || !wcAlive(child.wc) || !isScreenTabUrl(id)) {
        stopScreenKeepalive(id)
        continue
      }
      if (!shown || active !== id) {
        if (!entry.timer) entry.timer = setInterval(() => void paintHiddenScreen(id), 5_000)
      } else {
        stopScreenKeepalive(id)
      }
    }
  }
  function updateScreenTabStatus(wc: Electron.WebContents, url: string) {
    const id = wc.id
    if (!screenPreloadIds.has(id) || closed) return
    const isScreen = isLiveScreenUrl(url, mock)
    if (isScreen && !screenTabs.has(id)) {
      screenTabs.set(id, { painting: false })
      if (!home.isDestroyed()) home.emit('wzk-screen-page', wc, true, url)
    } else if (isScreen && screenTabs.has(id)) {
      // 同标签内切换 shop/talent 视角时同步刷新主进程 screenVariant
      if (!home.isDestroyed()) home.emit('wzk-screen-page', wc, true, url)
    } else if (!isScreen && screenTabs.has(id)) {
      stopScreenKeepalive(id)
      screenTabs.delete(id)
      if (!home.isDestroyed()) home.emit('wzk-screen-page', wc, false)
    }
    syncScreenKeepalive()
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
      browseDocReady = false
      lastBrowseStatus = 'checking'
      if (!home.isDestroyed()) home.emit('wzk-browse-page', null)
    }
    stopScreenKeepalive(id)
    const wasScreen = screenTabs.delete(id)
    screenPreloadIds.delete(id)
    if (wasScreen && !home.isDestroyed()) home.emit('wzk-screen-page', child.wc, false)
    root.removeChildView(child.view)
    notify()
    if (wcAlive(child.wc)) child.wc.close()
  }
  function load(view: WebContentsView, url: string) {
    if (!allowed(url)) return warn('已拦截不受信任的链接')
    const wc = view.webContents
    if (!wcAlive(wc)) return
    void wc.loadURL(url).catch(() => {
      if (!closed && wcAlive(wc) && current() === view) warn('页面未能打开，可刷新重试或返回直播中控台')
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
    const isScreen = !duplicate && isLiveScreenUrl(href, mock)
    // 真实罗盘直播大屏按入口全局去重为单标签（避免不同 query 参数开出多个“直播大屏-专业版”）；
    // mock 模式保留不同 query 作为多业务标签联调夹具（控制台 openLiveScreen 仍复用已有大屏标签）。
    if (isScreen && !mock) {
      const existingId = findScreenTab()
      if (existingId !== undefined) {
        const existing = children.get(existingId)!
        const existingWc = existing.wc
        select(existingId)
        try {
          const currentHref = existingWc.getURL() || existing.initial
          const cur = new URL(currentHref)
          const next = new URL(href)
          // 仅当新地址带不同子路径或非空 query 参数（如百应跳转带入 room_id）时复用同一标签加载，
          // 裸地址再次点“打开/查看大屏”不重刷，避免把已切到「商品」页的大屏重置回默认「数据」页。
          const shouldNavigate =
            href !== currentHref &&
            (next.pathname !== cur.pathname || (next.search !== '' && next.search !== cur.search))
          if (shouldNavigate) load(existing.view, href)
        } catch {
          // 忽略异常 URL，保留已打开的大屏标签
        }
        return
      }
    }
    if (!duplicate) for (const [id, {wc, initial}] of children) {
      if (wcAlive(wc) && (wc.getURL() || initial) === href) return select(id)
    }
    if (children.size >= 10) return warn('已打开 10 个业务页，请先关闭不用的标签')
    // 普通业务页只共享会话；直播大屏仅挂载纯只读 screen.js 并禁止后台节流（避免采集心跳过期发黄及罗盘长连接断连报“网络拥堵”）；直播浏览副本另有身份核对和人工接管信号。
    const view = new WebContentsView({ webPreferences: {
      session: home.session, sandbox: true, contextIsolation: true, nodeIntegration: false,
      ...(duplicate ? {
        preload: join(__dirname, '../preload/page.js'),
        additionalArguments: ['--wzk-browse-only']
      } : isScreen ? {
        preload: join(__dirname, '../preload/screen.js'),
        backgroundThrottling: false
      } : {})
    } })
    view.setBackgroundColor('#19212b')
    const wc = view.webContents
    const id = wc.id
    children.set(id, {view, wc, initial:href})
    view.setVisible(false)
    root.addChildView(view)
    if (duplicate) {
      browse = id
      browseDocReady = false
      lastBrowseStatus = 'checking'
      status = 'checking'
    }
    watch(view)
    if (isScreen) {
      screenPreloadIds.add(id)
      screenTabs.set(id, { painting: false })
      if (!home.isDestroyed()) home.emit('wzk-screen-page', wc, true, href)
    }
    if (duplicate) {
      // 工作页隐藏前让执行方同步锁停，直到同场检查通过。watch 先注册以保证 dom-ready 时序优先于 browseGuard。
      home.emit('wzk-browse-page', wc)
    }
    wc.once('destroyed', () => remove(id))
    wc.once('render-process-gone', () => { remove(id); warn('业务页已意外关闭') })
    select(id)
    load(view, href)
  }
  function watch(view: WebContentsView) {
    const wc = view.webContents
    wc.setWindowOpenHandler(({url, postBody}) => {
      if (isExternalProtocol(url)) return {action:'deny'}
      if (postBody || !allowed(url)) warn('已拦截无法安全打开的弹窗')
      else open(url)
      return {action:'deny'}
    })
    // 百应登录后常通过隐藏 iframe 发起 bytedance:// 等外部自定义协议探测，
    // 仅靠主帧 will-navigate 拦不到子框架；此处对所有帧的非网页外部协议静默拦截，
    // 避免交给 Windows 弹出“获取打开此链接的应用”，同时保留正常 https 子框架（登录/验证码等）。
    wc.on('will-frame-navigate', event => {
      if (isExternalProtocol(event.url)) event.preventDefault()
    })
    wc.on('will-redirect', event => {
      if (isExternalProtocol(event.url)) {
        event.preventDefault()
        return
      }
      if (!allowed(event.url)) {
        event.preventDefault()
        warn('已拦截不受信任的重定向')
        return
      }
      // 真实百应点击“直播大屏”若先经过站内跳转页再重定向到 compass 直播大屏，自动交接给挂有纯只读 screen.js 的单一大屏标签
      if (handoffToScreenTab(view, event.url)) {
        event.preventDefault()
      }
    })
    wc.on('will-navigate', event => {
      const url = event.url
      if (isExternalProtocol(url)) {
        event.preventDefault()
        return
      }
      if (!allowed(url)) {
        event.preventDefault()
        warn('已拦截不受信任的链接')
        return
      }
      if (wc.id === browse && !isHome(url)) {
        event.preventDefault()
        if (isLogin(new URL(url))) warn('请返回原页重新登录')
        else open(url)
      } else if (handoffToScreenTab(view, url)) {
        event.preventDefault()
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
      if (wc.id === browse) {
        browseDocReady = false
        lastBrowseStatus = canBrowse() && isHome(event.url) ? 'checking' : 'paused'
      }
      if (wc === home || wc.id === browse) {
        status = wc.id === browse && canBrowse() && isHome(event.url) ? 'checking' : 'paused'
        notify()
      }
    })
    const markBrowseDocReady = () => {
      if (closed || !browse || wc.id !== browse || wc.isDestroyed()) return
      browseDocReady = true
      if (status === 'paused' && lastBrowseStatus !== 'paused') {
        status = resolveBrowseStatus(wc, lastBrowseStatus)
      }
      notify()
    }
    wc.on('dom-ready', markBrowseDocReady)
    wc.on('did-finish-load', markBrowseDocReady)
    wc.on('page-title-updated', notify)
    wc.on('did-navigate', (_, url) => {
      if (wc === home) {
        if (allowed(url) && route(new URL(url)) === startRoute) homeQuery = new URL(url).search
        queryReady()
      }
      if (handoffToScreenTab(view, url)) return
      updateScreenTabStatus(wc, url)
      notify()
    })
    wc.on('did-navigate-in-page', (_, url, main) => {
      if (main && wc === home) {
        const previousQuery = homeQuery
        if (allowed(url) && route(new URL(url)) === startRoute) homeQuery = new URL(url).search
        if (!isHome(url) || (browse && homeQuery !== previousQuery)) status = 'paused'
        queryReady()
      } else if (main && wc.id === browse && !isHome(url)) {
        status = 'paused'
      }
      if (main && handoffToScreenTab(view, url)) return
      if (main) updateScreenTabStatus(wc, url)
      notify()
    })
    wc.on('did-stop-loading', () => {
      if (wc === home) queryReady()
      if (!closed && browse && wc.id === browse) {
        markBrowseDocReady()
        return
      }
      notify()
    })
    wc.on('did-fail-load', (_event, _code, _desc, _url, isMainFrame) => {
      if (wc === home && isMainFrame !== false) queryReady()
      notify()
    })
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
          copyBusy(copy) || !isHome(copy.getURL())) return
      lastBrowseStatus = 'checking'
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
    if (!wcAlive(wc)) return
    const history = wc.navigationHistory
    if (action === 'reload') wc.reload()
    if (action === 'back' && history.canGoBack()) history.goBack()
    if (action === 'forward' && history.canGoForward()) history.goForward()
  })
  host.once('closed', () => {
    closed = true
    browseDocReady = false
    stopPainting()
    for (const id of [...screenTabs.keys()]) {
      stopScreenKeepalive(id)
      const child = children.get(id)
      if (child && !home.isDestroyed()) home.emit('wzk-screen-page', child.wc, false)
    }
    screenTabs.clear()
    screenPreloadIds.clear()
    if (browse && !home.isDestroyed()) home.emit('wzk-browse-page', null)
    clearTimeout(timeout)
    for (const wc of [ui, ...[...children.values()].map(c => c.wc)]) {
      if (wcAlive(wc)) wc.close()
    }
    children.clear()
  })
  function getBrowseState(): WebTabsBrowseState {
    if (closed || home.isDestroyed()) {
      return {
        shown: false,
        active: 0,
        hasBrowse: false,
        canBrowse: false,
        status: 'paused',
        away: true,
        available: false,
        loading: false,
        isHome: false,
        reason: 'pageUnavailable'
      }
    }
    const url = home.getURL()
    const homeOk = isHome(url)
    const loading = home.isLoadingMainFrame()
    const hasBrowse = !!browse && children.has(browse)
    const can = canBrowse()
    let reason: string | undefined
    if (loading) reason = 'loading'
    else if (!routeAllowed()) reason = 'notLiveConsole'
    else if (!homeOk) reason = 'awayFromLiveConsole'
    else if (!available) reason = 'notLive'
    else if (hasBrowse) {
      if (status === 'confirmable') reason = 'browseConfirmable'
      else if (status === 'checking') reason = 'browseChecking'
      else if (status === 'paused') reason = 'browsePaused'
      else if (active === 0) reason = 'viewingHome'
    } else if (!shown) reason = 'panelHidden'
    else if (restoring) reason = 'restoring'
    return {
      shown,
      active,
      hasBrowse,
      canBrowse: can,
      status,
      away: !homeOk,
      available,
      loading,
      isHome: homeOk,
      ...(reason ? { reason } : {})
    }
  }
  function enterBrowse(): EnterBrowseResult {
    if (closed || home.isDestroyed()) return { ok: false, message: '百应页面尚未就绪' }
    queryReady()
    if (!shown) return { ok: false, message: '请先切回“直播控制”或“百应”页面再开启后台运行' }
    if (browse && children.has(browse)) {
      if (active !== browse) {
        select(browse)
        if (status === 'confirmable') return { ok: true, message: '已切到浏览页，请在左侧顶部点“确认同一场”' }
        if (status === 'paused') return { ok: true, message: '已切到浏览页，当前同场核验已暂停，请关闭浏览页或返回原页核对' }
        return { ok: true }
      }
      if (status === 'confirmable') return { ok: true, message: '请在左侧顶部点“确认同一场”' }
      if (status === 'checking') return { ok: true, message: '正在核对浏览页与原页是否为同一场直播，请稍候' }
      if (status === 'paused') return { ok: false, message: '浏览页同场核验已暂停，请关闭浏览页或返回原页核对后再开启' }
      return { ok: true }
    }
    if (restoring) return { ok: false, message: '百应页面正在切换中，请稍候再试' }
    if (home.isLoadingMainFrame()) return { ok: false, message: '百应页面正在加载中，请等加载完成后再开启后台运行' }
    if (!routeAllowed() || !isHome(home.getURL())) {
      return { ok: false, message: '当前未在直播中控台页面，请先返回直播中控台后再开启后台运行' }
    }
    if (!available) {
      return { ok: false, message: '当前未在直播中控台或尚未开播，开播后可开启后台运行' }
    }
    if (active !== 0) {
      select(0)
      if (restoring) return { ok: false, message: '正在返回直播中控台，请稍候再点一次开启后台运行' }
    }
    if (!canBrowse() || restoring || !shown || active || browse) {
      return { ok: false, message: '百应页面尚未满足开启后台运行条件，请稍候再试' }
    }
    open(home.getURL(), true)
    if (browse && children.has(browse)) return { ok: true }
    return { ok: false, message: notice || '暂时无法打开直播浏览页，请检查顶部提示' }
  }
  async function closeBrowse(): Promise<EnterBrowseResult> {
    if (closed || home.isDestroyed()) return { ok: false, message: '百应页面尚未就绪' }
    if (!browse || !children.has(browse)) return { ok: true, message: '当前没有打开的直播浏览页' }
    const target = browse
    if (active !== 0) await select(0)
    await remove(target)
    if (closed || home.isDestroyed()) return { ok: false, message: '百应页面尚未就绪' }
    return { ok: true, message: '已关闭直播浏览页并返回原页' }
  }
  function showHome(): void {
    if (closed || home.isDestroyed()) return
    void returnHome()
  }
  function openLiveScreen(variant?: LiveScreenVariant): EnterBrowseResult {
    if (closed || home.isDestroyed()) return { ok: false, message: '百应页面尚未就绪' }
    if (mock) {
      const existingId = findScreenTab()
      if (existingId !== undefined) {
        select(existingId)
        return { ok: true }
      }
      open(mockUrl('screen.html'), false)
      return findScreenTab() !== undefined ? { ok: true } : { ok: false, message: notice || '暂时无法打开直播大屏，请检查顶部提示' }
    }
    if (variant === 'shop' || variant === 'talent') {
      const target = variant === 'talent' ? liveScreenTalentUrl : liveScreenShopUrl
      open(target, false)
      return findScreenTab() !== undefined ? { ok: true } : { ok: false, message: notice || '暂时无法打开直播大屏，请检查顶部提示' }
    }
    const existingId = findScreenTab()
    if (existingId !== undefined) {
      select(existingId)
      return { ok: true }
    }
    open(liveScreenUrl, false)
    if (findScreenTab() !== undefined) return { ok: true }
    return { ok: false, message: notice || '暂时无法打开直播大屏，请检查顶部提示' }
  }
  return {
    ui, current, enterBrowse, closeBrowse, getBrowseState, showHome, openLiveScreen,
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
