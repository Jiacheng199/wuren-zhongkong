/** 排版测试用的页面：按测试给的内容画出提词屏，再量每一块在屏幕上露出多少（见 layout.test.ts） */
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { splitCardFacts } from '@shared/productCard'
import type { ProductFact } from '@shared/productCatalog'
import type { PrompterMessage } from '@shared/prompterMessage'
import type { OrderAlert } from '@shared/prompterScreen'
import type { ActionRecord } from '@shared/types'
import '../../../shared.css'
import '../../prompter.css'
import '../../comments/comments.css'
import { demoCommentState } from '../../comments/demo'
import { DEMO_CONFIG, demoProductMetrics, demoPrompterScreen, demoState } from '../../demo'
import { Prompter } from '../../Prompter'

export interface Scene {
  name: string
  w: number
  h: number
  /** OBS 画面是竖的还是横的；不写 = 没开 */
  obs?: 'tall' | 'wide'
  /** 默认开；多行文字 = 最后几条换成这些 */
  comments?: boolean | string[]
  rank?: boolean
  /** 商品榜五列都开，带大盘概况条 */
  wideRank?: boolean
  /** 旧版主程序：三块都没有 */
  old?: boolean
  pending?: string[]
  notices?: string[]
  order?: Partial<OrderAlert>
  noData?: boolean
  /** 正在播的素材名，还剩 2 秒 */
  media?: string
  /** 中控发来的话：[文字, 级别] */
  messages?: [string, PrompterMessage['level']][]
  /** 观众问题和标红评论一共几条标红 */
  flags?: number
  paused?: boolean
  /** 弹着商品信息：名称、货号、资料 */
  card?: { name: string; styleNo?: string; facts: ProductFact[] }
  /** 这张卡先画成另一个序号，再改成现在的（弹着的时候商品在列表里挪了位置） */
  moved?: boolean
}

/** 屏上的一块：seen = 露出来的面积占它自己的百分之几 */
export interface Seen {
  what: string
  text: string
  seen: number
  /** 字号（像素） */
  px: number
  box: { left: number; top: number; right: number; bottom: number }
}

const NOW = 1_700_000_070_000
const START = NOW - 70_000

function props(s: Scene, cartIndex = 12): Parameters<typeof Prompter>[0] {
  const base = demoState(START, NOW)
  const record = (over: Partial<ActionRecord>): ActionRecord => ({ ...base.recent[0]!, ...over })
  const screen = demoPrompterScreen(START, NOW)
  const said = Array.isArray(s.comments) ? s.comments : []
  const list = screen.comments.comments
  said.forEach((text, i) => Object.assign(list[list.length - said.length + i]!, { text, user: '昵称特别长的观众'.repeat(4).slice(0, 30) }))
  const metrics = demoProductMetrics(START, NOW)
  if (s.wideRank) Object.assign(metrics, { overview: { onlineCount: 1284, productClicks: 5310, orderCount: 128, gmvYuan: 23_400 }, ranking: metrics.ranking.map((r) => ({ ...r, gmvYuan: 12_500, stock: 1200 })) })
  const flagged = Array.from({ length: s.flags ?? 1 }, (_, i) => ({ id: `f${i}`, at: NOW, user: '观众', text: '是不是假货啊，别是骗子', reasons: ['敏感词：假货'] }))
  return {
    state: {
      ...base,
      mode: s.paused ? 'paused' : 'running',
      pending: (s.pending ?? []).map((summary, i) => record({ id: `p${i}`, kind: 'explain', summary, status: 'pendingConfirm', createdAt: NOW, deadlineAt: NOW + (20 + i) * 1000 })),
      recent: (s.notices ?? []).map((summary, i) => record({ id: `n${i}`, kind: 'prompterNotice', summary, status: 'succeeded', createdAt: NOW - 1000 - i }))
    },
    config: {
      ...DEMO_CONFIG,
      prompterProductRank: {
        enabled: s.rank !== false,
        topN: 5,
        highlightSignals: true,
        ...(s.wideRank ? { collectFields: { clicks5m: true, clickRate: true, conversionRate: true, gmv: true, stock: true, overview: true } } : {})
      },
      prompterScreen: { ...DEMO_CONFIG.prompterScreen!, obs: { ...DEMO_CONFIG.prompterScreen!.obs, enabled: s.obs !== undefined } }
    },
    comments: { ...demoCommentState(NOW - 80_000, NOW), flagged },
    mediaEnding: s.media ? { playId: 'm', name: s.media, endsAt: NOW + 2000 } : undefined,
    messages: { screenOpen: true, messages: (s.messages ?? []).map(([text, level], i) => ({ id: `c${i}`, text, level, at: NOW - 1000 - i, until: NOW + 15_000 })) },
    productMetrics: metrics,
    screen: s.old
      ? null
      : {
          orders: s.noData ? { status: 'noData', recent: [] } : { status: 'ready', recent: s.order ? [{ id: 'o', at: NOW - 1000, ...s.order }] : [] },
          comments: s.comments === false ? { enabled: false, live: true, comments: [] } : screen.comments,
          obs: { state: 'ok', sourceName: s.obs }
        },
    ...(s.card ? { productCard: { screenOpen: true, card: { id: 'card', cartIndex, name: s.card.name, ...(s.card.styleNo ? { styleNo: s.card.styleNo } : {}), ...splitCardFacts(s.card.facts), at: NOW - 1000, until: NOW + 4000 } } } : {}),
    now: NOW
  }
}

/** 最后一层裁切它的框以外、窗口以外的都不算露出来 */
function look(el: Element, what: string): Seen {
  const own = el.getBoundingClientRect()
  const box = { left: own.left, top: own.top, right: own.right, bottom: own.bottom }
  const cut = (r: { left: number; top: number; right: number; bottom: number }): void => {
    box.left = Math.max(box.left, r.left)
    box.top = Math.max(box.top, r.top)
    box.right = Math.max(box.left, Math.min(box.right, r.right))
    box.bottom = Math.max(box.top, Math.min(box.bottom, r.bottom))
  }
  cut({ left: 0, top: 0, right: innerWidth, bottom: innerHeight })
  for (let p = el.parentElement; p; p = p.parentElement) {
    const style = getComputedStyle(p)
    if (style.display !== 'contents' && style.overflow !== 'visible') cut(p.getBoundingClientRect())
  }
  const area = own.width * own.height
  return { what, text: el.textContent ?? '', px: parseFloat(getComputedStyle(el).fontSize), seen: area > 0 ? Math.round((100 * (box.right - box.left) * (box.bottom - box.top)) / area) : 0, box }
}

const WHAT = {
  top: '.pp-top',
  message: '.pm-item',
  current: '.pp-current',
  pending: '.pp-pending',
  notice: '.pp-notice',
  order: '.ps-order, .ps-order-nodata',
  obs: '.ps-obs',
  comments: '.ps-comments',
  comment: '.ps-comment',
  rank: '.pp-rank',
  rankRow: '.pp-rank-row',
  questions: '.pp-questions',
  question: '.pc-q',
  flag: '.pc-flag',
  next: '.pp-next',
  countdown: '.pp-media-countdown',
  card: '.pi',
  cardHead: '.pi-head',
  cardKey: '.pi-key dd',
  cardMore: '.pi-more > .pi-fact:not([hidden])',
  cardNumber: '.pi-fact:not([hidden]) .pi-num'
}

const root = createRoot(document.getElementById('root')!)

Object.assign(window, {
  show: (scene: Scene) => {
    for (const n of scene.moved ? [13, 12] : [12]) flushSync(() => root.render(<Prompter key={scene.name} {...props(scene, n)} />))
  },
  measure: (): Seen[] => {
    for (const a of document.getAnimations()) a.finish()
    return Object.entries(WHAT).flatMap(([what, selector]) => [...document.querySelectorAll(selector)].map((el) => look(el, what)))
  }
})
