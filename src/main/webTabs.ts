import { WebContentsView, session, type BaseWindow, type Rectangle } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hiddenWorkBounds, isLogin, type TabState } from '../shared/webTabs'
import type { LiveScreenVariant, OpenLiveScreenOptions, ScreenSection, ScreenTabInfo } from '../shared/productMetrics'

const mockUrl = (name: string) => pathToFileURL(join(__dirname, '../../mock/zhongkong', name)).href
export const liveUrl = 'https://buyin.jinritemai.com/dashboard/live/control'
/** 罗盘·经营（商家版）直播大屏基地址（需带 live_room_id 参数，通常从罗盘直播列表进入） */
export const liveScreenShopUrl = 'https://compass.jinritemai.com/screen/live/shop'
/** 罗盘·经营（商家版）直播列表入口：免填 room_id，进入后从实时直播间点「直播大屏」自动带入 live_room_id（RD-0075） */
export const liveScreenShopEntryUrl = 'https://compass.jinritemai.com/shop/live-list'
/** 罗盘·达人（百应达人/店铺自播）直播大屏，复用百应登录态。大屏只从网址参数认场次，裸网址是空的，读到场次号后用 talentScreenUrl */
export const liveScreenTalentUrl = 'https://compass.jinritemai.com/screen/live/talent'
/** 默认打开罗盘·达人直播大屏（复用左侧百应登录态一键直达），同时支持切到独立会话的罗盘·经营商家入口 */
export const liveScreenUrl = liveScreenTalentUrl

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

/** 大屏现在看的是哪一版、哪一场（只用来比较变没变，不记日志、不外传） */
export function liveScreenRoomKey(raw: string): string {
  try {
    const url = new URL(raw)
    return `${detectLiveScreenVariant(raw) ?? 'other'}|${url.searchParams.get('live_room_id') ?? ''}`
  } catch {
    return 'other|'
  }
}

/** 百应“直播大屏”按钮打开的就是这个入口：先换登录身份（/login/transfer），再落到大屏 */
const SCREEN_ENTRY = '/business_api/home/buyin_redirect/15101'
const BUYIN_REFERRER = 'https://buyin.jinritemai.com/'

/** 打开某一场达人大屏的网址。entry 和按钮走同一条路；direct 跳过入口直接到“商品”，只在入口走不通时用 */
export function talentScreenUrl(roomId: string, via: 'entry' | 'direct'): string {
  const params = { live_room_id: roomId, live_app_id: '1128', source: 'baiying_home' }
  return via === 'entry'
    ? `https://compass.jinritemai.com${SCREEN_ENTRY}?params=${encodeURIComponent(JSON.stringify(params))}`
    : `${liveScreenTalentUrl}?${new URLSearchParams(params)}#product`
}

/** 还在去大屏的路上（入口、换登录身份的中转页），没落地 */
export function isScreenTransitUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false
    return url.hostname === 'compass.jinritemai.com' && (url.pathname === SCREEN_ENTRY || url.pathname === '/login/transfer')
  } catch {
    return false
  }
}

const isAnyScreenUrl = (raw: string): boolean => isLiveScreenUrl(raw) || isLiveScreenUrl(raw, true)

/** 大屏网址里的场次号；没带、是 0（没开播）或不是大屏网址都是 undefined */
function screenRoomOf(raw: string): string | undefined {
  if (!isAnyScreenUrl(raw)) return undefined
  const room = new URL(raw).searchParams.get('live_room_id')
  return room && room !== '0' ? room : undefined
}

/** 大屏网址停在哪一屏：页面自己也是只看锚点，没有锚点就是“数据” */
export function screenSectionOf(raw: string): ScreenSection | 'other' {
  try {
    const { hash } = new URL(raw)
    return hash === '' || hash === '#data' ? 'data' : hash === '#product' ? 'product' : 'other'
  } catch {
    return 'other'
  }
}

/** 同一个大屏网址换一屏；不带场次号的大屏本来就是空的，不换 */
export function withScreenSection(raw: string, section: ScreenSection): string | undefined {
  if (screenRoomOf(raw) === undefined) return undefined
  const url = new URL(raw)
  url.hash = section
  return url.href
}

/** 两个网址是不是同一版、同一场的大屏（不看参数顺序和停在哪一屏） */
export function sameLiveScreen(a: string, b: string): boolean {
  const room = screenRoomOf(a)
  if (room === undefined || room !== screenRoomOf(b)) return false
  const variant = detectLiveScreenVariant(a)
  return variant === detectLiveScreenVariant(b) && (variant !== undefined || new URL(a).pathname === new URL(b).pathname)
}

/** 判断是否为罗盘·经营（商家版）入口或子页（使用独立持久化会话隔离百应达人 Cookie） */
export function isShopCompassEntryUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false
    return (
      url.hostname.toLowerCase() === 'compass.jinritemai.com' &&
      (url.pathname === '/shop' || url.pathname.startsWith('/shop/'))
    )
  } catch {
    return false
  }
}

/**
 * 判断 URL 是否属于独立商家大屏会话的正常登录/导航流（抖店登录、SSO、罗盘·经营主页/直播列表等）。
 * 在此链路内保持只读大屏预加载连接，以便及时提示“待登录抖店”与被动诊断罗盘接口状态，
 * 而切回百应业务页（buyin.jinritemai.com）时则照常断开大屏连接。
 */
export function isIsolatedShopFlowUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false
    const host = url.hostname.toLowerCase()
    if (host === 'compass.jinritemai.com') {
      return detectLiveScreenVariant(raw) !== 'talent'
    }
    if (
      host === 'fxg.jinritemai.com' ||
      host === 'passport.jinritemai.com' ||
      host === 'sso.jinritemai.com' ||
      host === 'login.douyinec.com'
    ) {
      return true
    }
    return isLogin(url)
  } catch {
    return false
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

export interface InstallWebTabsOptions {
  /** 罗盘·经营商家大屏独立持久化分区名（默认 persist:compass-shop-default，与百应达人会话物理隔离，RD-0075） */
  shopScreenPartition?: string
  /** 仅单测注入用：直接指定独立商家大屏会话对象 */
  shopScreenSession?: Electron.Session
}

/** 判断是否为罗盘·经营（商家版）直播列表页（用于只读自动跟随进入直播大屏，绝不点击） */
export function isShopLiveListUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false
    return (
      url.hostname.toLowerCase() === 'compass.jinritemai.com' &&
      (url.pathname === '/shop/live-list' || url.pathname.startsWith('/shop/live-list/'))
    )
  } catch {
    return false
  }
}

export interface ScreenPageEventMeta {
  isolatedShopSession: boolean
  /** true = 大屏当前在后台静默运行（!shown || active !== id）；false = 前台展示中（RD-0082） */
  background: boolean
  /** 只在断开时有：user = 运营点了标签上的“×”；other = 崩溃、自己跳走、被替换 */
  closedBy?: 'user' | 'other'
}

/** 只给软件自己自动打开、重试时用，界面传来的选项不放行 via 和 force */
export interface OpenLiveScreenInternalOptions extends OpenLiveScreenOptions {
  via?: 'entry' | 'direct'
  /** 已经是同一场也重新载入 */
  force?: boolean
}

const DEFAULT_SCREEN_BOUNDS: Rectangle = { x: 0, y: 0, width: 1280, height: 800 }
/** 从没显示过的标签几乎不画、定时器也很慢。后台打开时先在左边露 2 像素画几秒：载入完再等 2 秒收起，最多 15 秒 */
const WARM = { px: 2, settleMs: 2_000, maxMs: 15_000 }
/** 大屏里有直播画面，载入完成的事件可能迟迟不来：页面骨架出来这么久后也算载入完 */
const SCREEN_READY_MS = 8_000

export function installWebTabs(
  host: BaseWindow,
  page: WebContentsView,
  start: string,
  mock: boolean,
  options?: InstallWebTabsOptions
) {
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
  const shopScreenPartition = options?.shopScreenPartition ?? 'persist:compass-shop-default'
  let cachedShopSession: Electron.Session | undefined
  const getShopScreenSession = (): Electron.Session => {
    if (mock) return home.session
    if (options?.shopScreenSession) return options.shopScreenSession
    if (!cachedShopSession) {
      cachedShopSession =
        typeof session?.fromPartition === 'function' ? session.fromPartition(shopScreenPartition) : home.session
    }
    return cachedShopSession
  }
  const isolatedShopTabIds = new Set<number>()
  const screenPreloadIds = new Set<number>()
  const failedScreenTabIds = new Set<number>()
  const screenTabs = new Map<number, { timer?: ReturnType<typeof setInterval>; painting: boolean; background?: boolean }>()
  /** 每个大屏标签的载入情况：target 是软件要开的场次，domAt / loadedAt 是当前这一页的，真的换了页才清 */
  const screenLoads = new Map<number, { target?: string; domAt?: number; loadedAt?: number }>()
  const warming = new Map<number, { limit: ReturnType<typeof setTimeout>; settle?: ReturnType<typeof setTimeout> }>()
  /** 正在切“数据 / 商品”的标签：切锚点会报载入失败，其实已经切过去了 */
  const switching = new Set<number>()
  /** 本场的场次号，只在内存里 */
  let liveRoom: string | undefined
  let active = 0
  let browse = 0
  let browseDocReady = false
  let lastBrowseStatus: TabState['status'] = 'checking'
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
      (next === 'ready' || next === 'checking') ? next : 'paused'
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
  const effectiveBounds = (): Rectangle =>
    bounds && bounds.width > 0 && bounds.height > 0 ? bounds : DEFAULT_SCREEN_BOUNDS
  // 原页隐藏后保留足够容纳真实百应右侧按钮的桌面布局（含 1124×773、1280×800 等窗口），浏览页始终按窗口显示。
  // 已有足够桌面尺寸（>= workPageMinimum）时不重新排版；返回可见时恢复原浏览尺寸 bounds。
  const workBounds = () => hiddenWorkBounds(effectiveBounds())
  function arrange(rect: Rectangle) {
    const height = Math.min(rect.height, 40)
    bar.setBounds({...rect, height})
    bounds = {...rect, y: rect.y + height, height: rect.height - height}
    page.setBounds(page.getVisible() ? bounds : workBounds())
    for (const [id, {view, wc}] of children) if (wcAlive(wc)) view.setBounds(warming.has(id) ? warmBounds() : bounds)
  }
  /** 页面还没有标题时 getTitle 给的是网址，里面有场次号，不能显示出去 */
  const tabTitle = (id: number, wc: Electron.WebContents): string => {
    const title = wc.getTitle().trim()
    if (title.includes('live_room_id') || (screenPreloadIds.has(id) && title.includes('jinritemai.com/'))) return '直播大屏'
    return title.slice(0, 90) || '业务页面'
  }
  function notify() {
    if (closed || ui.isDestroyed() || home.isDestroyed()) return
    const wc = current().webContents
    if (!wcAlive(wc)) return
    const history = wc.navigationHistory
    const state: TabState = {
      active, notice, browse, status, canBrowse: canBrowse(), away: !isHome(home.getURL()),
      back: history.canGoBack(), forward: history.canGoForward(),
      tabs: [...children].map(([id, {wc: childWc}]) => ({
        id, title: id === browse ? '直播浏览' : !wcAlive(childWc) ? '' : tabTitle(id, childWc)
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
    const rect = effectiveBounds()
    for (const [id, {view, wc}] of children) {
      if (!wcAlive(wc)) continue
      if (warming.has(id)) {
        if (isScreenBackground(id)) continue
        clearWarm(id)
      }
      view.setBounds(rect)
      view.setVisible(shown && active === id)
    }
    syncScreenKeepalive()
    syncScreenVisibilityMeta()
  }
  const warmBounds = (): Rectangle => {
    const rect = effectiveBounds()
    return { ...rect, x: WARM.px - rect.width }
  }
  function clearWarm(id: number) {
    const entry = warming.get(id)
    if (!entry) return
    clearTimeout(entry.limit)
    clearTimeout(entry.settle)
    warming.delete(id)
  }
  function warmScreen(id: number) {
    const child = children.get(id)
    if (closed || !child || !wcAlive(child.wc) || !isScreenBackground(id)) return
    clearWarm(id)
    warming.set(id, { limit: setTimeout(() => coolScreen(id), WARM.maxMs) })
    child.view.setBounds(warmBounds())
    // 再加一次是把它挪到最上层，被别的页面盖住就不画了
    root.addChildView(child.view)
    child.view.setVisible(true)
  }
  function coolScreen(id: number) {
    clearWarm(id)
    const child = children.get(id)
    if (closed || !child || !wcAlive(child.wc) || !isScreenBackground(id)) return
    // 先藏再挪回原位，不然会整页闪一下
    child.view.setVisible(false)
    child.view.setBounds(effectiveBounds())
  }
  const tabUrl = (id: number): string => {
    const child = children.get(id)
    return child && wcAlive(child.wc) ? child.wc.getURL() || child.initial : ''
  }
  /** 商家版的登录流程一直算接上，不走这里 */
  const inTransit = (id: number, url: string): boolean =>
    !mock && screenPreloadIds.has(id) && !isolatedShopTabIds.has(id) && isScreenTransitUrl(url)
  const isScreenTabUrl = (id: number): boolean => {
    const child = children.get(id)
    if (!child || !wcAlive(child.wc)) return false
    return isLiveScreenUrl(child.wc.getURL() || child.initial, mock)
  }
  const isScreenKeepaliveUrl = (id: number): boolean => {
    if (isScreenTabUrl(id)) return true
    const child = children.get(id)
    if (!child || !wcAlive(child.wc)) return false
    return !mock && isolatedShopTabIds.has(id) && isShopCompassEntryUrl(child.wc.getURL() || child.initial)
  }
  const isAttachedScreenFlowUrl = (id: number, rawUrl: string): boolean =>
    isLiveScreenUrl(rawUrl, mock) || (!mock && isolatedShopTabIds.has(id) && isIsolatedShopFlowUrl(rawUrl))
  const isScreenBackground = (id: number): boolean => !shown || active !== id
  const isShopScreen = (id: number): boolean => isolatedShopTabIds.has(id) || detectLiveScreenVariant(tabUrl(id)) === 'shop'
  const findScreenTab = (): number | undefined => {
    for (const id of [...screenTabs.keys(), ...screenPreloadIds]) {
      const url = tabUrl(id)
      if (url && (isAttachedScreenFlowUrl(id, url) || inTransit(id, url))) return id
    }
    return undefined
  }
  /** 大屏标签自己跳到了别处（登录页、罗盘首页）：重试时接着用它，不越开越多 */
  const findStrayScreenTab = (): number | undefined =>
    [...screenPreloadIds].find((id) => !isolatedShopTabIds.has(id) && tabUrl(id) !== '')
  const resolveSessionForUrl = (href: string, inheritIsolatedShop = false): { targetSession: Electron.Session; isolatedShop: boolean } => {
    if (mock) return { targetSession: home.session, isolatedShop: false }
    const variant = detectLiveScreenVariant(href)
    if (variant === 'shop' || isShopCompassEntryUrl(href)) {
      const shopSes = getShopScreenSession()
      return { targetSession: shopSes, isolatedShop: shopSes !== home.session }
    }
    if (variant === 'talent') {
      return { targetSession: home.session, isolatedShop: false }
    }
    if (inheritIsolatedShop && !isHome(href)) {
      const shopSes = getShopScreenSession()
      return { targetSession: shopSes, isolatedShop: shopSes !== home.session }
    }
    return { targetSession: home.session, isolatedShop: false }
  }
  const emitScreenPage = (wc: Electron.WebContents, attached: boolean, url?: string, closedBy: 'user' | 'other' = 'other'): void => {
    if (home.isDestroyed()) return
    const background = isScreenBackground(wc.id)
    const entry = screenTabs.get(wc.id)
    if (attached && entry) entry.background = background
    const meta: ScreenPageEventMeta = {
      isolatedShopSession: isolatedShopTabIds.has(wc.id),
      background
    }
    if (attached) home.emit('wzk-screen-page', wc, true, url, meta)
    else home.emit('wzk-screen-page', wc, false, undefined, { ...meta, closedBy })
  }
  function syncScreenVisibilityMeta() {
    if (closed) return
    for (const [id, entry] of screenTabs) {
      const child = children.get(id)
      if (!child || !wcAlive(child.wc) || inTransit(id, tabUrl(id))) continue
      const nextBackground = isScreenBackground(id)
      if (entry.background !== nextBackground) {
        emitScreenPage(child.wc, true, child.wc.getURL() || child.initial)
      }
    }
  }
  const resolveOriginReferrer = (rawUrl: string | undefined): string | undefined => {
    if (mock || !rawUrl || !allowed(rawUrl)) return undefined
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol !== 'https:') return undefined
      return `${parsed.origin}/`
    } catch {
      return undefined
    }
  }
  const handoffToScreenTab = (view: WebContentsView, url: string): boolean => {
    const wc = view.webContents
    if (closed || !wcAlive(wc) || view === page || wc.id === browse || screenPreloadIds.has(wc.id) || !isLiveScreenUrl(url, mock)) {
      return false
    }
    const oldId = wc.id
    const sourceUrl = wc.getURL() || children.get(oldId)?.initial
    open(url, false, {
      inheritIsolatedShop: isolatedShopTabIds.has(oldId),
      referrer: resolveOriginReferrer(sourceUrl),
      fromNavigation: true
    })
    const nextScreenId = findScreenTab()
    if (nextScreenId === undefined || nextScreenId === oldId) return false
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
    if (!wcAlive(wc) || child.view.getVisible() || wc.isLoadingMainFrame() || !isScreenKeepaliveUrl(id)) return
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
      if (closed || !child || !wcAlive(child.wc) || !isScreenKeepaliveUrl(id)) {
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
    // 中转页既不算接上，也不算断开
    if (!screenPreloadIds.has(id) || closed || inTransit(id, url)) return
    const attached = isAttachedScreenFlowUrl(id, url)
    if (attached && !screenTabs.has(id)) {
      screenTabs.set(id, { painting: false })
      emitScreenPage(wc, true, url)
    } else if (attached && screenTabs.has(id)) {
      // 同标签内切换路径或从登录页回到商家大屏时同步刷新主进程元信息
      emitScreenPage(wc, true, url)
    } else if (!attached && screenTabs.has(id)) {
      stopScreenKeepalive(id)
      screenTabs.delete(id)
      emitScreenPage(wc, false)
    }
    syncScreenKeepalive()
  }
  // 原生隐藏后 Chromium 仍会把长期未合成的页面降到约 1 帧/秒。
  // 只让合成器绘制左上角 1 个逻辑像素，结果直接丢弃，不显示页面、不阻止休眠。
  let paintTimer: ReturnType<typeof setInterval> | undefined
  let painting = false
  let paintingSince = 0
  async function paintHiddenPage() {
    // 截图可能一直不返回。超过 2 秒就不等了，不然后面的全被它堵住，页面就停在那里（RD-0026）
    if ((painting && Date.now() - paintingSince < 2_000) || closed || home.isDestroyed() || page.getVisible() || home.isLoadingMainFrame() || !isHome(home.getURL())) return
    painting = true
    paintingSince = Date.now()
    try {
      await home.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true, stayAwake: false })
    } catch {
      // 导航或关闭时渲染表面可能消失。实际帧心跳仍由页面报告。
    } finally {
      painting = false
    }
  }
  /** 藏着的原页停止刷新了：要求整页重画，马上再截一次。不显示出来，也不改大小 */
  function wakeHome(): void {
    if (closed || home.isDestroyed() || page.getVisible()) return
    painting = false
    home.invalidate()
    void paintHiddenPage()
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
    active = id
    notice = ''
    notify()
    return syncVisibility()
  }
  async function remove(id: number, by: 'user' | 'other' = 'other') {
    const child = children.get(id)
    if (!child || closed) return
    const isScreen = screenPreloadIds.has(id)
    if (active === id) {
      const ids = [...children.keys()]
      // 大屏没了先回浏览副本，和“收至后台”一样：原页一露出来，软件就不点了
      const at = ids.indexOf(id)
      // 关别的标签时不把后台的大屏顶到前台：一到前台软件就不切屏，商品榜或下单提示会停
      const left = ids.slice(0, at).reverse().find((other) => !screenPreloadIds.has(other))
      const previous = isScreen && browse ? browse : left ?? (browse && browse !== id ? browse : ids[at - 1])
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
    failedScreenTabIds.delete(id)
    clearWarm(id)
    screenLoads.delete(id)
    switching.delete(id)
    // 跳到登录页的大屏早就报过断开了；运营点“×”还要再报，上层靠它知道这一场不再自己打开
    if (wasScreen || (isScreen && by === 'user')) emitScreenPage(child.wc, false, undefined, by)
    isolatedShopTabIds.delete(id)
    root.removeChildView(child.view)
    notify()
    if (wcAlive(child.wc)) child.wc.close()
  }
  function load(view: WebContentsView, url: string, referrer?: string) {
    if (!allowed(url)) return warn('已拦截不受信任的链接')
    const wc = view.webContents
    if (!wcAlive(wc)) return
    const loadPromise = referrer ? wc.loadURL(url, { httpReferrer: referrer }) : wc.loadURL(url)
    void loadPromise.catch((error: unknown) => {
      // 大屏入口落地前页面会自己再跳一次，前一次载入就报“已中止”，不是打不开
      if (screenPreloadIds.has(wc.id) && (error as { code?: unknown } | undefined)?.code === 'ERR_ABORTED') return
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
  function open(
    url: string,
    duplicate = false,
    openOpts?: {
      inheritIsolatedShop?: boolean
      explicitVariant?: boolean
      referrer?: string
      fromNavigation?: boolean
      background?: boolean
      /** 带场次号打开大屏：入口网址也按大屏标签建，整条跳转留在这一个标签里 */
      screenRoom?: string
    }
  ) {
    if (!allowed(url)) return warn('已拦截不受信任的链接')
    if (duplicate) {
      if (!canBrowse() || active || restoring || !shown || browse || url !== home.getURL()) return
    } else if (isHome(url)) return browse ? select(browse) : returnHome()
    const parsedTarget = new URL(url)
    const href = parsedTarget.href
    const isShopEntry =
      !duplicate &&
      !mock &&
      isShopCompassEntryUrl(href) &&
      (Boolean(openOpts?.explicitVariant) ||
        (findScreenTab() === undefined && parsedTarget.pathname.startsWith('/shop/live-list')))
    const isScreen = !duplicate && (isLiveScreenUrl(href, mock) || isShopEntry || openOpts?.screenRoom !== undefined)
    const isBackgroundScreen = isScreen && openOpts?.background === true
    const { targetSession, isolatedShop } = duplicate
      ? { targetSession: home.session, isolatedShop: false }
      : resolveSessionForUrl(href, openOpts?.inheritIsolatedShop)
    let swapOutScreenId: number | undefined
    // 真实罗盘直播大屏按入口全局去重为单标签（避免不同 query 参数开出多个“直播大屏-专业版”）；
    // 商家大屏与达人版分别运行在独立/共享会话，跨视角切换时自动原地替换为目标会话的单标签。
    if (isScreen && !mock) {
      const existingId = findScreenTab()
      if (existingId !== undefined) {
        const existing = children.get(existingId)!
        const existingWc = existing.wc
        if (existingWc.session === targetSession) {
          if (!isBackgroundScreen) select(existingId)
          try {
            const currentHref = existingWc.getURL() || existing.initial
            const cur = new URL(currentHref)
            const next = new URL(href)
            const curIsScreen = isLiveScreenUrl(currentHref, mock)
            const prevLoadFailed = failedScreenTabIds.has(existingId)
            // 仅当以下场景才重新导航，避免日常点「查看大屏」重置「商品」页或冲掉登录二维码：
            // 1) 上次主帧加载失败（空白错页）→ 自动重载恢复；
            // 2) 新地址带不同子路径或非空 query（如罗盘/百应带入 live_room_id）；
            // 3) 用户停在无参裸商家大屏 /screen/live/shop 时点「商家罗盘」→ 回到 /shop/live-list 选场；
            // 4) 从罗盘/百应页主动跳转进入裸地址大屏，且当前大屏也停在无参裸地址（可能首次空白）→ 带源站 Referer 重载；
            // 5) 原大屏标签停在罗盘非登录页（如 /shop/live-list）时点进大屏或切回直播列表；
            // 6) 软件还在中转的路上，运营自己已经点开了带场次的大屏 → 直接用运营这个网址。
            // 已经是同一场就不动，免得把“商品”页冲掉。
            const shouldNavigate = inTransit(existingId, currentHref)
              ? prevLoadFailed || screenRoomOf(href) !== undefined
              : prevLoadFailed
                ? !isLogin(cur)
                : sameLiveScreen(currentHref, href)
                  ? false
                  : curIsScreen
                    ? isShopEntry
                      ? cur.search === ''
                      : href !== currentHref
                        ? next.pathname !== cur.pathname || (next.search !== '' && next.search !== cur.search)
                        : Boolean(openOpts?.fromNavigation) && cur.search === ''
                    : !isLogin(cur) && (isLiveScreenUrl(href, mock) || (isShopEntry && next.pathname !== cur.pathname))
            if (shouldNavigate) {
              failedScreenTabIds.delete(existingId)
              load(existing.view, href, openOpts?.referrer)
            }
          } catch {
            // 忽略异常 URL，保留已打开的大屏标签
          }
          if (isBackgroundScreen) {
            syncScreenKeepalive()
            syncScreenVisibilityMeta()
          }
          return
        }
        // 会话不同（例如从共享会话达人版切到独立会话商家大屏，或反向切换）：建新会话标签并平滑关闭旧大屏标签
        swapOutScreenId = existingId
      }
    }
    // 入口网址不比：运营自己点开、正在跳转的普通标签也是这个网址，切过去会抢前台
    if (!duplicate && openOpts?.screenRoom === undefined) for (const [id, {wc, initial}] of children) {
      if (wcAlive(wc) && wc.session === targetSession && (wc.getURL() || initial) === href) {
        if (isBackgroundScreen && screenPreloadIds.has(id)) {
          syncScreenKeepalive()
          syncScreenVisibilityMeta()
          return
        }
        return select(id)
      }
    }
    if (children.size >= 10 && swapOutScreenId === undefined) return warn('已打开 10 个业务页，请先关闭不用的标签')
    // 普通业务页共享百应会话；罗盘商家大屏使用独立持久化会话（persist:compass-shop-*）隔离达人 Cookie；
    // 直播大屏挂载纯只读 screen.js 并禁止后台节流；直播浏览副本另有身份核对和人工接管信号。
    const view = new WebContentsView({ webPreferences: {
      session: targetSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
      ...(duplicate ? {
        preload: join(__dirname, '../preload/page.js'),
        additionalArguments: ['--wzk-browse-only']
      } : isScreen ? {
        preload: join(__dirname, '../preload/screen.js'),
        backgroundThrottling: false,
        // 后台换场次、切“数据 / 商品”时不抢运营正在打字的焦点
        focusOnNavigation: false
      } : {})
    } })
    view.setBackgroundColor('#19212b')
    const wc = view.webContents
    const id = wc.id
    children.set(id, {view, wc, initial:href})
    if (isolatedShop) isolatedShopTabIds.add(id)
    if (isScreen) view.setBounds(effectiveBounds())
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
      screenLoads.set(id, { target: openOpts?.screenRoom })
    }
    if (duplicate) {
      // 工作页隐藏前让执行方同步锁停，直到同场检查通过。watch 先注册以保证 dom-ready 时序优先于 browseGuard。
      home.emit('wzk-browse-page', wc)
    }
    wc.once('destroyed', () => remove(id))
    wc.once('render-process-gone', () => { remove(id); warn('业务页已意外关闭') })
    if (isBackgroundScreen) {
      notify()
      syncScreenKeepalive()
      syncScreenVisibilityMeta()
      if (openOpts?.screenRoom !== undefined) warmScreen(id)
    } else {
      select(id)
      if (isScreen) syncScreenVisibilityMeta()
    }
    load(view, href, openOpts?.referrer)
    if (swapOutScreenId !== undefined) void remove(swapOutScreenId)
  }
  function watch(view: WebContentsView) {
    const wc = view.webContents
    wc.setWindowOpenHandler(({url, postBody}) => {
      if (isExternalProtocol(url)) return {action:'deny'}
      // 后台大屏没人点得到，它自己要开的窗口一律不开，免得抢走运营正在看的页面
      if (screenPreloadIds.has(wc.id) && isScreenBackground(wc.id)) return {action:'deny'}
      if (postBody || !allowed(url)) warn('已拦截无法安全打开的弹窗')
      else {
        open(url, false, {
          inheritIsolatedShop: isolatedShopTabIds.has(wc.id),
          referrer: resolveOriginReferrer(wc.getURL()),
          fromNavigation: true
        })
      }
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
        if (screenPreloadIds.has(wc.id) && isScreenBackground(wc.id)) return
        if (browse) select(browse)
        else returnHome()
      } else if (view === page && allowed(wc.getURL()) && !isLogin(new URL(wc.getURL())) && !isHome(url) && !isLogin(new URL(url))) {
        event.preventDefault()
        open(url, false, { referrer: resolveOriginReferrer(wc.getURL()), fromNavigation: true })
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
    /** 换了一页。开始跳转不算：可能被拦下、变成下载，页面还是原来那一页 */
    const resetLoads = () => {
      const loads = screenLoads.get(wc.id)
      if (loads) loads.domAt = loads.loadedAt = undefined
    }
    const markBrowseDocReady = () => {
      if (closed || !browse || wc.id !== browse || wc.isDestroyed()) return
      browseDocReady = true
      if (status === 'paused' && lastBrowseStatus !== 'paused') {
        status = resolveBrowseStatus(wc, lastBrowseStatus)
      }
      notify()
    }
    wc.on('dom-ready', () => {
      markBrowseDocReady()
      const loads = screenLoads.get(wc.id)
      if (loads && !failedScreenTabIds.has(wc.id)) loads.domAt = Date.now()
    })
    wc.on('did-finish-load', () => {
      markBrowseDocReady()
      if (screenPreloadIds.has(wc.id)) {
        // 打不开时换上的错误页也会报 dom-ready 和“载入完成”，不能当成载好了、接上了
        const failed = failedScreenTabIds.has(wc.id)
        const settledUrl = wc.getURL()
        if (settledUrl && !(failed && isAttachedScreenFlowUrl(wc.id, settledUrl))) updateScreenTabStatus(wc, settledUrl)
        const loads = screenLoads.get(wc.id)
        // 同一页的载入时间定了就不再变，别处靠它变没变认出整页重载
        if (loads && !failed) loads.loadedAt = screenLoadedAt(wc.id) ?? Date.now()
        const warm = warming.get(wc.id)
        if (warm && isLiveScreenUrl(settledUrl, mock)) warm.settle ??= setTimeout(() => coolScreen(wc.id), WARM.settleMs)
      }
    })
    wc.on('page-title-updated', notify)
    wc.on('did-navigate', (_, url) => {
      if (wc === home) {
        if (allowed(url) && route(new URL(url)) === startRoute) homeQuery = new URL(url).search
        queryReady()
      }
      failedScreenTabIds.delete(wc.id)
      resetLoads()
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
    wc.on('did-fail-load', (_event, code, _desc, _url, isMainFrame) => {
      if (wc === home && isMainFrame !== false) queryReady()
      if (screenPreloadIds.has(wc.id) && isMainFrame !== false && code !== -3 && !switching.has(wc.id)) {
        failedScreenTabIds.add(wc.id)
        resetLoads()
      }
      notify()
    })
    // 商家罗盘 /shop/live-list 纯只读自动跟随进入直播大屏（由 screen.js 扫到合法大屏链接后触发，不点击任何按钮，不抢占前台焦点，RD-0082）
    wc.ipc.on('wzk-screen:auto-follow', (event, targetUrl) => {
      if (
        closed ||
        mock ||
        event.senderFrame !== wc.mainFrame ||
        typeof targetUrl !== 'string' ||
        !screenPreloadIds.has(wc.id) ||
        !isolatedShopTabIds.has(wc.id)
      ) {
        return
      }
      const currentHref = wc.getURL() || children.get(wc.id)?.initial || ''
      if (!isShopLiveListUrl(currentHref)) return
      if (!isLiveScreenUrl(targetUrl, false) || detectLiveScreenVariant(targetUrl) !== 'shop') return
      failedScreenTabIds.delete(wc.id)
      load(view, targetUrl, resolveOriginReferrer(currentHref))
    })
  }
  watch(page)
  home.ipc.on('tabs:link', (event, url) => {
    if (closed || event.senderFrame !== home.mainFrame || typeof url !== 'string' || !allowed(home.getURL())) return
    open(url, false, { referrer: resolveOriginReferrer(home.getURL()), fromNavigation: true })
  })
  ui.setWindowOpenHandler(() => ({action:'deny'}))
  ui.on('will-navigate', event => event.preventDefault())
  ui.on('did-finish-load', notify)
  ui.ipc.on('tabs:command', (event, action, id) => {
    if (closed || event.senderFrame !== ui.mainFrame || !Number.isInteger(id)) return
    if (action === 'browse') return open(home.getURL(), true)
    if (action === 'close') return remove(id, 'user')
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
      if (child) emitScreenPage(child.wc, false)
    }
    for (const id of [...warming.keys()]) clearWarm(id)
    screenLoads.clear()
    switching.clear()
    screenTabs.clear()
    screenPreloadIds.clear()
    failedScreenTabIds.clear()
    isolatedShopTabIds.clear()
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
      if (status === 'checking') reason = 'browseChecking'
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
        if (status === 'paused') return { ok: true, message: '已切到浏览页，当前同场核验已暂停，请关闭浏览页或返回原页核对' }
        return { ok: true }
      }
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
  /** 只把原页调到前面，不替运营跳转：停在登录页、验证页时要让他看到那一页 */
  function showHome(): void {
    if (closed || home.isDestroyed()) return
    void select(0)
  }
  function setLiveRoom(roomId: string | undefined): void {
    liveRoom = roomId || undefined
  }
  /** 带场次号打开大屏：已经是同一场就只切前后台，裸网址或别的场次在原标签改载 */
  function openRoomScreen(room: string, options: OpenLiveScreenInternalOptions): EnterBrowseResult {
    const via = options.via ?? 'entry'
    const background = options.background === true
    const mockScreen = `${mockUrl('screen.html')}?real=1&live_room_id=${encodeURIComponent(room)}`
    const href = mock ? mockScreen + (via === 'direct' ? '#product' : '') : talentScreenUrl(room, via)
    const landing = mock ? mockScreen : talentScreenUrl(room, 'direct')
    const referrer = mock ? undefined : BUYIN_REFERRER
    const id = findScreenTab() ?? findStrayScreenTab()
    const existing = id === undefined ? undefined : children.get(id)
    if (id === undefined || !existing || existing.wc.session !== home.session) {
      open(href, false, { explicitVariant: true, background, screenRoom: room, referrer })
      return findScreenTab() !== undefined ? { ok: true } : { ok: false, message: notice || '暂时无法打开直播大屏，请检查顶部提示' }
    }
    const front = !isScreenBackground(id)
    // 运营正看着的大屏，后台重试不去动它
    if (background && front) return { ok: true }
    const current = tabUrl(id)
    const transit = inTransit(id, current)
    const same = transit ? screenLoads.get(id)?.target === room : sameLiveScreen(current, landing)
    // 运营正在这个标签里登录，别把扫码页冲掉
    const signingIn = front && !transit && isLogin(new URL(current))
    if (!background) select(id)
    const failed = failedScreenTabIds.has(id)
    if (options.force === true || (!signingIn && (!same || failed))) {
      failedScreenTabIds.delete(id)
      const loads = screenLoads.get(id)
      if (loads) loads.target = room
      if (background) warmScreen(id)
      const { wc } = existing
      const shownUrl = wc.navigationHistory.getAllEntries()[wc.navigationHistory.getActiveIndex()]?.url ?? ''
      // 和现在这一页只差锚点时，loadURL 只在页内跳一下，页面并没有重来
      if (!failed && shownUrl.split('#')[0] === href.split('#')[0]) wc.reload()
      else load(existing.view, href, referrer)
    }
    return { ok: true }
  }
  function openLiveScreen(variant?: LiveScreenVariant, openOptions?: OpenLiveScreenInternalOptions): EnterBrowseResult {
    if (closed || home.isDestroyed()) return { ok: false, message: '百应页面尚未就绪' }
    if (openOptions?.hide === true) {
      const existingId = findScreenTab()
      if (existingId === undefined) return { ok: true }
      if (active === existingId) {
        const fallbackTab = browse && children.has(browse) ? browse : 0
        select(fallbackTab)
      } else {
        syncScreenKeepalive()
        syncScreenVisibilityMeta()
      }
      return { ok: true }
    }
    const background = openOptions?.background === true
    // 假页面默认仍是不认场次的旧样子；WZK_MOCK_SCREEN=real 时照真实大屏，不带场次就是空的
    const realMock = mock && process.env['WZK_MOCK_SCREEN'] === 'real'
    if (liveRoom !== undefined && variant !== 'shop' && (!mock || realMock)) {
      const openId = findScreenTab()
      // 没指定哪一版、商家版正开着：照旧只是切过去看
      if (variant === 'talent' || openId === undefined || !isShopScreen(openId)) return openRoomScreen(liveRoom, openOptions ?? {})
    }
    if (mock) {
      const existingId = findScreenTab()
      if (existingId !== undefined) {
        if (!background) select(existingId)
        if (failedScreenTabIds.has(existingId)) {
          failedScreenTabIds.delete(existingId)
          const existing = children.get(existingId)!
          load(existing.view, existing.wc.getURL() || existing.initial)
        }
        if (background) {
          syncScreenKeepalive()
          syncScreenVisibilityMeta()
        }
        return { ok: true }
      }
      open(mockUrl('screen.html') + (realMock ? '?real=1' : ''), false, { background })
      return findScreenTab() !== undefined ? { ok: true } : { ok: false, message: notice || '暂时无法打开直播大屏，请检查顶部提示' }
    }
    if (variant === 'shop' || variant === 'talent') {
      const target = variant === 'shop' ? liveScreenShopEntryUrl : liveScreenTalentUrl
      open(target, false, { explicitVariant: true, background })
      return findScreenTab() !== undefined ? { ok: true } : { ok: false, message: notice || '暂时无法打开直播大屏，请检查顶部提示' }
    }
    const existingId = findScreenTab()
    if (existingId !== undefined) {
      if (!background) select(existingId)
      if (failedScreenTabIds.has(existingId)) {
        const existing = children.get(existingId)!
        const currentHref = existing.wc.getURL() || existing.initial
        let onLogin = false
        try { onLogin = !inTransit(existingId, currentHref) && isLogin(new URL(currentHref)) } catch { onLogin = false }
        if (!onLogin) {
          failedScreenTabIds.delete(existingId)
          load(existing.view, currentHref)
        }
      }
      if (background) {
        syncScreenKeepalive()
        syncScreenVisibilityMeta()
      }
      return { ok: true }
    }
    open(liveScreenUrl, false, { background })
    if (findScreenTab() !== undefined) return { ok: true }
    return { ok: false, message: notice || '暂时无法打开直播大屏，请检查顶部提示' }
  }
  function hideLiveScreen(): EnterBrowseResult {
    return openLiveScreen(undefined, { hide: true })
  }
  function hasLiveScreen(): boolean {
    if (closed || home.isDestroyed()) return false
    return findScreenTab() !== undefined
  }
  function isScreenPage(id: number): boolean {
    return screenPreloadIds.has(id)
  }
  const screenLoadedAt = (id: number): number | undefined => {
    const { domAt, loadedAt } = screenLoads.get(id) ?? {}
    return loadedAt ?? (domAt !== undefined && Date.now() - domAt >= SCREEN_READY_MS ? domAt : undefined)
  }
  function getLiveScreenInfo(): ScreenTabInfo {
    const id = closed || home.isDestroyed() ? undefined : findScreenTab() ?? findStrayScreenTab()
    if (id === undefined) return { open: false, background: true, failed: false }
    const url = tabUrl(id)
    const landed = isLiveScreenUrl(url, mock)
    const transit = !landed && inTransit(id, url)
    const loadedAt = landed ? screenLoadedAt(id) : undefined
    return {
      open: true,
      stage: landed ? 'landed' : transit ? 'transit' : 'elsewhere',
      ...(!landed && !transit && isLogin(new URL(url)) ? { login: true } : {}),
      roomId: landed ? screenRoomOf(url) : transit ? screenLoads.get(id)?.target : undefined,
      section: landed ? screenSectionOf(url) : undefined,
      background: isScreenBackground(id),
      failed: failedScreenTabIds.has(id),
      loadedAt
    }
  }
  /** 收在后台的大屏切“数据 / 商品”：只换网址锚点，不点击。前台不切，运营想看哪屏看哪屏 */
  function gotoScreenSection(section: ScreenSection): boolean {
    if (closed || home.isDestroyed()) return false
    const id = findScreenTab()
    if (id === undefined || !isScreenBackground(id) || failedScreenTabIds.has(id) || screenLoadedAt(id) === undefined) return false
    const { wc } = children.get(id)!
    // 正在换页时切锚点，会把换页打断
    if (wc.isWaitingForResponse()) return false
    const url = tabUrl(id)
    const target = withScreenSection(url, section)
    if (target === undefined) return false
    if (screenSectionOf(url) === section) return true
    switching.add(id)
    void wc.loadURL(target).catch(() => {}).finally(() => switching.delete(id))
    return true
  }
  return {
    ui, current, enterBrowse, closeBrowse, getBrowseState, showHome, wakeHome, openLiveScreen, hideLiveScreen, hasLiveScreen,
    setLiveRoom, getLiveScreenInfo, gotoScreenSection, isScreenPage,
    layout(rect: Rectangle, visible: boolean) {
      if (shown !== visible) selection++
      shown = visible
      bar.setVisible(shown)
      arrange(rect)
      notify()
      syncVisibility()
    }
  }
}
