/**
 * 页面适配层入口：只在内置浏览器里的百应中控台 / 抖店后台页面运行。
 * 约定见 @shared/adapter，补充约定见 ./page/protocol。
 *
 * 这里只做收发消息的接线，逻辑都在 ./page/ 里：
 * - 只读页面、找元素位置；不调用 element.click()。点击由主进程按坐标发出。
 * - 规则由主进程下发（PAGE_CHANNELS.setRules）；页面每次加载完会上报 ready，主进程收到后重新下发。
 */
import { ipcRenderer } from 'electron'
import { isLogin } from '@shared/webTabs'
import { PAGE_CHANNELS } from '@shared/adapter'
import { createPageAgent } from './page/agent'
import { browserGeometry } from './page/geometry'
import { createFrameGate, FRAME_WAIT_MS, stalePosition } from './page/frameGate'
import { PAGE_CHANNELS_EX, PAGE_REPLY_CHANNEL, type LocateResultEx, type PageReply, type PageRequest } from './page/protocol'

const explainOnly = process.argv.includes('--wzk-explain-only')
const gate = createFrameGate({
  requestFrame: (cb) => requestAnimationFrame(cb),
  setTimeout: (cb, ms) => setTimeout(cb, ms),
  clearTimeout: (h) => clearTimeout(h as number),
  now: () => Date.now()
})
const geometry = browserGeometry(window)
const agent = createPageAgent({
  explainOnly,
  browseOnly: process.argv.includes('--wzk-browse-only'),
  frameReportMs: explainOnly ? 500 : undefined,
  throttleMs: process.argv.includes('--wzk-browse-only') ? 2000 : undefined,
  window,
  document,
  // 找按钮、读商品列表时东西不在屏幕里都会自己滚进来，两处都从这里过，不会漏记
  geometry: { ...geometry, scrollIntoView: (el) => { geometry.scrollIntoView(el); gate.scrolled() } },
  animationFrame: (cb) => requestAnimationFrame(() => { gate.drew(); cb() }),
  send: (channel, payload) => ipcRenderer.send(channel, payload)
})

// 主进程 → 页面：一问一答。主进程发 { id, payload }，这里带同一个 id 回 PAGE_REPLY_CHANNEL
const channels = process.argv.includes('--wzk-browse-only')
  ? [PAGE_CHANNELS.setRules, PAGE_CHANNELS.snapshot]
  : [...Object.values(PAGE_CHANNELS), ...Object.values(PAGE_CHANNELS_EX)]
for (const channel of channels) {
  ipcRenderer.on(channel, (_event, request: PageRequest) => {
    const beforeScroll = channel === PAGE_CHANNELS.locate ? agent.reader.scrollEpoch() : 0
    let reply: PageReply
    try {
      reply = { id: request.id, ok: true, result: agent.handle(channel, request.payload) }
    } catch (error) {
      reply = { id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    if ((channel === PAGE_CHANNELS_EX.scrollCart || channel === PAGE_CHANNELS_EX.restoreScroll) && reply.ok && reply.result) gate.scrolled()
    if (channel === PAGE_CHANNELS.locate && reply.ok && request.payload && typeof request.payload === 'object') {
      const target = request.payload as { type?: string; passive?: boolean; before?: number }
      const scrolled = agent.reader.scrollEpoch() !== beforeScroll
      // 滚过之后（滚进按钮、挪动或滚动列表）要等页面真的画出一帧，再按只读方式复读坐标：滚动事件和列表重画都在下一帧，
      // 之前读到的位置是旧的，照着点会点偏。一直没有新的一帧就不给能点的坐标（RD-0086）。
      // 保护弹窗、评论回复框不跟着列表滚动，滚过不用等；但页面已经停止刷新时一样要等到新的一帧（RD-0026）。
      // 软件只会点隐藏的原页（主进程带 before 或 passive 来问）和独立后台页。
      // 剩下的只有联调的单页模式在用：窗口没显示过，一帧都不出，照旧最多等 200 毫秒。
      const inList = target.type === 'explainButton' || target.type === 'cartButton'
      const strict = explainOnly || target.before !== undefined || target.passive === true
      if (scrolled || (strict && (gate.stopped() || (inList && gate.pending())))) {
        gate.wait((drawn) => {
          let settled: PageReply
          try {
            const result = agent.handle(channel, { ...target, passive: true }) as LocateResultEx
            settled = { id: request.id, ok: true, result: drawn || !strict ? result : stalePosition(result) }
          } catch (error) {
            settled = { id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }
          }
          ipcRenderer.send(PAGE_REPLY_CHANNEL, settled)
        }, strict ? FRAME_WAIT_MS : 200)
        return
      }
    }
    // 隐藏视图中的虚拟列表可能到下一帧才换行，不能让后续滚动越过尚未画出的商品。
    if (channel === PAGE_CHANNELS_EX.scrollCart && reply.ok && reply.result && typeof request.payload === 'object') {
      const timer = setTimeout(() => { cancelAnimationFrame(frame); ipcRenderer.send(PAGE_REPLY_CHANNEL, reply) }, 1100)
      const frame = requestAnimationFrame(() => { clearTimeout(timer); ipcRenderer.send(PAGE_REPLY_CHANNEL, reply) })
      return
    }
    if (channel === PAGE_CHANNELS_EX.restoreScroll && reply.ok && reply.result) {
      const timer = setTimeout(() => { cancelAnimationFrame(frame); ipcRenderer.send(PAGE_REPLY_CHANNEL, reply) }, 150)
      const frame = requestAnimationFrame(() => { clearTimeout(timer); ipcRenderer.send(PAGE_REPLY_CHANNEL, reply) })
      return
    }
    ipcRenderer.send(PAGE_REPLY_CHANNEL, reply)
  })
}

agent.start()

// 普通链接在浏览器开始导航前分流，避免原工作页收到加载信号而中断控制。
// 站内锚点、登录和网页自己已处理的点击保持原样。
if (process.argv.includes('--wzk-web-tabs') && !explainOnly && window.top === window) {
  window.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0) return
    const link = event.composedPath().find((el): el is HTMLAnchorElement => el instanceof HTMLAnchorElement)
    if (!link || !link.href || link.hasAttribute('download') || (link.target && link.target !== '_self')) return
    const here = new URL(location.href)
    const url = URL.parse(link.href)
    if (!url || !['https:', 'file:'].includes(url.protocol) || isLogin(here) || isLogin(url)) return
    if (url.origin === here.origin && url.pathname === here.pathname && url.search === here.search) return
    event.preventDefault()
    ipcRenderer.send('tabs:link', url.href)
  })
}
