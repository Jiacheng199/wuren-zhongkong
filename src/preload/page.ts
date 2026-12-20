/**
 * 页面适配层入口：只在内置浏览器里的百应中控台 / 抖店后台页面运行。
 * 约定见 @shared/adapter，补充约定见 ./page/protocol。
 *
 * 这里只做收发消息的接线，逻辑都在 ./page/ 里：
 * - 只读页面、找元素位置；不调用 element.click()。点击由主进程按坐标发出。
 * - 规则由主进程下发（PAGE_CHANNELS.setRules）；页面每次加载完会上报 ready，主进程收到后重新下发。
 */
import { ipcRenderer } from 'electron'
import { PAGE_CHANNELS } from '@shared/adapter'
import { createPageAgent } from './page/agent'
import { browserGeometry } from './page/geometry'
import { PAGE_CHANNELS_EX, PAGE_REPLY_CHANNEL, type PageReply, type PageRequest } from './page/protocol'

const explainOnly = process.argv.includes('--wzk-explain-only')
const agent = createPageAgent({
  explainOnly,
  browseOnly: process.argv.includes('--wzk-browse-only'),
  frameReportMs: explainOnly ? 500 : undefined,
  window,
  document,
  geometry: browserGeometry(window),
  send: (channel, payload) => ipcRenderer.send(channel, payload)
})

// 主进程 → 页面：一问一答。主进程发 { id, payload }，这里带同一个 id 回 PAGE_REPLY_CHANNEL
for (const channel of [...Object.values(PAGE_CHANNELS), ...Object.values(PAGE_CHANNELS_EX)]) {
  ipcRenderer.on(channel, (_event, request: PageRequest) => {
    let reply: PageReply
    try {
      reply = { id: request.id, ok: true, result: agent.handle(channel, request.payload) }
    } catch (error) {
      reply = { id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    // 隐藏视图中的虚拟列表可能到下一帧才换行，不能让后续滚动越过尚未画出的商品。
    if (channel === PAGE_CHANNELS_EX.scrollCart && reply.ok && reply.result && typeof request.payload === 'object') {
      const timer = setTimeout(() => { cancelAnimationFrame(frame); ipcRenderer.send(PAGE_REPLY_CHANNEL, reply) }, 1100)
      const frame = requestAnimationFrame(() => { clearTimeout(timer); ipcRenderer.send(PAGE_REPLY_CHANNEL, reply) })
      return
    }
    ipcRenderer.send(PAGE_REPLY_CHANNEL, reply)
  })
}

agent.start()
