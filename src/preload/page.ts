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
import { PAGE_CHANNELS_EX, PAGE_REPLY_CHANNEL, type PageReply, type PageRequest } from './page/protocol'

const explainOnly = process.argv.includes('--wzk-explain-only')
const agent = createPageAgent({
  explainOnly,
  browseOnly: process.argv.includes('--wzk-browse-only'),
  frameReportMs: explainOnly ? 500 : undefined,
  throttleMs: process.argv.includes('--wzk-browse-only') ? 2000 : undefined,
  window,
  document,
  geometry: browserGeometry(window),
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
    // 定位滚入后（尤其是高缩放或横向滚动容器）等一帧排版与滚动钳位落定，再按只读方式复读最终坐标，避免点击前重检因帧间漂移误拒。
    if (channel === PAGE_CHANNELS.locate && reply.ok && agent.reader.scrollEpoch() !== beforeScroll && request.payload && typeof request.payload === 'object') {
      const finish = (): void => {
        let settled: PageReply
        try {
          settled = { id: request.id, ok: true, result: agent.handle(channel, { ...(request.payload as Record<string, unknown>), passive: true }) }
        } catch (error) {
          settled = { id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }
        }
        ipcRenderer.send(PAGE_REPLY_CHANNEL, settled)
      }
      const timer = setTimeout(() => { cancelAnimationFrame(frame); finish() }, 200)
      const frame = requestAnimationFrame(() => { clearTimeout(timer); finish() })
      return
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
