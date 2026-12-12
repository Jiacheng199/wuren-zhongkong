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
import { BAIYING_RULES, MOCK_RULES, createExecutor, createPageBridge, type ManualActionPayload, type PageSnapshotEx } from '..'

const MOCK = process.env['WZK_SMOKE_MOCK'] ?? ''
const OUT = process.env['WZK_SMOKE_OUT'] ?? ''
const SHOW = process.env['WZK_SMOKE_SHOW'] === '1'
const USER_DATA = process.env['WZK_SMOKE_USERDATA'] ?? ''
/** 试着强制显示缩放（125% 传 1.25）。Windows / Linux 上有效；macOS 会忽略它，用的是屏幕自己的缩放 */
const SCALE = process.env['WZK_SMOKE_SCALE']
if (SCALE) app.commandLine.appendSwitch('force-device-scale-factor', SCALE)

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

  await open('')
  cases.push(await finish('正常：讲解 3 号', await executor.execute(record('explain', { cartIndex: 3 }), signal())))
  cases.push(await finish('正常：发福袋', await executor.execute(record('grantLuckyBag', { targetName: '开场福袋' }), signal())))
  cases.push(await finish('正常：讲解 12 号（在列表里要滚动才看得到）', await executor.execute(record('explain', { cartIndex: 12 }), signal())))
  cases.push(await finish('正常：发一张被禁用的券', await executor.execute(record('grantCoupon', { targetName: '新人立减券' }), signal())))
  {
    const aborted = new AbortController()
    aborted.abort()
    const before = await pageClicks()
    const result = await executor.execute(record('explain', { cartIndex: 5 }), aborted.signal)
    cases.push(await finish('正常：已中止的动作', result, { clicksBefore: before }))
  }
  {
    // 不经过页面桥、直接发一次鼠标点击 = 模拟运营自己用鼠标点了“讲解”
    await wait(1100)
    const found = await bridge.locate({ type: 'explainButton', cartIndex: 2 })
    const x = Math.round((found.rect?.x ?? 0) + (found.rect?.width ?? 0) / 2)
    const y = Math.round((found.rect?.y ?? 0) + (found.rect?.height ?? 0) / 2)
    wc.sendInputEvent({ type: 'mouseMove', x, y })
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    await wait(800)
    cases.push(await finish('正常：运营手动点 2 号讲解'))
  }
  {
    await wait(2000)
    const inventory = await bridge.probe()
    cases.push(await finish('正常：评论上报和页面探查', undefined, { comments: comments.length, buttons: inventory.buttons.map((b) => `${b.text}×${b.count}`), headings: inventory.headings }))
  }

  // 页面缩放（Ctrl + 滚轮 / Ctrl + 加减号）：页面里量到的坐标要乘缩放比例才是 sendInputEvent 的坐标
  for (const zoom of [1.25, 1.5, 0.8]) {
    await open('')
    wc.setZoomFactor(zoom)
    await wait(300)
    const cartIndex = zoom === 1.5 ? 9 : 6
    const result = await executor.execute(record('explain', { cartIndex }), signal())
    cases.push(await finish(`页面缩放 ${zoom}：讲解 ${cartIndex} 号`, result, { zoom: wc.getZoomFactor(), displayScale: screen.getPrimaryDisplay().scaleFactor }))
  }
  wc.setZoomFactor(1)

  await open('variant=v2')
  cases.push(await finish('改版：讲解 5 号', await executor.execute(record('explain', { cartIndex: 5 }), signal())))
  cases.push(await finish('改版：发券', await executor.execute(record('grantCoupon', { targetName: '满 99 减 10 券' }), signal())))

  await open('fault=noop')
  cases.push(await finish('点击没反应：讲解 2 号', await executor.execute(record('explain', { cartIndex: 2 }), signal())))

  await open('fault=slow')
  cases.push(await finish('点击慢：讲解 4 号', await executor.execute(record('explain', { cartIndex: 4 }), signal())))

  await open('fault=covered')
  cases.push(await finish('按钮被遮住：讲解 2 号', await executor.execute(record('explain', { cartIndex: 2 }), signal())))

  await open('variant=v2&fault=offscreen')
  cases.push(await finish('改版 + 列表在屏幕外：讲解 8 号', await executor.execute(record('explain', { cartIndex: 8 }), signal())))

  await open('fault=renamed')
  cases.push(await finish('按钮改名：讲解 1 号', await executor.execute(record('explain', { cartIndex: 1 }), signal())))

  // —— 改价：点“改价”、用真实键盘填价格和库存、保存、回读 ——
  const product = (index: number): Promise<{ price: number; stock: number; editing: number; saves: number }> =>
    wc.executeJavaScript(`(() => { const s = window.__mock.state; const p = s.cart.find((c) => c.index === ${index}); return { price: p.price, stock: p.stock, editing: s.editing, saves: s.saves } })()`) as Promise<{ price: number; stock: number; editing: number; saves: number }>
  const flash = (cartIndex: number, toPrice: number, toStock: number | undefined, kind: 'flashStart' | 'flashEnd' = 'flashStart'): ActionRecord =>
    record(kind, { feature: 'F1', cartIndex, toPrice, ...(toStock === undefined ? {} : { toStock }) })

  await open('')
  cases.push(await finish('改价：3 号改成 59.9 元、库存 20', await executor.execute(flash(3, 59.9, 20), signal()), { product: await product(3) }))
  cases.push(await finish('改价：3 号恢复原价 129 元、库存 106', await executor.execute(flash(3, 129, 106, 'flashEnd'), signal()), { product: await product(3) }))
  cases.push(await finish('改价：12 号只改价格（要滚动才看得到）', await executor.execute(flash(12, 88, undefined), signal()), { product: await product(12) }))
  {
    // 改到一半一键接管：之后不能再有点击和按键
    const c = new AbortController()
    const running = executor.execute(flash(2, 150, 5), c.signal)
    await wait(2600)
    c.abort()
    const result = await running
    const atAbort = await product(2)
    await wait(2500)
    cases.push(await finish('改价：改到一半被中止', result, { atAbort, later: await product(2) }))
  }

  await open('variant=v2')
  wc.setZoomFactor(1.25)
  await wait(300)
  cases.push(await finish('改价：改版 + 页面缩放 1.25，5 号改成 9.9 元、库存 3', await executor.execute(flash(5, 9.9, 3), signal()), { product: await product(5) }))
  wc.setZoomFactor(1)

  for (const [name, search] of [['保存没反应', 'fault=savenoop'], ['保存后价格没变', 'fault=savestale'], ['输入框填不进去', 'fault=inputlocked'], ['改版 + 输入框填不进去', 'variant=v2&fault=inputlocked'], ['点击没反应', 'fault=noop']] as const) {
    await open(search)
    cases.push(await finish(`改价故障：${name}`, await executor.execute(flash(4, 19.9, 8), signal()), { product: await product(4) }))
  }

  await open('fault=login')
  {
    const s = await bridge.getSnapshot()
    const result = await executor.execute(record('explain', { cartIndex: 1 }), signal())
    cases.push({ name: '登录失效：讲解 1 号', result, pageClicks: 0, manualActions: [...manual], snapshot: { page: s.page, loggedIn: s.loggedIn, currentExplainCartIndex: undefined, onlineCount: s.onlineCount, missing: s.missing, cartCount: s.cart.length, grants: s.grants } })
  }

  // 真实中控台的规则，对着“贴近真实结构（没开播）”的假页面：读得出商品，但没有讲解按钮和改价入口，所以什么都不点
  await bridge.setRules({ ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns })
  await open('variant=real')
  {
    const explain = await executor.execute(record('explain', { cartIndex: 3 }), signal())
    const change = await executor.execute(flash(4, 19.9, 8), signal())
    const s = await bridge.getSnapshot()
    cases.push(await finish('真实结构（没开播）：讲解 3 号、改价 4 号', explain, { flash: change, live: s.live, indexes: s.cart.map((c) => c.cartIndex), third: s.cart[2] }))
  }

  // 真实中控台的规则 + 开播中的真实结构：讲解能点、能回读；评论读得到；改价入口还没有规则，如实失败
  await open('variant=real&live=1')
  {
    const explain = await executor.execute(record('explain', { cartIndex: 3 }), signal())
    const again = await executor.execute(record('explain', { cartIndex: 3 }), signal())
    const change = await executor.execute(flash(4, 19.9, 8), signal())
    await wc.executeJavaScript('window.__mock.addComment("测试观众", "5 号还有货吗")')
    await new Promise((resolve) => setTimeout(resolve, 1200))
    const s = await bridge.getSnapshot()
    cases.push(await finish('真实结构（开播中）：讲解 3 号', explain, { again, flash: change, live: s.live, cartCount: s.cart.length, lastComment: comments.filter((c) => c.user === '测试观众').map((c) => ({ user: c.user, text: c.text }))[0], commentCount: (await bridge.probe()).commentCount }))
  }

  bridge.dispose()
  return cases
}

const killer = setTimeout(() => {
  if (OUT) writeFileSync(OUT, JSON.stringify({ error: '冒烟测试 90 秒没跑完' }))
  app.exit(2)
}, 90_000)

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
