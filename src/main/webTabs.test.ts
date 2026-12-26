import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TabState } from '../shared/webTabs'

const hoisted = await vi.hoisted(async () => {
  const { EventEmitter: EE } = await import('node:events')
  let nextWcId = 100
  const createdViews: FakeWebContentsView[] = []

  class FakeWebContents extends EE {
    readonly id: number
    readonly ipc = new EE()
    readonly mainFrame = { frameId: 1 }
    session: { id: string }
    private currentUrl = ''
    private title = ''
    private loading = false
    private destroyed = false
    private entries: Array<{ url: string }> = []
    private activeIdx = -1
    readonly sent: Array<{ channel: string; payload: unknown }> = []

    readonly navigationHistory = {
      canGoBack: () => this.activeIdx > 0,
      canGoForward: () => this.activeIdx >= 0 && this.activeIdx < this.entries.length - 1,
      getAllEntries: () => this.entries.slice(),
      getActiveIndex: () => this.activeIdx,
      goToIndex: (index: number) => {
        if (index < 0 || index >= this.entries.length) return
        this.activeIdx = index
        this.currentUrl = this.entries[index]!.url
        this.emit('did-navigate-in-page', {}, this.currentUrl, true)
      },
      goBack: () => {
        if (this.activeIdx > 0) this.navigationHistory.goToIndex(this.activeIdx - 1)
      },
      goForward: () => {
        if (this.activeIdx < this.entries.length - 1) this.navigationHistory.goToIndex(this.activeIdx + 1)
      }
    }

    constructor(session = { id: 'shop-1' }) {
      super()
      this.id = nextWcId++
      this.session = session
    }

    getURL = () => this.currentUrl
    setURL = (url: string) => {
      this.currentUrl = url
      this.entries.push({ url })
      this.activeIdx = this.entries.length - 1
    }
    getTitle = () => this.title
    setTitle = (t: string) => { this.title = t }
    isLoadingMainFrame = () => this.loading
    setLoading = (v: boolean) => { this.loading = v }
    isDestroyed = () => this.destroyed
    close = () => {
      if (this.destroyed) return
      this.destroyed = true
      this.emit('destroyed')
    }
    send = (channel: string, payload: unknown) => {
      this.sent.push({ channel, payload })
    }
    loadURL = vi.fn(async (url: string) => {
      this.setURL(url)
    })
    reload = vi.fn()
    setWindowOpenHandler = vi.fn()
    capturePage = vi.fn(async () => ({}))
  }

  class FakeWebContentsView {
    readonly webContents: FakeWebContents
    private visible = true
    private bounds = { x: 0, y: 0, width: 1000, height: 700 }
    readonly options: Record<string, unknown>

    constructor(options: Record<string, unknown> = {}) {
      this.options = options
      const webPrefs = (options['webPreferences'] as { session?: { id: string } } | undefined)
      this.webContents = new FakeWebContents(webPrefs?.session)
      createdViews.push(this)
    }

    setBackgroundColor = vi.fn()
    setBounds = vi.fn((r: { x: number; y: number; width: number; height: number }) => { this.bounds = r })
    getBounds = () => this.bounds
    setVisible = vi.fn((v: boolean) => { this.visible = v })
    getVisible = () => this.visible
  }

  return {
    FakeWebContents,
    FakeWebContentsView,
    createdViews,
    partitionSessions: new Map<string, { id: string }>(),
    resetIds: () => { nextWcId = 100; createdViews.length = 0 }
  }
})

type FakeWebContents = InstanceType<typeof hoisted.FakeWebContents>
type FakeWebContentsView = InstanceType<typeof hoisted.FakeWebContentsView>

vi.mock('electron', () => ({
  WebContentsView: hoisted.FakeWebContentsView,
  session: {
    fromPartition: vi.fn((partition: string) => {
      let ses = hoisted.partitionSessions.get(partition)
      if (!ses) {
        ses = { id: partition }
        hoisted.partitionSessions.set(partition, ses)
      }
      return ses
    })
  }
}))

import {
  detectLiveScreenVariant,
  installWebTabs,
  isExternalProtocol,
  isIsolatedShopFlowUrl,
  isLiveScreenUrl,
  isShopCompassEntryUrl,
  isShopLiveListUrl,
  liveScreenShopEntryUrl,
  liveScreenShopUrl,
  liveScreenTalentUrl,
  liveScreenUrl,
  liveUrl,
  type ScreenPageEventMeta
} from './webTabs'

function createHost(startUrl = liveUrl, mock = false) {
  const host = Object.assign(new EventEmitter(), {
    contentView: {
      children: [] as FakeWebContentsView[],
      addChildView(view: FakeWebContentsView) {
        if (!this.children.includes(view)) this.children.push(view)
      },
      removeChildView(view: FakeWebContentsView) {
        const idx = this.children.indexOf(view)
        if (idx >= 0) this.children.splice(idx, 1)
      }
    }
  })
  const page = new hoisted.FakeWebContentsView()
  page.webContents.setURL(startUrl)
  host.contentView.addChildView(page)
  const tabs = installWebTabs(host as never, page as never, startUrl, mock)
  tabs.layout({ x: 0, y: 0, width: 1200, height: 800 }, true)
  const ui = tabs.ui as unknown as FakeWebContents
  const lastTabState = (): TabState =>
    [...ui.sent].reverse().find((m) => m.channel === 'tabs:state')?.payload as TabState
  return { host, page, home: page.webContents, tabs, ui, lastTabState }
}

describe('webTabs：SPA 参数同步、导航中止自动恢复与 enterBrowse/getBrowseState', () => {
  beforeEach(() => {
    hoisted.resetIds()
  })

  it('SPA did-navigate-in-page 更新 ?query 和普通锚点时保留 isHome=true 与 canBrowse=true，推入 #/screen 或 #!/screen 置 away=true', () => {
    const { home, tabs, lastTabState } = createHost()
    home.emit('wzk-browse-ready', true)
    expect(lastTabState().canBrowse).toBe(true)
    expect(lastTabState().away).toBe(false)

    // 真实百应开播时通过 history.replaceState 更新查询参数与普通锚点
    const nextUrl = `${liveUrl}?room_id=7654321&token=SECRET_TOKEN#top`
    home.setURL(nextUrl)
    home.emit('did-navigate-in-page', {}, nextUrl, true)

    expect(lastTabState().canBrowse).toBe(true)
    expect(lastTabState().away).toBe(false)
    const st1 = tabs.getBrowseState()
    expect(st1).toMatchObject({ isHome: true, away: false, canBrowse: true, available: true })
    // 严格脱敏：绝不泄漏 URL、query 或 token
    expect(JSON.stringify(st1)).not.toContain('SECRET_TOKEN')
    expect(JSON.stringify(st1)).not.toContain('7654321')
    expect(JSON.stringify(st1)).not.toContain('buyin.jinritemai.com')

    // SPA 切到 #/screen 子路由必须置 away=true、canBrowse=false（保持 28-web-tabs 语义）
    const screenUrl = `${liveUrl}?room_id=7654321#/screen`
    home.setURL(screenUrl)
    home.emit('did-navigate-in-page', {}, screenUrl, true)
    expect(lastTabState().away).toBe(true)
    expect(lastTabState().canBrowse).toBe(false)
    expect(tabs.getBrowseState()).toMatchObject({ isHome: false, away: true, canBrowse: false, reason: 'awayFromLiveConsole' })

    // SPA 切到 #!/screen 同样必须置 away=true、canBrowse=false
    const hashBangUrl = `${liveUrl}?room_id=7654321#!/screen`
    home.setURL(hashBangUrl)
    home.emit('did-navigate-in-page', {}, hashBangUrl, true)
    expect(lastTabState().away).toBe(true)
    expect(lastTabState().canBrowse).toBe(false)

    // 历史回到原中控台页面：恢复 isHome=true、canBrowse=true
    home.setURL(nextUrl)
    home.emit('did-navigate-in-page', {}, nextUrl, true)
    expect(lastTabState().away).toBe(false)
    expect(lastTabState().canBrowse).toBe(true)
  })

  it('did-start-navigation 置 available=false 后，在 did-stop-loading / did-fail-load 时通过 wzk-browse-query-ready 自动恢复不锁死', () => {
    const { home, tabs, lastTabState } = createHost()
    let guardLive = true
    const queryCount = vi.fn(() => {
      home.emit('wzk-browse-ready', guardLive)
    })
    home.on('wzk-browse-query-ready', queryCount)
    home.emit('wzk-browse-ready', true)
    expect(lastTabState().canBrowse).toBe(true)

    // 主帧开始导航：加载期间保护性隐藏后台运行入口
    home.setLoading(true)
    home.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: liveUrl })
    expect(tabs.getBrowseState()).toMatchObject({ available: false, loading: true, canBrowse: false, reason: 'loading' })
    expect(lastTabState().canBrowse).toBe(false)

    // 导航中止或加载停止，并未触发新的 live 边沿：did-stop-loading 主动发射 wzk-browse-query-ready 立即恢复
    home.setLoading(false)
    home.emit('did-stop-loading')
    expect(queryCount).toHaveBeenCalledTimes(1)
    expect(tabs.getBrowseState()).toMatchObject({ available: true, loading: false, canBrowse: true })
    expect(lastTabState().canBrowse).toBe(true)

    // 再次模拟主帧失败回退：did-fail-load 同样主动恢复
    home.setLoading(true)
    home.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: liveUrl })
    expect(tabs.getBrowseState().available).toBe(false)
    home.setLoading(false)
    home.emit('did-fail-load', {}, -3, 'ERR_ABORTED', liveUrl, true)
    expect(queryCount).toHaveBeenCalledTimes(2)
    expect(tabs.getBrowseState().available).toBe(true)
    expect(lastTabState().canBrowse).toBe(true)

    // 若真实状态已下播，查询回复 false 不会误放行
    guardLive = false
    home.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: liveUrl })
    home.emit('did-stop-loading')
    expect(tabs.getBrowseState()).toMatchObject({ available: false, canBrowse: false, reason: 'notLive' })
  })

  it('enterBrowse 覆盖不可开启、新建浏览副本、复用已有副本、待确认/就绪/暂停及窗口关闭全分支', () => {
    const { host, page, home, tabs, lastTabState } = createHost()
    const attachedCopies: Array<FakeWebContents | null> = []
    home.on('wzk-browse-page', (wc: FakeWebContents | null) => attachedCopies.push(wc))

    // 1. 尚未开播（available=false）
    expect(tabs.enterBrowse()).toEqual({
      ok: false,
      message: '当前未在直播中控台或尚未开播，开播后可开启后台运行'
    })

    // 2. 加载中
    home.setLoading(true)
    expect(tabs.enterBrowse()).toEqual({
      ok: false,
      message: '百应页面正在加载中，请等加载完成后再开启后台运行'
    })
    home.setLoading(false)

    // 3. 主窗切到其他面板（shown=false）
    home.emit('wzk-browse-ready', true)
    tabs.layout({ x: 0, y: 0, width: 1200, height: 800 }, false)
    expect(tabs.enterBrowse()).toEqual({
      ok: false,
      message: '请先切回“直播控制”或“百应”页面再开启后台运行'
    })
    tabs.layout({ x: 0, y: 0, width: 1200, height: 800 }, true)

    // 4. 离开中控台（#/screen）
    const screenUrl = `${liveUrl}#/screen`
    home.setURL(screenUrl)
    home.emit('did-navigate-in-page', {}, screenUrl, true)
    expect(tabs.enterBrowse()).toEqual({
      ok: false,
      message: '当前未在直播中控台页面，请先返回直播中控台后再开启后台运行'
    })
    home.setURL(liveUrl)
    home.emit('did-navigate-in-page', {}, liveUrl, true)

    // 5. 条件满足：一键新建浏览副本，隐藏原页并通知 browseGuard（绝不跳过同场核验）
    expect(tabs.enterBrowse()).toEqual({ ok: true })
    expect(attachedCopies).toHaveLength(1)
    const copy = attachedCopies[0]!
    expect(copy).toBeTruthy()
    expect(page.getVisible()).toBe(false)
    expect(tabs.getBrowseState()).toMatchObject({ hasBrowse: true, status: 'checking', active: copy.id })

    // 6. 已在浏览页且待确认同场：提示点左侧顶部“确认同一场”
    home.emit('wzk-browse-status', copy, 'confirmable')
    expect(tabs.enterBrowse()).toEqual({ ok: true, message: '请在左侧顶部点“确认同一场”' })

    // 7. 用户切回原页（active=0）后再点一键开启：直接切回已有浏览副本
    const ui = tabs.ui as unknown as FakeWebContents
    ui.ipc.emit('tabs:command', { senderFrame: ui.mainFrame }, 'select', 0)
    expect(tabs.getBrowseState().active).toBe(0)
    expect(page.getVisible()).toBe(true)
    expect(tabs.enterBrowse()).toEqual({ ok: true, message: '已切到浏览页，请在左侧顶部点“确认同一场”' })
    expect(tabs.getBrowseState().active).toBe(copy.id)
    expect(page.getVisible()).toBe(false)

    // 8. 确认同场后进入 ready
    home.emit('wzk-browse-status', copy, 'ready')
    expect(lastTabState().status).toBe('ready')
    expect(tabs.enterBrowse()).toEqual({ ok: true })

    // 9. 同场冲突暂停：返回明确失败原因
    home.emit('wzk-browse-status', copy, 'paused')
    expect(tabs.enterBrowse()).toEqual({
      ok: false,
      message: '浏览页同场核验已暂停，请关闭浏览页或返回原页核对后再开启'
    })

    // 10. 窗口关闭后返回未就绪且脱敏
    host.emit('closed')
    expect(tabs.enterBrowse()).toEqual({ ok: false, message: '百应页面尚未就绪' })
    expect(tabs.getBrowseState()).toMatchObject({ shown: false, canBrowse: false, hasBrowse: false, reason: 'pageUnavailable' })
  })

  it('在普通业务标签上调用 enterBrowse 时先切回原页再打开浏览副本（异步恢复等待时不并发竞态）', () => {
    const { home, tabs } = createHost()
    home.emit('wzk-browse-ready', true)
    // 打开一个普通业务标签页（非浏览副本）
    home.ipc.emit('tabs:link', { senderFrame: home.mainFrame }, 'https://buyin.jinritemai.com/dashboard/live/data')
    expect(tabs.getBrowseState().active).not.toBe(0)
    expect(tabs.getBrowseState().hasBrowse).toBe(false)

    // 注册异步恢复屏障：enterBrowse 应安全提示稍候而不并发新建副本
    let release!: () => void
    home.once('wzk-work-page-visibility', (visible: boolean, wait?: (p: Promise<void>) => void) => {
      if (visible && wait) wait(new Promise<void>((r) => { release = r }))
    })
    expect(tabs.enterBrowse()).toEqual({
      ok: false,
      message: '正在返回直播中控台，请稍候再点一次开启后台运行'
    })
    expect(tabs.getBrowseState().hasBrowse).toBe(false)

    // 恢复完成后再次调用 enterBrowse：正常创建浏览副本
    release()
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(tabs.enterBrowse()).toEqual({ ok: true })
        expect(tabs.getBrowseState().hasBrowse).toBe(true)
        resolve()
      }, 20)
    })
  })

  it('RD-0063：browseDocReady 与 copyBusy 在 dom-ready 后允许慢 CDN/直播流场景保持 confirmable 并响应确认/取消，且不放宽原页加载与跨文档重载护栏', () => {
    const { page, home, tabs, ui, lastTabState } = createHost()
    const attachedCopies: Array<FakeWebContents | null> = []
    const confirmedCopies: FakeWebContents[] = []
    home.on('wzk-browse-page', (wc: FakeWebContents | null) => attachedCopies.push(wc))
    home.on('wzk-browse-confirm', (wc: FakeWebContents) => confirmedCopies.push(wc))

    home.emit('wzk-browse-ready', true)
    expect(tabs.enterBrowse()).toEqual({ ok: true })
    const copy = attachedCopies[0]!
    expect(copy).toBeTruthy()

    // 1. 副本主框架仍在加载且尚未 dom-ready：copyBusy 为 true，拒绝 confirmable（安全降级为 paused）
    copy.setLoading(true)
    home.emit('wzk-browse-status', copy, 'confirmable')
    expect(lastTabState().status).toBe('paused')

    // 2. 触发 dom-ready 后，即使 copy.isLoadingMainFrame() 仍为 true（视频预览流/慢 CDN），允许进入 confirmable 且不吞掉「确认同一场」
    copy.emit('dom-ready')
    home.emit('wzk-browse-status', copy, 'confirmable')
    expect(lastTabState().status).toBe('confirmable')
    const promptId = lastTabState().prompt
    expect(promptId).toBeGreaterThan(0)

    // 原页加载中时仍必须严格拦截 confirm（不放宽 home.isLoadingMainFrame()）
    home.setLoading(true)
    ui.ipc.emit('tabs:command', { senderFrame: ui.mainFrame }, 'confirm', promptId)
    expect(confirmedCopies).toHaveLength(0)
    home.setLoading(false)

    // 原页未加载、副本 dom-ready 后（尽管 copy.isLoadingMainFrame() 仍为 true）：点击「确认同一场」正常透传
    ui.ipc.emit('tabs:command', { senderFrame: ui.mainFrame }, 'confirm', promptId)
    expect(confirmedCopies).toEqual([copy])
    home.emit('wzk-browse-status', copy, 'ready')
    expect(lastTabState().status).toBe('ready')

    // 3. 副本发生真正主框架跨文档导航：browseDocReady 重置为 false，copyBusy 恢复拦截
    copy.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: liveUrl })
    home.emit('wzk-browse-status', copy, 'confirmable')
    expect(lastTabState().status).toBe('paused')

    // 再次触发 did-stop-loading 后恢复就绪，并验证「取消」按钮同样不被吞掉
    copy.emit('did-stop-loading')
    home.emit('wzk-browse-status', copy, 'confirmable')
    expect(lastTabState().status).toBe('confirmable')
    const cancelPrompt = lastTabState().prompt
    ui.ipc.emit('tabs:command', { senderFrame: ui.mainFrame }, 'cancel', cancelPrompt)
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(tabs.getBrowseState().hasBrowse).toBe(false)
        expect(tabs.getBrowseState().active).toBe(0)
        expect(page.getVisible()).toBe(true)
        expect(attachedCopies.at(-1)).toBeNull()
        resolve()
      }, 20)
    })
  })

  it('RD-0063：closeBrowse 覆盖无副本、暂停态关闭并返回原页（含存在其他业务标签）及窗口已关闭全分支', async () => {
    const { host, page, home, tabs } = createHost()
    const attachedCopies: Array<FakeWebContents | null> = []
    home.on('wzk-browse-page', (wc: FakeWebContents | null) => attachedCopies.push(wc))

    // 1. 当前没有打开的直播浏览页
    expect(await tabs.closeBrowse()).toEqual({
      ok: true,
      message: '当前没有打开的直播浏览页'
    })

    // 2. 打开一个普通业务标签后再开启浏览副本，并让浏览副本进入 paused
    home.emit('wzk-browse-ready', true)
    home.ipc.emit('tabs:link', { senderFrame: home.mainFrame }, 'https://buyin.jinritemai.com/dashboard/live/data')
    expect(tabs.enterBrowse()).toEqual({ ok: true })
    const copy = attachedCopies[0]!
    expect(tabs.getBrowseState().hasBrowse).toBe(true)
    expect(page.getVisible()).toBe(false)
    home.emit('wzk-browse-status', copy, 'paused')
    expect(tabs.getBrowseState().status).toBe('paused')

    // 3. 调用 closeBrowse()：关闭浏览副本并切回原页（active === 0），触发 wzk-browse-page(null)
    expect(await tabs.closeBrowse()).toEqual({
      ok: true,
      message: '已关闭直播浏览页并返回原页'
    })
    expect(tabs.getBrowseState().hasBrowse).toBe(false)
    expect(tabs.getBrowseState().active).toBe(0)
    expect(page.getVisible()).toBe(true)
    expect(copy.isDestroyed()).toBe(true)
    expect(attachedCopies.at(-1)).toBeNull()

    // 4. 窗口关闭后返回未就绪
    host.emit('closed')
    expect(await tabs.closeBrowse()).toEqual({
      ok: false,
      message: '百应页面尚未就绪'
    })
  })

  it('RD-0066：showHome 一键切回 active=0 原百应工作页，不销毁浏览副本或业务标签页，且窗口关闭后安全无副作用', async () => {
    const { host, page, home, tabs } = createHost()
    const attachedCopies: Array<FakeWebContents | null> = []
    home.on('wzk-browse-page', (wc: FakeWebContents | null) => attachedCopies.push(wc))

    home.emit('wzk-browse-ready', true)
    // 打开浏览副本 + 一个普通业务标签页
    expect(tabs.enterBrowse()).toEqual({ ok: true })
    const copy = attachedCopies[0]!
    expect(copy).toBeTruthy()
    expect(page.getVisible()).toBe(false)
    home.ipc.emit('tabs:link', { senderFrame: home.mainFrame }, 'https://buyin.jinritemai.com/dashboard/live/data')
    expect(tabs.getBrowseState().active).not.toBe(0)
    expect(tabs.getBrowseState().hasBrowse).toBe(true)

    // 调用 showHome()：切回 active=0 原百应工作页，保留浏览副本与其他业务标签页
    tabs.showHome()
    await new Promise((r) => setTimeout(r, 20))
    expect(tabs.getBrowseState().active).toBe(0)
    expect(tabs.getBrowseState().hasBrowse).toBe(true)
    expect(page.getVisible()).toBe(true)
    expect(copy.isDestroyed()).toBe(false)

    // 窗口关闭后再调 showHome() 安全无异常
    host.emit('closed')
    expect(() => tabs.showHome()).not.toThrow()
  })

  it('RD-0068：openLiveScreen 挂载只读 screen.js 预加载脚本、触发 wzk-screen-page 事件、复用已有大屏标签并在后台启动 5s 保活心跳', async () => {
    vi.useFakeTimers()
    try {
      const { host, home, tabs, ui } = createHost()
      const screenEvents: Array<{ id: number; attached: boolean }> = []
      home.on('wzk-screen-page', (wc: FakeWebContents, attached: boolean) => {
        screenEvents.push({ id: wc.id, attached })
      })

      expect(isLiveScreenUrl(liveScreenUrl, false)).toBe(true)
      expect(tabs.openLiveScreen()).toEqual({ ok: true })
      expect(screenEvents).toHaveLength(1)
      expect(screenEvents[0]?.attached).toBe(true)

      const screenView = hoisted.createdViews.find((v) => v.webContents.id === screenEvents[0]!.id)!
      expect(screenView).toBeTruthy()
      const webPrefs = screenView.options['webPreferences'] as Record<string, unknown>
      expect(webPrefs['sandbox']).toBe(true)
      expect(webPrefs['contextIsolation']).toBe(true)
      expect(webPrefs['nodeIntegration']).toBe(false)
      expect(webPrefs['backgroundThrottling']).toBe(false)
      expect(String(webPrefs['preload'])).toMatch(/preload[\\/]screen\.js$/)
      expect(String(webPrefs['preload'])).not.toMatch(/page\.js$/)
      expect(webPrefs['additionalArguments']).toBeUndefined()

      // 可见时不触发后台 5s 保活抓帧
      await vi.advanceTimersByTimeAsync(11_000)
      expect(screenView.webContents.capturePage).not.toHaveBeenCalled()

      // 再次调用 openLiveScreen 直接复用已有大屏标签，不重复新建
      const countBefore = hoisted.createdViews.length
      expect(tabs.openLiveScreen()).toEqual({ ok: true })
      expect(hoisted.createdViews.length).toBe(countBefore)

      // 切回原页使大屏隐藏：每 5 秒触发一次 1x1 后台保活抓帧
      ui.ipc.emit('tabs:command', { senderFrame: ui.mainFrame }, 'select', 0)
      expect(screenView.getVisible()).toBe(false)
      await vi.advanceTimersByTimeAsync(10_500)
      expect(screenView.webContents.capturePage).toHaveBeenCalledTimes(2)
      expect(screenView.webContents.capturePage).toHaveBeenCalledWith(
        { x: 0, y: 0, width: 1, height: 1 },
        { stayHidden: true, stayAwake: false }
      )

      // 切回大屏可见：保活心跳自动停止
      expect(tabs.openLiveScreen()).toEqual({ ok: true })
      expect(screenView.getVisible()).toBe(true)
      screenView.webContents.capturePage.mockClear()
      await vi.advanceTimersByTimeAsync(10_500)
      expect(screenView.webContents.capturePage).not.toHaveBeenCalled()

      // 导航离开大屏 URL：发出 detached 事件并停止后台保活
      const otherUrl = 'https://buyin.jinritemai.com/dashboard/live/data'
      screenView.webContents.setURL(otherUrl)
      screenView.webContents.emit('did-navigate', {}, otherUrl)
      expect(screenEvents.at(-1)).toEqual({ id: screenView.webContents.id, attached: false })

      // 导航回大屏 URL：重新发出 attached 事件
      screenView.webContents.setURL(liveScreenUrl)
      screenView.webContents.emit('did-navigate', {}, liveScreenUrl)
      expect(screenEvents.at(-1)).toEqual({ id: screenView.webContents.id, attached: true })

      // 关闭大屏标签：发出 detached 事件并清理心跳
      ui.ipc.emit('tabs:command', { senderFrame: ui.mainFrame }, 'close', screenView.webContents.id)
      await Promise.resolve()
      expect(screenEvents.at(-1)).toEqual({ id: screenView.webContents.id, attached: false })
      screenView.webContents.capturePage.mockClear()
      await vi.advanceTimersByTimeAsync(10_500)
      expect(screenView.webContents.capturePage).not.toHaveBeenCalled()

      // 窗口关闭后调用 openLiveScreen 返回未就绪
      host.emit('closed')
      expect(tabs.openLiveScreen()).toEqual({ ok: false, message: '百应页面尚未就绪' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('RD-0069：isExternalProtocol 识别外部自定义协议并放行正常网页及内嵌协议', () => {
    for (const url of [
      'bytedance://open?from=buyin',
      'BYTEDANCE://UPPER/CASE',
      'douyin://live',
      'snssdk1128://aweme/detail',
      'feishu://open',
      'mailto:test@example.com',
      'tel:10086',
      'ms-windows-store://pdp/?productid=1'
    ]) {
      expect(isExternalProtocol(url)).toBe(true)
    }
    for (const url of [
      'https://buyin.jinritemai.com/dashboard',
      'https://verify.snssdk.com/captcha',
      'http://127.0.0.1:8080/page',
      'about:blank',
      'about:srcdoc',
      'blob:https://buyin.jinritemai.com/1234',
      'data:text/html,<h1>ok</h1>',
      'javascript:void(0)',
      'file:///tmp/index.html',
      '',
      'not-a-valid-url'
    ]) {
      expect(isExternalProtocol(url)).toBe(false)
    }
  })

  it('RD-0069：主工作页与业务标签页静默拦截子框架/主帧/重定向/弹窗中的外部自定义协议，不触发告警条且放行正常 https 子框架', () => {
    const { home, ui, lastTabState } = createHost()
    // 同步打开一个业务标签页（如百应「达人首页」），确认主工作页与子标签均具备完整拦截
    home.ipc.emit('tabs:link', { senderFrame: home.mainFrame }, 'https://buyin.jinritemai.com/dashboard')
    const child = hoisted.createdViews.at(-1)!.webContents
    expect(child.id).not.toBe(home.id)

    for (const wc of [home, child]) {
      // 1. 子框架 will-frame-navigate 发起 bytedance:// 探测 → 静默拦截，不弹顶部告警条
      const subframeExternal = { url: 'bytedance://detect?from=dashboard', isMainFrame: false, preventDefault: vi.fn() }
      wc.emit('will-frame-navigate', subframeExternal)
      expect(subframeExternal.preventDefault).toHaveBeenCalledTimes(1)
      expect(lastTabState().notice).toBe('')

      // 2. 主帧 will-frame-navigate 发起 douyin:// → 静默拦截，不弹顶部告警条
      const mainExternal = { url: 'douyin://live', isMainFrame: true, preventDefault: vi.fn() }
      wc.emit('will-frame-navigate', mainExternal)
      expect(mainExternal.preventDefault).toHaveBeenCalledTimes(1)
      expect(lastTabState().notice).toBe('')

      // 3. 正常第三方 https 子框架（登录、滑块验证码等）与 about:blank 必须完全放行
      const captchaFrame = { url: 'https://verify.snssdk.com/captcha', isMainFrame: false, preventDefault: vi.fn() }
      const blankFrame = { url: 'about:blank', isMainFrame: false, preventDefault: vi.fn() }
      wc.emit('will-frame-navigate', captchaFrame)
      wc.emit('will-frame-navigate', blankFrame)
      expect(captchaFrame.preventDefault).not.toHaveBeenCalled()
      expect(blankFrame.preventDefault).not.toHaveBeenCalled()

      // 4. will-navigate / will-redirect 遇到外部自定义协议同样静默拦截
      const navExternal = { url: 'bytedance://nav', isMainFrame: true, preventDefault: vi.fn() }
      wc.emit('will-navigate', navExternal)
      expect(navExternal.preventDefault).toHaveBeenCalledTimes(1)
      expect(lastTabState().notice).toBe('')

      const redirExternal = { url: 'bytedance://redirect', isMainFrame: false, preventDefault: vi.fn() }
      wc.emit('will-redirect', redirExternal)
      expect(redirExternal.preventDefault).toHaveBeenCalledTimes(1)
      expect(lastTabState().notice).toBe('')

      // 5. setWindowOpenHandler 遇到外部自定义协议静默拒绝，不弹告警条
      const openHandler = wc.setWindowOpenHandler.mock.calls.at(-1)![0] as (d: { url: string; postBody?: unknown }) => { action: string }
      expect(openHandler({ url: 'bytedance://popup' })).toEqual({ action: 'deny' })
      expect(lastTabState().notice).toBe('')

      // 6. 原有不受信任 https 链接/重定向/弹窗仍按原策略拦截并给出告警提示
      const evilPopup = openHandler({ url: 'https://evil.example/popup' })
      expect(evilPopup).toEqual({ action: 'deny' })
      expect(lastTabState().notice).toBe('已拦截无法安全打开的弹窗')

      const evilRedir = { url: 'https://evil.example/redir', isMainFrame: true, preventDefault: vi.fn() }
      wc.emit('will-redirect', evilRedir)
      expect(evilRedir.preventDefault).toHaveBeenCalledTimes(1)
      expect(lastTabState().notice).toBe('已拦截不受信任的重定向')

      const evilNav = { url: 'https://evil.example/page', isMainFrame: true, preventDefault: vi.fn() }
      wc.emit('will-navigate', evilNav)
      expect(evilNav.preventDefault).toHaveBeenCalledTimes(1)
      expect(lastTabState().notice).toBe('已拦截不受信任的链接')

      // 重置 notice，避免干扰下一个循环视图的空 notice 断言
      ui.ipc.emit('tabs:command', { senderFrame: ui.mainFrame }, 'select', 0)
    }
  })

  it('RD-0073：直播大屏全局单标签去重、保留百应跳转 query 参数，并覆盖 will-navigate 与 SPA did-navigate-in-page 交接', async () => {
    const { home, tabs, lastTabState } = createHost()
    const screenEvents: Array<{ id: number; attached: boolean }> = []
    home.on('wzk-screen-page', (wc: FakeWebContents, attached: boolean) => {
      screenEvents.push({ id: wc.id, attached })
    })

    // 1. 控制台一键打开裸地址直播大屏：挂载 screen.js 且关闭后台节流
    expect(tabs.openLiveScreen()).toEqual({ ok: true })
    const screenId = screenEvents[0]!.id
    const screenView = hoisted.createdViews.find((v) => v.webContents.id === screenId)!
    expect((screenView.options['webPreferences'] as Record<string, unknown>)['backgroundThrottling']).toBe(false)
    expect(lastTabState().tabs).toHaveLength(1)

    // 2. 百应页面打开带 query 参数的直播大屏链接：复用同一个大屏标签并保留来源站 origin Referer，绝不开第二个大屏标签
    const viewsBeforeQuery = hoisted.createdViews.length
    const withQuery = `${liveScreenUrl}?room_id=998877&from=buyin`
    home.ipc.emit('tabs:link', { senderFrame: home.mainFrame }, withQuery)
    expect(hoisted.createdViews.length).toBe(viewsBeforeQuery)
    expect(lastTabState().tabs).toHaveLength(1)
    expect(lastTabState().active).toBe(screenId)
    expect(screenView.webContents.loadURL).toHaveBeenLastCalledWith(withQuery, {
      httpReferrer: 'https://buyin.jinritemai.com/'
    })

    // 3. 再次点控制台“查看大屏”（裸地址）：只切换激活，不重复 loadURL 重置用户的「商品」子页
    const loadCountAfterQuery = screenView.webContents.loadURL.mock.calls.length
    expect(tabs.openLiveScreen()).toEqual({ ok: true })
    expect(screenView.webContents.loadURL).toHaveBeenCalledTimes(loadCountAfterQuery)
    expect(lastTabState().tabs).toHaveLength(1)

    // 4. 普通业务页通过 will-navigate 进入直播大屏：自动交接给单一大屏标签、保留源站 Referer 并关闭旧普通标签
    home.ipc.emit('tabs:link', { senderFrame: home.mainFrame }, 'https://compass.jinritemai.com/home')
    const normalNavView = hoisted.createdViews.at(-1)!
    expect(normalNavView.webContents.id).not.toBe(screenId)
    const navToScreen = { url: `${liveScreenUrl}?from=nav`, preventDefault: vi.fn() }
    normalNavView.webContents.emit('will-navigate', navToScreen)
    await Promise.resolve()
    expect(navToScreen.preventDefault).toHaveBeenCalledTimes(1)
    expect(normalNavView.webContents.isDestroyed()).toBe(true)
    expect(lastTabState().tabs).toHaveLength(1)
    expect(lastTabState().active).toBe(screenId)
    expect(screenView.webContents.loadURL).toHaveBeenLastCalledWith(`${liveScreenUrl}?from=nav`, {
      httpReferrer: 'https://compass.jinritemai.com/'
    })

    // 5. 普通业务页通过 SPA did-navigate-in-page 跳入直播大屏：同样交接给单一大屏标签并关闭旧普通标签
    home.ipc.emit('tabs:link', { senderFrame: home.mainFrame }, 'https://compass.jinritemai.com/overview')
    const spaView = hoisted.createdViews.at(-1)!
    expect(spaView.webContents.id).not.toBe(screenId)
    spaView.webContents.setURL(`${liveScreenUrl}?from=spa`)
    spaView.webContents.emit('did-navigate-in-page', {}, `${liveScreenUrl}?from=spa`, true)
    await Promise.resolve()
    expect(spaView.webContents.isDestroyed()).toBe(true)
    expect(lastTabState().tabs).toHaveLength(1)
    expect(lastTabState().active).toBe(screenId)
    expect(screenView.webContents.loadURL).toHaveBeenLastCalledWith(`${liveScreenUrl}?from=spa`, {
      httpReferrer: 'https://compass.jinritemai.com/'
    })
  })

  it('RD-0074 / RD-0075：默认打开罗盘·达人直播大屏（复用百应登录免 room_id），切「商家罗盘」进入独立会话 /shop/live-list 并支持带参商家大屏单标签去重', async () => {
    const { home, tabs, lastTabState } = createHost()
    const events: Array<{ id: number; attached: boolean; url?: string; isolated?: boolean }> = []
    home.on('wzk-screen-page', (wc: FakeWebContents, attached: boolean, url?: string, meta?: { isolatedShopSession?: boolean }) => {
      events.push({ id: wc.id, attached, url, isolated: meta?.isolatedShopSession })
    })

    expect(liveScreenUrl).toBe(liveScreenTalentUrl)
    expect(liveScreenShopEntryUrl).toBe('https://compass.jinritemai.com/shop/live-list')
    expect(detectLiveScreenVariant(liveScreenShopUrl)).toBe('shop')
    expect(detectLiveScreenVariant(`${liveScreenTalentUrl}?room_id=1`)).toBe('talent')
    expect(isLiveScreenUrl('https://compass.jinritemai.com/live/screen/shop', false)).toBe(true)
    expect(isShopCompassEntryUrl(liveScreenShopEntryUrl)).toBe(true)
    expect(isIsolatedShopFlowUrl('https://fxg.jinritemai.com/login/common')).toBe(true)
    expect(isIsolatedShopFlowUrl('https://compass.jinritemai.com/shop')).toBe(true)
    expect(isIsolatedShopFlowUrl('https://buyin.jinritemai.com/dashboard/live/data')).toBe(false)

    // 1. 默认打开罗盘·达人直播大屏：共享 home.session（复用左侧百应登录态，无需二次扫码或 room_id）
    expect(tabs.openLiveScreen()).toEqual({ ok: true })
    expect(events[0]?.url).toBe(liveScreenTalentUrl)
    expect(events[0]?.isolated).toBe(false)
    const talentView = hoisted.createdViews.find((v) => v.webContents.id === events[0]!.id)!
    expect(talentView.webContents.session).toBe(home.session)
    expect(talentView.webContents.loadURL).toHaveBeenLastCalledWith(liveScreenTalentUrl)

    // 2. 显式切「商家罗盘」：自动切到独立持久化会话 persist:compass-shop-default 并打开 /shop/live-list，平滑关闭旧达人标签
    expect(tabs.openLiveScreen('shop')).toEqual({ ok: true })
    await Promise.resolve()
    const shopEvent = events.find((e) => e.attached && e.url === liveScreenShopEntryUrl)!
    const shopView = hoisted.createdViews.find((v) => v.webContents.id === shopEvent.id)!
    expect(shopView.webContents.session).not.toBe(home.session)
    expect(shopView.webContents.session.id).toBe('persist:compass-shop-default')
    expect(shopEvent.isolated).toBe(true)
    expect(talentView.webContents.isDestroyed()).toBe(true)
    expect(shopView.webContents.loadURL).toHaveBeenLastCalledWith(liveScreenShopEntryUrl)

    // 2b. 商家罗盘首次跳转到抖店登录页：保持连接不断开，再次点“查看大屏”不重刷冲掉扫码页
    const loginUrl = 'https://fxg.jinritemai.com/login/common?redirect=compass'
    shopView.webContents.setURL(loginUrl)
    shopView.webContents.emit('did-navigate', {}, loginUrl)
    expect(events.at(-1)).toMatchObject({ id: shopView.webContents.id, attached: true, isolated: true })
    const loadsBeforeRecheck = shopView.webContents.loadURL.mock.calls.length
    expect(tabs.openLiveScreen()).toEqual({ ok: true })
    expect(shopView.webContents.loadURL).toHaveBeenCalledTimes(loadsBeforeRecheck)

    // 2c. 登录后在罗盘直播列表通过 window.open 进入带 live_room_id 的商家大屏：复用同一独立商家会话单标签、加载带参地址并保留脱敏 origin Referer
    const openHandler = shopView.webContents.setWindowOpenHandler.mock.calls.at(-1)![0] as (d: { url: string }) => { action: string }
    const withRoomId = `${liveScreenShopUrl}?live_room_id=7654321`
    shopView.webContents.setURL('https://compass.jinritemai.com/shop/live-overview?secret=1')
    openHandler({ url: withRoomId })
    expect(shopView.webContents.loadURL).toHaveBeenLastCalledWith(withRoomId, {
      httpReferrer: 'https://compass.jinritemai.com/'
    })

    // 2d. 停在带 live_room_id 的商家大屏时再次点“商家罗盘”：不回退到列表页冲掉当前大屏
    const loadsOnScreen = shopView.webContents.loadURL.mock.calls.length
    expect(tabs.openLiveScreen('shop')).toEqual({ ok: true })
    expect(shopView.webContents.loadURL).toHaveBeenCalledTimes(loadsOnScreen)

    // 2e. 独立商家会话内 window.open 打开罗盘其他页，继承独立商家会话不串回百应达人
    openHandler({ url: 'https://compass.jinritemai.com/shop/overview' })
    const shopSubView = hoisted.createdViews.at(-1)!
    expect(shopSubView.webContents.session).toBe(shopView.webContents.session)

    // 3. 切回达人版：自动切换回 home.session 并销毁旧商家大屏标签
    expect(tabs.openLiveScreen('talent')).toEqual({ ok: true })
    await Promise.resolve()
    const talentEvent2 = events.filter((e) => e.attached && e.url === liveScreenTalentUrl).at(-1)!
    const talentView2 = hoisted.createdViews.find((v) => v.webContents.id === talentEvent2.id)!
    expect(talentView2.webContents.session).toBe(home.session)
    expect(shopView.webContents.isDestroyed()).toBe(true)
    expect(lastTabState().active).toBe(talentView2.webContents.id)
  })

  it('RD-0078：从罗盘直播列表原地进大屏不重建 view、主帧加载失败自动重载恢复、裸商家大屏点商家罗盘可回到列表页', async () => {
    const { home, tabs } = createHost()
    const events: Array<{ id: number; attached: boolean; url?: string; isolated?: boolean }> = []
    home.on('wzk-screen-page', (wc: FakeWebContents, attached: boolean, url?: string, meta?: { isolatedShopSession?: boolean }) => {
      events.push({ id: wc.id, attached, url, isolated: meta?.isolatedShopSession })
    })

    // 1. 直接从百应/链接进入 /shop/live-list（当前尚无大屏标签）：直接挂 screen.js 与独立商家会话，原地跳转 /screen/live/shop 不销毁重建 view
    home.ipc.emit('tabs:link', { senderFrame: home.mainFrame }, liveScreenShopEntryUrl)
    const shopView = hoisted.createdViews.at(-1)!
    expect(shopView.webContents.session).not.toBe(home.session)
    const viewsAfterShopEntry = hoisted.createdViews.length
    const inPlaceNav = { url: `${liveScreenShopUrl}?live_room_id=8888`, preventDefault: vi.fn() }
    shopView.webContents.emit('will-navigate', inPlaceNav)
    expect(inPlaceNav.preventDefault).not.toHaveBeenCalled()
    expect(hoisted.createdViews.length).toBe(viewsAfterShopEntry)
    expect(shopView.webContents.isDestroyed()).toBe(false)

    // 2. 导航落定到无参裸 /screen/live/shop 后，再点「商家罗盘」允许回到 /shop/live-list 选直播间，不再被锁死在裸空白页
    shopView.webContents.setURL(liveScreenShopUrl)
    shopView.webContents.emit('did-navigate', {}, liveScreenShopUrl)
    shopView.webContents.loadURL.mockClear()
    expect(tabs.openLiveScreen('shop')).toEqual({ ok: true })
    expect(shopView.webContents.loadURL).toHaveBeenLastCalledWith(liveScreenShopEntryUrl)

    // 3. 大屏主帧发生真实加载失败（非 ERR_ABORTED -3）：再次点开大屏自动重载恢复；而 ERR_ABORTED 不触发无谓重刷
    shopView.webContents.setURL(`${liveScreenShopUrl}?live_room_id=8888`)
    shopView.webContents.emit('did-finish-load')
    shopView.webContents.loadURL.mockClear()

    shopView.webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', `${liveScreenShopUrl}?live_room_id=8888`, true)
    expect(tabs.openLiveScreen('shop')).toEqual({ ok: true })
    expect(shopView.webContents.loadURL).not.toHaveBeenCalled()

    shopView.webContents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', `${liveScreenShopUrl}?live_room_id=8888`, true)
    expect(tabs.openLiveScreen('shop')).toEqual({ ok: true })
    expect(shopView.webContents.loadURL).toHaveBeenCalledTimes(1)

    // 4. 切到达人版裸地址（首次可能空白），从百应/罗盘导航再次进入达人版裸地址时带源站 origin Referer 重载恢复
    expect(tabs.openLiveScreen('talent')).toEqual({ ok: true })
    await Promise.resolve()
    const talentView = hoisted.createdViews.at(-1)!
    talentView.webContents.setURL(liveScreenTalentUrl)
    talentView.webContents.emit('did-finish-load')
    talentView.webContents.loadURL.mockClear()

    // 控制台普通查看大屏不重刷
    expect(tabs.openLiveScreen()).toEqual({ ok: true })
    expect(talentView.webContents.loadURL).not.toHaveBeenCalled()

    // 从罗盘/百应主动跳转进入裸地址时，带 Referer 重载以恢复冷启动空白页
    home.ipc.emit('tabs:link', { senderFrame: home.mainFrame }, liveScreenTalentUrl)
    expect(talentView.webContents.loadURL).toHaveBeenLastCalledWith(liveScreenTalentUrl, {
      httpReferrer: 'https://buyin.jinritemai.com/'
    })

    // 5. 达到 10 个业务标签上限且尚未存在大屏标签时，handoffToScreenTab 绝不误删来源标签
    const { home: home2 } = createHost()
    for (let i = 0; i < 10; i++) {
      home2.ipc.emit('tabs:link', { senderFrame: home2.mainFrame }, `https://compass.jinritemai.com/overview?p=${i}`)
    }
    const tenthView = hoisted.createdViews.at(-1)!
    const blockedHandoff = { url: `${liveScreenTalentUrl}?live_room_id=1`, preventDefault: vi.fn() }
    tenthView.webContents.emit('will-navigate', blockedHandoff)
    await Promise.resolve()
    expect(blockedHandoff.preventDefault).not.toHaveBeenCalled()
    expect(tenthView.webContents.isDestroyed()).toBe(false)
  })

  it('RD-0082：后台静默打开直播大屏不抢占前台、启动 5s 保活心跳、准确上报 background 状态并支持 hideLiveScreen 收回后台', async () => {
    vi.useFakeTimers()
    try {
      const { page, home, tabs, lastTabState } = createHost()
      const events: Array<{ id: number; attached: boolean; url?: string; meta?: ScreenPageEventMeta }> = []
      home.on('wzk-screen-page', (wc: FakeWebContents, attached: boolean, url?: string, meta?: ScreenPageEventMeta) => {
        events.push({ id: wc.id, attached, url, meta })
      })

      expect(tabs.hasLiveScreen()).toBe(false)

      // 1. 后台静默打开达人版大屏：不切走前台（active 保持 0，原百应页保持可见），大屏离屏绘制并启动 5s 保活
      expect(tabs.openLiveScreen('talent', { background: true })).toEqual({ ok: true })
      expect(tabs.hasLiveScreen()).toBe(true)
      expect(tabs.getBrowseState().active).toBe(0)
      expect(lastTabState().active).toBe(0)
      expect(page.getVisible()).toBe(true)

      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        attached: true,
        url: liveScreenTalentUrl,
        meta: { isolatedShopSession: false, background: true }
      })

      const talentView = hoisted.createdViews.find((v) => v.webContents.id === events[0]!.id)!
      expect(talentView.getVisible()).toBe(false)
      expect(talentView.getBounds().width).toBeGreaterThan(0)
      expect(talentView.getBounds().height).toBeGreaterThan(0)
      const webPrefs = talentView.options['webPreferences'] as Record<string, unknown>
      expect(webPrefs['backgroundThrottling']).toBe(false)
      expect(String(webPrefs['preload'])).toMatch(/preload[\\/]screen\.js$/)

      // 后台保活每 5 秒触发一次 1x1 抓帧
      await vi.advanceTimersByTimeAsync(10_500)
      expect(talentView.webContents.capturePage).toHaveBeenCalledTimes(2)

      // 2. 后台主帧加载失败后，再次后台调用 openLiveScreen('talent', { background: true }) 在后台重载恢复且不切前台
      talentView.webContents.loadURL.mockClear()
      talentView.webContents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', liveScreenTalentUrl, true)
      expect(tabs.openLiveScreen('talent', { background: true })).toEqual({ ok: true })
      expect(talentView.webContents.loadURL).toHaveBeenCalledTimes(1)
      expect(tabs.getBrowseState().active).toBe(0)
      expect(talentView.getVisible()).toBe(false)

      // 3. 用户点击“查看大屏”切到前台：上报 background: false，并停止后台保活定时器
      expect(tabs.openLiveScreen()).toEqual({ ok: true })
      expect(tabs.getBrowseState().active).toBe(talentView.webContents.id)
      expect(talentView.getVisible()).toBe(true)
      expect(events.at(-1)?.meta).toEqual({ isolatedShopSession: false, background: false })
      talentView.webContents.capturePage.mockClear()
      await vi.advanceTimersByTimeAsync(10_500)
      expect(talentView.webContents.capturePage).not.toHaveBeenCalled()

      // 4. 面板切走（layout visible=false）与切回（visible=true）同步 background 元信息
      tabs.layout({ x: 0, y: 0, width: 1200, height: 800 }, false)
      expect(events.at(-1)?.meta).toEqual({ isolatedShopSession: false, background: true })
      tabs.layout({ x: 0, y: 0, width: 1200, height: 800 }, true)
      expect(events.at(-1)?.meta).toEqual({ isolatedShopSession: false, background: false })

      // 5. hideLiveScreen / openLiveScreen(undefined, { hide: true }) 收回后台，回到原百应页且不销毁大屏、重启保活
      expect(tabs.openLiveScreen(undefined, { hide: true })).toEqual({ ok: true })
      expect(tabs.getBrowseState().active).toBe(0)
      expect(page.getVisible()).toBe(true)
      expect(talentView.getVisible()).toBe(false)
      expect(talentView.webContents.isDestroyed()).toBe(false)
      expect(events.at(-1)?.meta).toEqual({ isolatedShopSession: false, background: true })
      await vi.advanceTimersByTimeAsync(5_500)
      expect(talentView.webContents.capturePage).toHaveBeenCalledTimes(1)

      // 6. 若存在直播浏览副本，查看大屏后再调 hideLiveScreen 自动切回 browse 而非强退到 0
      home.emit('wzk-browse-ready', true)
      expect(tabs.enterBrowse()).toEqual({ ok: true })
      const browseId = tabs.getBrowseState().active
      expect(browseId).not.toBe(0)
      expect(tabs.openLiveScreen()).toEqual({ ok: true })
      expect(tabs.getBrowseState().active).toBe(talentView.webContents.id)
      expect(tabs.hideLiveScreen()).toEqual({ ok: true })
      expect(tabs.getBrowseState().active).toBe(browseId)
      expect(talentView.getVisible()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('RD-0082：后台跨视角切到商家罗盘 + /shop/live-list 纯只读自动跟随进入大屏不抢占前台、拒绝非法 URL', async () => {
    const { home, tabs } = createHost()
    const events: Array<{ id: number; attached: boolean; url?: string; meta?: ScreenPageEventMeta }> = []
    home.on('wzk-screen-page', (wc: FakeWebContents, attached: boolean, url?: string, meta?: ScreenPageEventMeta) => {
      events.push({ id: wc.id, attached, url, meta })
    })

    expect(isShopLiveListUrl(liveScreenShopEntryUrl)).toBe(true)
    expect(isShopLiveListUrl(`${liveScreenShopEntryUrl}?tab=live`)).toBe(true)
    expect(isShopLiveListUrl(liveScreenShopUrl)).toBe(false)

    // 先后台打开达人版，再后台切到商家罗盘：不切走 active=0，平滑替换旧达人标签
    expect(tabs.openLiveScreen('talent', { background: true })).toEqual({ ok: true })
    const talentId = events[0]!.id
    const talentView = hoisted.createdViews.find((v) => v.webContents.id === talentId)!

    expect(tabs.openLiveScreen('shop', { background: true })).toEqual({ ok: true })
    await Promise.resolve()
    expect(tabs.getBrowseState().active).toBe(0)
    expect(talentView.webContents.isDestroyed()).toBe(true)

    const shopEvent = events.find((e) => e.attached && e.url === liveScreenShopEntryUrl)!
    expect(shopEvent.meta).toEqual({ isolatedShopSession: true, background: true })
    const shopView = hoisted.createdViews.find((v) => v.webContents.id === shopEvent.id)!
    expect(shopView.getVisible()).toBe(false)
    shopView.webContents.loadURL.mockClear()

    // 非法 URL 或达人版 URL 被静默拒绝
    shopView.webContents.ipc.emit(
      'wzk-screen:auto-follow',
      { senderFrame: shopView.webContents.mainFrame },
      'https://evil.example/screen/live/shop?live_room_id=1'
    )
    shopView.webContents.ipc.emit(
      'wzk-screen:auto-follow',
      { senderFrame: shopView.webContents.mainFrame },
      `${liveScreenTalentUrl}?room_id=1`
    )
    expect(shopView.webContents.loadURL).not.toHaveBeenCalled()

    // 合法商家大屏带参 URL：在后台原地平滑跟随导航，保留 origin Referer 且不切前台
    const targetShopScreen = `${liveScreenShopUrl}?live_room_id=987654321`
    shopView.webContents.ipc.emit(
      'wzk-screen:auto-follow',
      { senderFrame: shopView.webContents.mainFrame },
      targetShopScreen
    )
    expect(shopView.webContents.loadURL).toHaveBeenCalledWith(targetShopScreen, {
      httpReferrer: 'https://compass.jinritemai.com/'
    })
    expect(tabs.getBrowseState().active).toBe(0)
    expect(shopView.getVisible()).toBe(false)
  })

  it('RD-0082：mock 模式下同样支持后台静默打开与 hideLiveScreen', () => {
    const mockStart = 'file:///mock/index.html'
    const { home, tabs } = createHost(mockStart, true)
    const events: Array<{ attached: boolean; meta?: ScreenPageEventMeta }> = []
    home.on('wzk-screen-page', (_wc: FakeWebContents, attached: boolean, _url?: string, meta?: ScreenPageEventMeta) => {
      events.push({ attached, meta })
    })

    expect(tabs.openLiveScreen(undefined, { background: true })).toEqual({ ok: true })
    expect(tabs.hasLiveScreen()).toBe(true)
    expect(tabs.getBrowseState().active).toBe(0)
    expect(events.at(-1)).toEqual({ attached: true, meta: { isolatedShopSession: false, background: true } })

    expect(tabs.openLiveScreen()).toEqual({ ok: true })
    expect(tabs.getBrowseState().active).not.toBe(0)
    expect(events.at(-1)).toEqual({ attached: true, meta: { isolatedShopSession: false, background: false } })

    expect(tabs.hideLiveScreen()).toEqual({ ok: true })
    expect(tabs.getBrowseState().active).toBe(0)
    expect(events.at(-1)).toEqual({ attached: true, meta: { isolatedShopSession: false, background: true } })
  })
})
