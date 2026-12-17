/**
 * 冒烟测试的主进程：启动 Electron，用和正式版一样的方式（WebContentsView + 沙箱 + 预加载脚本）
 * 打开假中控台页面，真的按坐标点“讲解”“发放”，再回读页面。
 * 只打开 mock/zhongkong/ 的假页面：网络请求和跳转一律拦掉，不会访问任何真实网站；
 * 用单独的临时用户数据目录，不碰正式应用里的登录状态。
 * 结果写到 WZK_SMOKE_OUT 指定的 JSON 文件，由 smoke.test.ts 检查。
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BaseWindow, WebContentsView, app, screen } from 'electron'
import type { PageComment } from '@shared/adapter'
import type { ExecResult } from '@shared/engine'
import type { ActionKind, ActionRecord } from '@shared/types'
import { BAIYING_RULES, MOCK_RULES, attachCartSweeper, connectPageToEngine, createCartCatalog, createCartSweeper, createExecutor, createPageBridge, createRenderWatch, type CurrentExplainEx, type FrameBeat, type ManualActionPayload, type PageSnapshotEx } from '..'

const MOCK = process.env['WZK_SMOKE_MOCK'] ?? ''
const OUT = process.env['WZK_SMOKE_OUT'] ?? ''
const SHOW = process.env['WZK_SMOKE_SHOW'] === '1'
const USER_DATA = process.env['WZK_SMOKE_USERDATA'] ?? ''
/** 试着强制显示缩放（125% 传 1.25）。Windows / Linux 上有效；macOS 会忽略它，用的是屏幕自己的缩放 */
const SCALE = process.env['WZK_SMOKE_SCALE']
if (SCALE) app.commandLine.appendSwitch('force-device-scale-factor', SCALE)
// macOS 会暂停完全透明的测试窗口，页面虽可见却不再出帧，也收不到滚轮。
if (!SHOW && process.platform === 'darwin') app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')

// 安全：冒烟测试必须用单独的临时用户数据目录（不碰正式应用的登录状态），并且只能打开假页面
const mockOk = /[\\/]mock[\\/]zhongkong[\\/]index\.html$/.test(MOCK)
if (!USER_DATA || !OUT || !mockOk) {
  console.error('冒烟测试缺少 WZK_SMOKE_USERDATA / WZK_SMOKE_OUT，或 WZK_SMOKE_MOCK 不是假页面，拒绝启动')
  app.exit(3)
} else {
  app.setPath('userData', USER_DATA)
  app.setPath('sessionData', USER_DATA)
}

export interface SmokeCase {
  name: string
  result?: ExecResult
  /** 假页面自己记的“收到了几次点击” */
  pageClicks: number
  /** 被当成“运营手动点击”上报的次数 */
  manualActions: ManualActionPayload[]
  snapshot: Pick<PageSnapshotEx, 'page' | 'loggedIn' | 'currentExplainCartIndex' | 'onlineCount' | 'missing'> & { cartCount: number; grants: PageSnapshotEx['grants'] }
  extra?: Record<string, unknown>
}

let seq = 0
function record(kind: ActionKind, extra: Partial<ActionRecord>): ActionRecord {
  return { id: `smoke-${++seq}`, kind, feature: 'F2', level: 'confirm', reason: { type: 'manual', by: 'operator' }, summary: '冒烟测试', createdAt: Date.now(), status: 'executing', statusAt: Date.now(), ...extra }
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function main(): Promise<SmokeCase[]> {
  const window = new BaseWindow({ width: 1200, height: 800, show: SHOW })
  const view = new WebContentsView({
    webPreferences: { preload: join(__dirname, '../preload/page.js'), contextIsolation: true, sandbox: true, backgroundThrottling: false }
  })
  window.contentView.addChildView(view)
  // 和正式布局一样：页面在左边，右边留给控制台
  view.setBounds({ x: 0, y: 0, width: 780, height: 800 })
  const wc = view.webContents
  // 只允许本地的假页面：任何网络请求、任何跳到别处的导航都拦掉
  const isMock = (url: string): boolean => url.startsWith('file:') && decodeURI(url).includes('/mock/zhongkong/')
  wc.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !isMock(details.url) && !details.url.startsWith('devtools:') }))
  wc.on('will-navigate', (event, url) => {
    if (!isMock(url)) event.preventDefault()
  })
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))

  const bridge = createPageBridge(wc, { rules: MOCK_RULES })
  const executor = createExecutor({ bridge })
  let manual: ManualActionPayload[] = []
  let comments: PageComment[] = []
  bridge.onManualAction((a) => manual.push(a))
  bridge.onComment((c) => comments.push(c))

  let realRules = false
  async function open(search: string): Promise<void> {
    manual = []
    comments = []
    const firstSnapshot = new Promise<void>((resolve) => {
      const off = bridge.onSnapshot(() => {
        off()
        resolve()
      })
    })
    await wc.loadFile(MOCK, { search })
    await firstSnapshot
    if (!realRules && search.startsWith('variant=real')) {
      await bridge.setRules({ ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns })
      realRules = true
    }
  }
  const pageClicks = (): Promise<number> => wc.executeJavaScript('window.__mock.state.clicks') as Promise<number>
  async function finish(name: string, result?: ExecResult, extra?: Record<string, unknown>): Promise<SmokeCase> {
    const s = await bridge.getSnapshot()
    return {
      name,
      ...(result ? { result } : {}),
      pageClicks: await pageClicks(),
      manualActions: [...manual],
      snapshot: { page: s.page, loggedIn: s.loggedIn, currentExplainCartIndex: s.currentExplainCartIndex, onlineCount: s.onlineCount, missing: s.missing, cartCount: s.cart.length, grants: s.grants },
      ...(extra ? { extra } : {})
    }
  }
  const signal = (): AbortSignal => new AbortController().signal
  const cases: SmokeCase[] = []
  const selected = new Set<string>(JSON.parse(process.env['WZK_SMOKE_CASES'] ?? '[]'))
  const hasGroup = (prefix: string): boolean => [...selected].some((name) => name.startsWith(prefix))
  async function scenario(name: string, action: (key: string) => Promise<SmokeCase>): Promise<void> {
    if (selected.has(name)) cases.push(await action(name))
  }

  if (hasGroup('正常：')) await open('')
  await scenario('正常：讲解 3 号', async (key) => finish(key, await executor.execute(record('explain', { cartIndex: 3 }), signal())))
  await scenario('正常：发福袋', async (key) => finish(key, await executor.execute(record('grantLuckyBag', { targetName: '开场福袋' }), signal())))
  await scenario('正常：讲解 12 号（在列表里要滚动才看得到）', async (key) => finish(key, await executor.execute(record('explain', { cartIndex: 12 }), signal())))
  await scenario('正常：发一张被禁用的券', async (key) => finish(key, await executor.execute(record('grantCoupon', { targetName: '新人立减券' }), signal())))
  await scenario('正常：已中止的动作', async (key) => {
    const aborted = new AbortController()
    aborted.abort()
    const before = await pageClicks()
    const result = await executor.execute(record('explain', { cartIndex: 5 }), aborted.signal)
    return finish(key, result, { clicksBefore: before })
  })
  await scenario('正常：运营手动点 2 号讲解', async (key) => {
    // 不经过页面桥、直接发一次鼠标点击 = 模拟运营自己用鼠标点了“讲解”
    await wait(1100)
    const found = await bridge.locate({ type: 'explainButton', cartIndex: 2 })
    const x = Math.round((found.rect?.x ?? 0) + (found.rect?.width ?? 0) / 2)
    const y = Math.round((found.rect?.y ?? 0) + (found.rect?.height ?? 0) / 2)
    wc.sendInputEvent({ type: 'mouseMove', x, y })
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    await wait(800)
    return finish(key)
  })
  await scenario('正常：评论上报和页面探查', async (key) => {
    await wait(2000)
    const inventory = await bridge.probe()
    return finish(key, undefined, { comments: comments.length, buttons: inventory.buttons.map((b) => `${b.text}×${b.count}`), headings: inventory.headings })
  })

  // 页面缩放（Ctrl + 滚轮 / Ctrl + 加减号）：页面里量到的坐标要乘缩放比例才是 sendInputEvent 的坐标
  for (const zoom of [1.25, 1.5, 0.8]) {
    const cartIndex = zoom === 1.5 ? 9 : 6
    await scenario(`页面缩放 ${zoom}：讲解 ${cartIndex} 号`, async (key) => {
      await open('')
      wc.setZoomFactor(zoom)
      await wait(300)
      const result = await executor.execute(record('explain', { cartIndex }), signal())
      return finish(key, result, { zoom: wc.getZoomFactor(), displayScale: screen.getPrimaryDisplay().scaleFactor })
    })
  }
  if (hasGroup('页面缩放 ')) wc.setZoomFactor(1)

  if (hasGroup('改版：')) await open('variant=v2')
  await scenario('改版：讲解 5 号', async (key) => finish(key, await executor.execute(record('explain', { cartIndex: 5 }), signal())))
  await scenario('改版：发券', async (key) => finish(key, await executor.execute(record('grantCoupon', { targetName: '满 99 减 10 券' }), signal())))

  // —— 续弹（持续讲解）：只点正在讲解的那一行的“弹出讲解卡” ——
  const pops = (): Promise<number[]> => wc.executeJavaScript('window.__mock.state.pops.slice()') as Promise<number[]>
  const popRecord = (cartIndex: number): ActionRecord => record('explainPop', { cartIndex, reason: { type: 'keepExplain', cartIndex, round: 1 } })
  for (const [name, search] of [['原版', ''], ['改版', 'variant=v2']] as const) {
    await scenario(`续弹（${name}）：4 号`, async (key) => {
      await open(search)
      const notOn = await executor.execute(popRecord(4), signal())
      const clicksAfterNotOn = await pageClicks()
      const explain = await executor.execute(record('explain', { cartIndex: 4 }), signal())
      const result = await executor.execute(popRecord(4), signal())
      return finish(key, result, { notOn, clicksAfterNotOn, explain, pops: await pops() })
    })
  }

  await scenario('点击没反应：讲解 2 号', async (key) => {
    await open('fault=noop')
    return finish(key, await executor.execute(record('explain', { cartIndex: 2 }), signal()))
  })
  await scenario('点击慢：讲解 4 号', async (key) => {
    await open('fault=slow')
    return finish(key, await executor.execute(record('explain', { cartIndex: 4 }), signal()))
  })
  await scenario('按钮被遮住：讲解 2 号', async (key) => {
    await open('fault=covered')
    return finish(key, await executor.execute(record('explain', { cartIndex: 2 }), signal()))
  })
  await scenario('改版 + 列表在屏幕外：讲解 8 号', async (key) => {
    await open('variant=v2&fault=offscreen')
    return finish(key, await executor.execute(record('explain', { cartIndex: 8 }), signal()))
  })
  await scenario('按钮改名：讲解 1 号', async (key) => {
    await open('fault=renamed')
    return finish(key, await executor.execute(record('explain', { cartIndex: 1 }), signal()))
  })

  // —— 改价：点“改价”、用真实键盘填价格和库存、保存、回读 ——
  const product = (index: number): Promise<{ price: number; stock: number; editing: number; saves: number }> =>
    wc.executeJavaScript(`(() => { const s = window.__mock.state; const p = s.cart.find((c) => c.index === ${index}); return { price: p.price, stock: p.stock, editing: s.editing, saves: s.saves } })()`) as Promise<{ price: number; stock: number; editing: number; saves: number }>
  const flash = (cartIndex: number, toPrice: number, toStock: number | undefined, kind: 'flashStart' | 'flashEnd' = 'flashStart'): ActionRecord =>
    record(kind, { feature: 'F1', cartIndex, toPrice, ...(toStock === undefined ? {} : { toStock }) })

  if (hasGroup('改价：3 号') || selected.has('改价：改到一半被中止')) await open('')
  await scenario('改价：3 号改成 59.9 元、库存 20', async (key) => finish(key, await executor.execute(flash(3, 59.9, 20), signal()), { product: await product(3) }))
  await scenario('改价：3 号恢复原价 129 元、库存 106', async (key) => finish(key, await executor.execute(flash(3, 129, 106, 'flashEnd'), signal()), { product: await product(3) }))
  await scenario('改价：12 号只改价格（要滚动才看得到）', async (key) => finish(key, await executor.execute(flash(12, 88, undefined), signal()), { product: await product(12) }))
  await scenario('改价：改到一半被中止', async (key) => {
    // 改到一半一键接管：之后不能再有点击和按键
    const c = new AbortController()
    const running = executor.execute(flash(2, 150, 5), c.signal)
    await wait(2600)
    c.abort()
    const result = await running
    const atAbort = await product(2)
    await wait(2500)
    return finish(key, result, { atAbort, later: await product(2) })
  })

  await scenario('改价：改版 + 页面缩放 1.25，5 号改成 9.9 元、库存 3', async (key) => {
    await open('variant=v2')
    wc.setZoomFactor(1.25)
    await wait(300)
    const item = await finish(key, await executor.execute(flash(5, 9.9, 3), signal()), { product: await product(5) })
    wc.setZoomFactor(1)
    return item
  })

  for (const [name, search] of [['保存没反应', 'fault=savenoop'], ['保存后价格没变', 'fault=savestale'], ['输入框填不进去', 'fault=inputlocked'], ['改版 + 输入框填不进去', 'variant=v2&fault=inputlocked'], ['点击没反应', 'fault=noop']] as const) {
    await scenario(`改价故障：${name}`, async (key) => {
      await open(search)
      return finish(key, await executor.execute(flash(4, 19.9, 8), signal()), { product: await product(4) })
    })
  }

  // —— 回复评论：点回复框、输入文字、核对、按回车、回读评论列表（页面在不停地刷新评论） ——
  const REPLY_TEXT = '亲，3 号链接有货的，今天下单明天发😀'
  const replyRecord = (replyText: string): ActionRecord => record('replyComment', { feature: 'F4', replyText, reason: { type: 'comment', text: '3 号还有货吗' } })
  interface Boxes {
    reply: string | null
    host: string | null
    replies: string[]
    hostMessages: string[]
    mine: string[]
    activeHint: string | null
  }
  const boxes = (): Promise<Boxes> =>
    wc.executeJavaScript(
      `(() => { const m = window.__mock; const r = m.replyBox(); const h = m.hostBox(); const a = document.activeElement; return { reply: r ? r.value : null, host: h ? h.value : null, replies: m.state.replies.slice(), hostMessages: m.state.hostMessages.slice(), mine: m.state.comments.filter((c) => c.user === '我的小店').map((c) => c.text), activeHint: a && a.getAttribute ? a.getAttribute('placeholder') : null } })()`
    ) as Promise<Boxes>
  async function replyCase(name: string, search: string, text = REPLY_TEXT, prepare?: () => Promise<void>): Promise<void> {
    if (!selected.has(name)) return
    await open(search)
    await prepare?.()
    const startedAt = Date.now()
    const result = await executor.execute(replyRecord(text), signal())
    cases.push(await finish(name, result, { boxes: await boxes(), ms: Date.now() - startedAt }))
  }
  await replyCase('回复评论（原版）：正常发送', '')
  await replyCase('回复评论（改版）：正常发送', 'variant=v2')
  await replyCase('回复评论：回复框里已经有字', 'fault=replyprefill')
  await replyCase('回复评论：回复框限 5 个字（内容对不上）', 'fault=replymax')
  await replyCase('回复评论：回车没反应', 'fault=replynoop')
  await replyCase('回复评论：发了但评论列表里没有', 'fault=replylost')
  await replyCase('回复评论：焦点被主播消息框抢走', 'fault=replysteal')
  await replyCase('回复评论：输入之后焦点被主播消息框抢走', 'fault=replysteallate')
  await replyCase('回复评论：页面只认 keypress 的回车', 'fault=replykeypress')
  await replyCase('回复评论：评论 1.5 秒后才出现', 'fault=slow')
  await replyCase('回复评论：回复框被遮住', 'fault=covered')
  await replyCase('回复评论：主播消息框里有运营写的字', '', '今天下单明天发', async () => {
    await wc.executeJavaScript('window.__mock.hostBox().value = "提醒主播讲 3 号"')
  })
  await scenario('回复评论：页面缩放 1.25', async (key) => {
    // 页面缩放 1.25：回复框的坐标要乘缩放
    await open('')
    wc.setZoomFactor(1.25)
    await wait(300)
    const result = await executor.execute(replyRecord('缩放之后也能发'), signal())
    const item = await finish(key, result, { boxes: await boxes(), zoom: wc.getZoomFactor() })
    wc.setZoomFactor(1)
    await wait(200)
    return item
  })
  await scenario('回复评论：输入之后被接管', async (key) => {
    // 输入完、还没按回车时一键接管：不按回车，之后不再有任何操作（字留在框里）
    await open('')
    const controller = new AbortController()
    const stopper = createExecutor({ bridge, onStep: (s) => void (s.step === 'type' && controller.abort()) })
    const result = await stopper.execute(replyRecord(REPLY_TEXT), controller.signal)
    const atAbort = await boxes()
    await wait(1500)
    return finish(key, result, { atAbort, later: await boxes() })
  })
  await scenario('回复评论：输入之后运营按了键盘', async (key) => {
    // 输入完、还没按回车时运营自己按了一下键盘（不经过页面桥直接发按键 = 运营在按）：不按回车，也不再碰回复框
    await open('')
    const typer = createExecutor({
      bridge,
      onStep: (s) => {
        if (s.step !== 'type') return
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'a' })
        wc.sendInputEvent({ type: 'char', keyCode: 'a' })
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'a' })
      }
    })
    const result = await typer.execute(replyRecord(REPLY_TEXT), signal())
    await wait(500)
    return finish(key, result, { boxes: await boxes() })
  })
  await scenario('回复评论：运营自己发了一条', async (key) => {
    // 运营自己点回复框、打字、按回车（都不经过页面桥）：评论发出去，并上报成“运营手动回复评论”
    await open('')
    const found = await bridge.locate({ type: 'input', key: 'commentInput' })
    const x = Math.round((found.rect?.x ?? 0) + (found.rect?.width ?? 0) / 2)
    const y = Math.round((found.rect?.y ?? 0) + (found.rect?.height ?? 0) / 2)
    wc.sendInputEvent({ type: 'mouseMove', x, y })
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    await wait(300)
    await wc.insertText('运营自己发的')
    await wait(200)
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
    wc.sendInputEvent({ type: 'char', keyCode: '\r' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    await wait(800)
    return finish(key, undefined, { boxes: await boxes(), operatorInputCount: (await bridge.readInput('commentInput')).operatorInputCount })
  })

  if (selected.has('登录失效：讲解 1 号')) {
    await open('fault=login')
    const s = await bridge.getSnapshot()
    const result = await executor.execute(record('explain', { cartIndex: 1 }), signal())
    cases.push({ name: '登录失效：讲解 1 号', result, pageClicks: 0, manualActions: [...manual], snapshot: { page: s.page, loggedIn: s.loggedIn, currentExplainCartIndex: undefined, onlineCount: s.onlineCount, missing: s.missing, cartCount: s.cart.length, grants: s.grants } })
  }

  // 真实中控台的规则，对着“贴近真实结构（没开播）”的假页面：读得出商品，但没有讲解按钮和改价入口，所以什么都不点
  await scenario('真实结构（没开播）：讲解 3 号、改价 4 号', async (key) => {
    await open('variant=real')
    const explain = await executor.execute(record('explain', { cartIndex: 3 }), signal())
    const change = await executor.execute(flash(4, 19.9, 8), signal())
    const s = await bridge.getSnapshot()
    return finish(key, explain, { flash: change, live: s.live, indexes: s.cart.map((c) => c.cartIndex), third: s.cart[2] })
  })

  // 真实中控台的规则 + 开播中的真实结构：讲解能点、能回读；评论读得到；改价入口还没有规则，如实失败
  await scenario('真实结构（开播中）：讲解 3 号', async (key) => {
    await open('variant=real&live=1')
    const explain = await executor.execute(record('explain', { cartIndex: 3 }), signal())
    const again = await executor.execute(record('explain', { cartIndex: 3 }), signal())
    const change = await executor.execute(flash(4, 19.9, 8), signal())
    await wc.executeJavaScript('window.__mock.addComment("测试观众", "5 号还有货吗")')
    await new Promise((resolve) => setTimeout(resolve, 1200))
    const s = await bridge.getSnapshot()
    return finish(key, explain, { again, flash: change, live: s.live, cartCount: s.cart.length, lastComment: comments.filter((c) => c.user === '测试观众').map((c) => ({ user: c.user, text: c.text }))[0], commentCount: (await bridge.probe()).commentCount })
  })

  // 真实中控台的规则：没开播时没有回复框（只有主播消息框），不发；开播中按提示语找到回复框，正常发送
  await replyCase('回复评论（真实结构，没开播）：没有回复框', 'variant=real')
  await replyCase('回复评论（真实结构，开播中）：正常发送', 'variant=real&live=1')
  await scenario('回复评论（真实结构，开播中）：主播消息框认得出来', async (key) => {
    await open('variant=real&live=1')
    const inventory = await bridge.readInput('hostMessageInput')
    return finish(key, undefined, { found: inventory.found, count: inventory.count, placeholder: inventory.placeholder })
  })

  // 真实结构（开播中）的续弹：讲解 3 号之后点它的“弹出讲解卡”；没在讲解的 5 号不点；点完讲解被关掉要报对不上
  await scenario('真实结构（开播中）：续弹 3 号', async (key) => {
    await open('variant=real&live=1')
    await executor.execute(record('explain', { cartIndex: 3 }), signal())
    const result = await executor.execute(popRecord(3), signal())
    const other = await executor.execute(popRecord(5), signal())
    return finish(key, result, { other, pops: await pops() })
  })
  await scenario('真实结构（开播中）：续弹后讲解被关掉', async (key) => {
    await open('variant=real&live=1&fault=popcancels')
    await executor.execute(record('explain', { cartIndex: 3 }), signal())
    const result = await executor.execute(popRecord(3), signal())
    return finish(key, result, { pops: await pops() })
  })

  // —— 虚拟列表：30 个商品，列表区域只画出露在里面的几行（真实中控台就是这样）。滚轮是主进程发的真实滚轮事件 ——
  if (hasGroup('虚拟列表：') || hasGroup('真实页面的尺寸') || hasGroup('直播反馈的尺寸') || hasGroup('后台操作页：')) {
    const scrollSteps: string[] = []
    const seeker = createExecutor({ bridge, onStep: (s) => void (s.step === 'scroll' && scrollSteps.push(s.detail)) })
    // 接一个假引擎，看“当前讲解”上报成什么
    const reported: (CurrentExplainEx | undefined)[] = []
    const connection = connectPageToEngine(bridge, { reportPage: (patch) => void reported.push(patch.currentExplain as CurrentExplainEx | undefined), noteManualAction: () => undefined, raiseAlert: () => undefined, clearAlert: () => undefined })
    const list = (): Promise<{ top: number; drawn: number[]; explaining: number }> =>
      wc.executeJavaScript(`({ top: window.__mock.listScrollTop(), drawn: [...document.querySelectorAll('.rl-vscroll [role="button"] input[type="text"]')].map((i) => Number(i.value)), explaining: window.__mock.state.explaining })`) as Promise<{ top: number; drawn: number[]; explaining: number }>
    const VIRTUAL = 'variant=real&live=1&count=30&listHeight=420'
    // 滚轮事件只有窗口在屏幕上的时候才起作用（隐藏、最小化的窗口不处理滚轮；点击不受影响）。
    // 所以这一段把窗口显示出来：完全透明、不抢焦点、不拦鼠标，屏幕上看不到它。
    if (!SHOW) {
      window.setOpacity(0)
      window.setIgnoreMouseEvents(true)
      window.showInactive()
      await wait(300)
    }

    await scenario('虚拟列表：讲解 20 号（在下面，没画出来）', async (key) => {
      await open(VIRTUAL)
      const atOpen = await list()
      const snapAtOpen = await bridge.getSnapshot()
      const down = await seeker.execute(record('explain', { cartIndex: 20 }), signal())
      return finish(key, down, { atOpen, partial: snapAtOpen.cartPartial, totalEstimate: snapAtOpen.cartTotalEstimate, after: await list(), scrollSteps: [...scrollSteps] })
    })
    await scenario('虚拟列表：讲解中的那一行滚出屏幕', async (key) => {
      // 运营自己把列表滚回顶上：正在讲解的 20 号不在页面上了（先等页面把“20 号讲解中”报上来）
      await wait(900)
      await wc.executeJavaScript('window.__mock.scrollListTo(0)')
      await wait(900)
      const awaySnap = await bridge.getSnapshot()
      return finish(key, undefined, { drawn: awaySnap.cart.map((c) => c.cartIndex), pageExplain: awaySnap.currentExplainCartIndex, reported: reported.at(-1) })
    })
    await scenario('虚拟列表：讲解 2 号（在上面，没画出来）', async (key) => {
      scrollSteps.length = 0
      await wc.executeJavaScript('window.__mock.scrollListTo(99999)')
      await wait(600)
      const up = await seeker.execute(record('explain', { cartIndex: 2 }), signal())
      // 现在一步就滚到了，点完马上取“上报的当前讲解”会早于页面推送的那一次快照：等一下
      await wait(600)
      return finish(key, up, { after: await list(), scrollSteps: [...scrollSteps], reported: reported.at(-1) })
    })
    await scenario('虚拟列表：讲解 99 号（没有这个号）', async (key) => {
      await open(VIRTUAL)
      scrollSteps.length = 0
      const before = await pageClicks()
      const none = await seeker.execute(record('explain', { cartIndex: 99 }), signal())
      return finish(key, none, { clicksBefore: before, after: await list(), scrollSteps: [...scrollSteps] })
    })
    await scenario('虚拟列表：滚动中途被接管', async (key) => {
      await open(VIRTUAL)
      // 滚动中途一键接管：之后列表不能再动，也不能点
      await wc.executeJavaScript('window.__mock.scrollListTo(0)')
      await wait(600)
      const c = new AbortController()
      const clicksBefore = await pageClicks()
      let steps = 0
      let abortedAt = 0
      // 第 2 步滚轮发出去之后接管（这一步已经发了，会生效；之后不能再有）
      // 关掉“按号码估位置直接滚过去”，让它一屏一屏滚，才有“滚到一半”
      const aborting = createExecutor({ bridge, seek: { jump: false }, onStep: (s) => void (s.step === 'scroll' && ++steps === 2 && ((abortedAt = Date.now()), c.abort())) })
      const result = await aborting.execute(record('explain', { cartIndex: 30 }), c.signal)
      const stoppedMs = Date.now() - abortedAt
      await wait(500)
      const atAbort = await list()
      await wait(2500)
      return finish(key, result, { clicksBefore, atAbort, later: await list(), stoppedMs, steps })
    })
    await scenario('虚拟列表：续弹 20 号（不在屏幕上）', async (key) => {
      // 续弹：20 号在讲解，运营把列表停在顶上。滚过去点“弹出讲解卡”，点完滚回顶上
      await open(VIRTUAL)
      await seeker.execute(record('explain', { cartIndex: 20 }), signal())
      await wc.executeJavaScript('window.__mock.scrollListTo(0)')
      await wait(600)
      scrollSteps.length = 0
      const result = await seeker.execute(popRecord(20), signal())
      await wait(300)
      const afterPop = await list()
      const popsAfter = await pops()
      const stepsOfPop = [...scrollSteps]

      // 运营刚自己滚过列表（不经过页面桥、直接发一次滚轮 = 运营在滚）：这次不滚也不点
      const view = await bridge.cartView({ passive: true })
      if (view.wheelPoint) wc.sendInputEvent({ type: 'mouseWheel', x: Math.round(view.wheelPoint.x), y: Math.round(view.wheelPoint.y), deltaX: 0, deltaY: -96, canScroll: true, hasPreciseScrollingDeltas: true })
      await wait(400)
      const operatorMoved = await list()
      const agoBefore = (await bridge.cartView({ passive: true })).operatorInputAgoMs
      const startedAt = Date.now()
      const busy = await seeker.execute(popRecord(20), signal())
      return finish(key, result, { afterPop, popsAfter, stepsOfPop, operatorMoved, agoBefore, busy, busyMs: Date.now() - startedAt, afterBusy: await list(), popsAfterBusy: await pops() })
    })

    // 页面缩放：滚轮的坐标和滚动量也要乘缩放。让它滚 96 像素（页面里的像素），列表就应该正好动 96
    for (const zoom of [1.25, 0.8]) {
      await scenario(`虚拟列表：页面缩放 ${zoom}`, async (key) => {
        await open(VIRTUAL)
        wc.setZoomFactor(zoom)
        await wait(300)
        const view = await bridge.cartView()
        if (view.wheelPoint) await bridge.scrollAt(view.wheelPoint, 96)
        await wait(400)
        const moved = (await list()).top
        scrollSteps.length = 0
        // 1.25 倍时假页面太挤（按钮被挤出行外），只在 0.8 倍时接着做完整的“滚动 + 点击”
        const result = zoom === 0.8 ? await seeker.execute(record('explain', { cartIndex: 17 }), signal()) : undefined
        return finish(key, result, { moved, hadWheelPoint: !!view.wheelPoint, after: await list(), scrollSteps: [...scrollSteps], zoom: wc.getZoomFactor() })
      })
    }
    if (hasGroup('虚拟列表：页面缩放')) wc.setZoomFactor(1)

    // —— 2026-12-12 用户在真实页面上测“讲解 19 号”失败时的尺寸：页面 1140×908，一行高 208，
    //    列表从 400 左右开始、一直伸到屏幕下面，只露出 2 整行，页面本身也能滚 ——
    if (hasGroup('真实页面的尺寸') || hasGroup('直播反馈的尺寸')) {
      const REAL_SIZE = 'variant=real&live=1&count=53&listHeight=856&rowHeight=208&listTop=400'
      view.setBounds({ x: 0, y: 0, width: 1140, height: 908 })
      await wait(300)
      const shape = async (): Promise<Record<string, unknown>> => {
        const v = await bridge.cartView({ passive: true })
        return { diag: v.diag, visibleHeight: v.visibleHeight, rowHeight: v.rowHeight, hasWheelPoint: !!v.wheelPoint }
      }
      const sizeCases: [string, string][] = [
        ['', ''],
        ['滚动时行点不到', 'scrolllock'],
        ['每一行的正中间被压住', 'rowcover'],
        ['滚动时行点不到，正中间也被压住', 'scrolllock,rowcover']
      ]
      for (const [name, fault] of sizeCases) {
        await scenario(`真实页面的尺寸${name ? `（${name}）` : ''}：讲解 19 号`, async (key) => {
          await open(`${REAL_SIZE}${fault ? `&fault=${fault}` : ''}`)
          const atOpen = await shape()
          scrollSteps.length = 0
          const startedAt = Date.now()
          const result = await seeker.execute(record('explain', { cartIndex: 19 }), signal())
          return finish(key, result, { atOpen, after: await list(), afterShape: await shape(), scrollSteps: [...scrollSteps], ms: Date.now() - startedAt, pageTop: await wc.executeJavaScript('window.scrollY') })
        })
      }
      // 2026-12-17 直播反馈时的尺寸：页面 1484×835，16 个商品，列表 1178 高、伸到屏幕下面；滚动后整层有一阵不收点击
      view.setBounds({ x: 0, y: 0, width: 1484, height: 835 })
      await wait(300)
      for (const [name, fault, index] of [
        ['停 3 秒恢复', 'scrolllock&lockMs=3000', 4],
        ['停 3 秒恢复', 'scrolllock&lockMs=3000', 7],
        ['再滚一下才恢复', 'scrolllock,lockstuck', 12],
        ['一直不恢复', 'scrolllock&lockMs=60000', 7]
      ] as [string, string, number][]) {
        await scenario(`直播反馈的尺寸（滚动后点不到，${name}）：讲解 ${index} 号`, async (key) => {
          await open(`variant=real&live=1&count=16&listHeight=1178&rowHeight=147&listTop=330&fault=${fault}`)
          const startedAt = Date.now()
          const result = await seeker.execute(record('explain', { cartIndex: index }), signal())
          return finish(key, result, { after: await list(), ms: Date.now() - startedAt })
        })
      }
      for (const [name, closeMs, index] of [['2 秒后关掉', 2000, 4], ['2 秒后关掉', 2000, 14], ['一直不关', 0, 4]] as [string, number, number][]) {
        await scenario(`直播反馈的尺寸（弹窗挡住，${name}）：讲解 ${index} 号`, async (key) => {
          await open('variant=real&live=1&count=16&listHeight=1178&rowHeight=147&listTop=330&fault=covered')
          if (closeMs > 0) await wc.executeJavaScript(`void setTimeout(() => window.__mock.closeOverlay(), ${closeMs})`)
          const startedAt = Date.now()
          const result = await seeker.execute(record('explain', { cartIndex: index }), signal())
          return finish(key, result, { after: await list(), ms: Date.now() - startedAt, overlay: await wc.executeJavaScript('window.__mock.state.overlay') })
        })
      }
      view.setBounds({ x: 0, y: 0, width: 1140, height: 908 })
      await wait(300)
      // 被弹窗整个挡住：不滚不点，失败说明里带着诊断数字
      await scenario('真实页面的尺寸（被弹窗挡住）：讲解 19 号', async (key) => {
        await open(`${REAL_SIZE}&fault=covered`)
        const pageTopBefore = (await wc.executeJavaScript('window.scrollY')) as number
        const covered = await seeker.execute(record('explain', { cartIndex: 19 }), signal())
        return finish(key, covered, { after: await list(), pageTopBefore, pageTop: await wc.executeJavaScript('window.scrollY') })
      })
      view.setBounds({ x: 0, y: 0, width: 780, height: 800 })
      await wait(300)
    }

    // —— 后台操作页：窗口显示着、完全透明、不拦鼠标（和 src/main/windows.ts 里收到后台的页面窗口一样） ——
    await scenario('后台操作页：帧心跳', async (key) => {
      const beats: FrameBeat[] = []
      const offBeats = bridge.onFrames((b) => void beats.push(b))
      const watch = createRenderWatch({ webContents: wc, bridge })
      const statuses: string[] = []
      await open(VIRTUAL)
      statuses.push(watch.getStatus())
      await wait(5000)
      statuses.push(watch.getStatus())
      const item = await finish(key, undefined, { statuses, beats: beats.map((b) => ({ frames: b.frames, ms: b.ms, visible: b.visible })), info: watch.getInfo() })
      watch.dispose()
      offBeats()
      return item
    })
    await scenario('后台操作页：2 号在屏幕外，先滚再点', async (key) => {
      await open(VIRTUAL)
      // 2 号在屏幕外的缓冲行里：先滚再点（用户最早反馈过“2 号商品的讲解按钮被遮住了或不在屏幕内”）
      await wc.executeJavaScript('window.__mock.scrollListTo(230)')
      await wait(500)
      const before = await bridge.cartView({ passive: true })
      scrollSteps.length = 0
      const second = await seeker.execute(record('explain', { cartIndex: 2 }), signal())
      return finish(key, second, { visibleBefore: before.rows.find((r) => r.cartIndex === 2)?.visible ?? 'notDrawn', scrollSteps: [...scrollSteps], after: await list() })
    })
    await scenario('后台操作页：空闲时滚一遍商品列表', async (key) => {
      // 空闲时滚一遍：30 个商品都拼进目录，滚完回到原位
      await open(VIRTUAL)
      await wc.executeJavaScript('window.__mock.scrollListTo(960)')
      await wait(500)
      const catalog = createCartCatalog()
      catalog.ingest(await bridge.getSnapshot())
      const missingBefore = catalog.missing().length
      const topBefore = (await list()).top
      const sweepSteps: string[] = []
      const sweeper = createCartSweeper({ bridge, catalog, ingest: (s) => void catalog.ingest(s), isAllowed: () => true, isBusy: () => false, stepGapMs: 150, onStep: (s) => void sweepSteps.push(s) })
      const startedAt = Date.now()
      const swept = await sweeper.sweepNow()
      return finish(key, undefined, { swept, missingBefore, rows: catalog.rows().map((r) => r.cartIndex), topBefore, topAfter: (await list()).top, ms: Date.now() - startedAt, sweepSteps, manual: [...manual] })
    })
    await scenario('后台操作页：只读模式运营点“读全部商品”（滚到底才加载）', async (key) => {
      // 只读模式：运营点“读全部商品”，列表是“滚到底才加载下一页”（一页 20 个，滚到底 300 毫秒后加载）
      await open('variant=real&live=1&count=50&listHeight=420&pageSize=20')
      const reports: { cart?: { cartIndex: number }[] }[] = []
      const readOnlyConnection = connectPageToEngine(bridge, { reportPage: (patch) => void reports.push(patch as { cart?: { cartIndex: number }[] }), noteManualAction: () => undefined, raiseAlert: () => undefined, clearAlert: () => undefined })
      const readStatuses: string[] = []
      const manualSweeper = attachCartSweeper({ bridge, connection: readOnlyConnection, stepGapMs: 150, whyNotAllowed: () => '页面显示着', onStatus: (s) => void readStatuses.push(`${s.state}:${s.known}/${s.total ?? '?'}`) })
      const clicksBefore = await pageClicks()
      const readStartedAt = Date.now()
      const readAll = await manualSweeper.readAll()
      const lastCart = [...reports].reverse().find((r) => r.cart)?.cart?.map((c) => c.cartIndex) ?? []
      const item = await finish(key, undefined, { readAll, lastCart, status: manualSweeper.getStatus(), statuses: readStatuses, clicks: (await pageClicks()) - clicksBefore, ms: Date.now() - readStartedAt })
      readOnlyConnection.dispose()
      return item
    })
    connection.dispose()

    // 窗口藏起来以后页面不出画面，滚轮不起作用：如实失败，不点，也不说“没有这个号”
    if (!SHOW && selected.has('虚拟列表：窗口藏起来时讲解 20 号')) {
      window.hide()
      await wait(300)
      await open(VIRTUAL)
      const hidden = await seeker.execute(record('explain', { cartIndex: 20 }), signal())
      cases.push(await finish('虚拟列表：窗口藏起来时讲解 20 号', hidden, { after: await list() }))
    }
  }

  bridge.dispose()
  return cases
}

const killer = setTimeout(() => {
  if (OUT) writeFileSync(OUT, JSON.stringify({ error: '冒烟测试 300 秒没跑完' }))
  app.exit(2)
}, 300_000)

void app.whenReady().then(async () => {
  if (!USER_DATA || !OUT || !mockOk) return
  try {
    const cases = await main()
    writeFileSync(OUT, JSON.stringify({ cases }, null, 2))
    clearTimeout(killer)
    app.exit(0)
  } catch (error) {
    writeFileSync(OUT, JSON.stringify({ error: error instanceof Error ? (error.stack ?? error.message) : String(error) }))
    app.exit(1)
  }
})
