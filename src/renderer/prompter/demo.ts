/**
 * 演示模式（网址带 ?demo=1）用的假状态：只由“演示开始时间”和“现在”决定，会自己变化。
 * 不经过 window.wzk，普通浏览器里也能打开看效果。
 */
import { PRODUCT_CARD_SECONDS, splitCardFacts, type ProductCardState } from '@shared/productCard'
import { PRODUCT_METRICS_STALE_MS, type ProductMetricsState, type RankedProductMetric } from '@shared/productMetrics'
import { PROMPTER_MESSAGE_MS, type PrompterMessage, type PrompterMessagesState } from '@shared/prompterMessage'
import { LIVE_COMMENTS_KEEP, ORDER_ALERT_KEEP, type LiveComment, type OrderAlert, type PrompterScreenState } from '@shared/prompterScreen'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type EngineState, type SessionConfig, type UpcomingItem } from '@shared/types'

export const DEMO_CONFIG: SessionConfig = {
  products: [
    { id: 'p1', cartIndex: 1, title: '纯棉圆领短袖T恤 男女同款 宽松百搭', shortName: '纯棉T恤', aliases: [], price: 59 },
    { id: 'p2', cartIndex: 2, title: '冰丝阔腿裤 夏季薄款垂感', shortName: '冰丝阔腿裤', aliases: [], price: 89 },
    { id: 'p3', cartIndex: 3, title: '经典款百搭小白鞋 透气板鞋', shortName: '小白鞋', aliases: [], price: 199 },
    { id: 'p4', cartIndex: 4, title: '防晒冰袖 两双装', aliases: [], price: 19.9 },
    { id: 'p5', cartIndex: 5, title: '真皮通勤托特包 大容量', shortName: '托特包', aliases: [], price: 299 }
  ],
  voice: DEFAULT_VOICE,
  timeline: [],
  levels: { F1: 'confirm', F2: 'hint', F3: 'confirm' },
  limits: DEFAULT_LIMITS,
  prompterScreen: {
    orderAlert: { enabled: true },
    liveComments: { enabled: true, showUser: true },
    obs: { enabled: true, mode: 'camera', source: '', fps: 10 }
  }
}

const SEC = 1000
const MIN = 60 * SEC

/** 演示开始时已经开播多久 */
const LIVE_OFFSET = 37 * MIN + 12 * SEC
/** 每 40 秒换一个讲解商品，最后 6 秒“没有讲解” */
const EXPLAIN_PERIOD = 40 * SEC
const EXPLAIN_GAP = 6 * SEC
/** 每 90 秒里有 12 秒是“已暂停” */
const PAUSE_PERIOD = 90 * SEC
const PAUSE_FROM = 70 * SEC
const PAUSE_LEN = 12 * SEC

const mod = (a: number, b: number): number => ((a % b) + b) % b

function record(partial: Partial<ActionRecord> & Pick<ActionRecord, 'id' | 'kind' | 'summary' | 'status' | 'createdAt'>): ActionRecord {
  return {
    feature: 'F3',
    level: 'confirm',
    reason: { type: 'timeline', ruleId: 'demo' },
    statusAt: partial.createdAt,
    ...partial
  }
}

/** 下一个“每 period 一次、从 offset 开始”的时刻（严格晚于 t） */
function nextTick(t: number, period: number, offset: number): number {
  return t + (period - mod(t - offset, period))
}

export function demoState(startedAt: number, now: number): EngineState {
  const t = Math.max(0, now - startedAt)
  const liveStartedAt = startedAt - LIVE_OFFSET

  // 1. 当前讲解：1 → 5 号轮换
  const explainSlot = Math.floor(t / EXPLAIN_PERIOD)
  const inGap = mod(t, EXPLAIN_PERIOD) >= EXPLAIN_PERIOD - EXPLAIN_GAP
  const cartIndex = (explainSlot % 5) + 1
  const product = DEMO_CONFIG.products.find((p) => p.cartIndex === cartIndex)
  const currentExplain = inGap ? undefined : { cartIndex, productId: product?.id, title: product?.title }

  // 2. 暂停
  const paused = mod(t, PAUSE_PERIOD) >= PAUSE_FROM && mod(t, PAUSE_PERIOD) < PAUSE_FROM + PAUSE_LEN

  // 3. 在线人数：缓慢起伏
  const onlineCount = Math.round(1200 + 380 * Math.sin(t / (47 * SEC)) + 120 * Math.sin(t / (9 * SEC)))

  // 4. 脚本：每 3 分钟发福袋，每 2 分钟提醒关注，每 4 分钟发券（其中一次被跳过）
  const lucky = nextTick(now, 3 * MIN, startedAt + 50 * SEC)
  const follow = nextTick(now, 2 * MIN, startedAt + 25 * SEC)
  const coupon = nextTick(now, 4 * MIN, startedAt + 100 * SEC)
  const upcoming: UpcomingItem[] = [
    { id: `lucky-${lucky}`, ruleId: 'lucky', dueAt: lucky, summary: '发福袋：粉丝专属福袋', skipped: false },
    { id: `follow-${follow}`, ruleId: 'follow', dueAt: follow, summary: '提醒点关注', skipped: false },
    { id: `coupon-${coupon}`, ruleId: 'coupon', dueAt: coupon, summary: '发券：满 199 减 30', skipped: Math.floor(coupon / (4 * MIN)) % 2 === 0 }
  ].filter((u) => u.dueAt - now <= 5 * MIN)

  // 5. 倒数 / 等确认：每 30 秒一轮，前 8 秒倒数改价，15–25 秒等确认讲解
  const pending: ActionRecord[] = []
  if (!paused) {
    const round = Math.floor(t / (30 * SEC))
    const inRound = mod(t, 30 * SEC)
    const roundStart = startedAt + round * 30 * SEC
    if (inRound < 8 * SEC) {
      pending.push(
        record({
          id: `flash-${round}`,
          kind: 'flashStart',
          feature: 'F1',
          level: 'auto',
          cartIndex: 3,
          fromPrice: 199,
          toPrice: 99,
          summary: '3 号小白鞋 即将改价 199 → 99',
          status: 'countdown',
          createdAt: roundStart,
          deadlineAt: roundStart + 8 * SEC
        })
      )
    } else if (inRound >= 15 * SEC && inRound < 25 * SEC) {
      pending.push(
        record({
          id: `grant-${round}`,
          kind: 'grantLuckyBag',
          targetName: '粉丝专属福袋',
          summary: '发福袋：粉丝专属福袋',
          status: 'pendingConfirm',
          createdAt: roundStart + 15 * SEC,
          deadlineAt: roundStart + 25 * SEC
        })
      )
    }
  }

  // 6. 给主播的提醒：每 45 秒一条脚本提醒；每 50 秒一条提示档“该切到 N 号了”
  const recent: ActionRecord[] = []
  const notices = ['福袋已发，提醒大家参与', '提醒大家点关注，关注后再领券', '介绍一下尺码，鞋码偏大半码', '回答一下发货时间：48 小时内发']
  const noticeSlot = Math.floor(t / (45 * SEC))
  recent.push(
    record({
      id: `notice-${noticeSlot}`,
      kind: 'prompterNotice',
      feature: 'F3',
      level: 'auto',
      summary: notices[noticeSlot % notices.length]!,
      status: 'succeeded',
      createdAt: startedAt + noticeSlot * 45 * SEC
    })
  )
  const hintSlot = Math.floor(t / (50 * SEC))
  const hintAt = startedAt + hintSlot * 50 * SEC + 20 * SEC
  if (hintAt <= now) {
    const target = ((hintSlot + 2) % 5) + 1
    recent.push(
      record({
        id: `hint-${hintSlot}`,
        kind: 'explain',
        feature: 'F2',
        level: 'hint',
        reason: { type: 'voice', text: `${target} 号链接`, verb: '讲解', cartIndex: target },
        cartIndex: target,
        summary: `讲解 ${target} 号`,
        status: 'hinted',
        createdAt: hintAt
      })
    )
  }
  recent.sort((a, b) => b.createdAt - a.createdAt)

  return {
    mode: paused ? 'paused' : 'running',
    pausedBy: paused ? 'button' : undefined,
    pausedAt: paused ? startedAt + Math.floor(t / PAUSE_PERIOD) * PAUSE_PERIOD + PAUSE_FROM : undefined,
    liveStartedAt,
    levels: DEMO_CONFIG.levels,
    currentExplain,
    onlineCount,
    upcoming,
    pending,
    recent,
    alerts: [],
    mic: { ok: true, level: 0.4, speaking: true }
  }
}

/** 演示用的“观众在问什么”：前 20 秒为空（看空状态），之后有几条 */
export function demoQuestions(startedAt: number, now: number): { text: string; count: number }[] {
  if (now - startedAt < 20 * SEC) return []
  const all = [
    { text: '小白鞋偏码吗？', count: 23 },
    { text: '什么时候发货？', count: 15 },
    { text: '福袋怎么参与？', count: 9 },
    { text: '阔腿裤有没有加长款？', count: 4 }
  ]
  const n = 2 + (Math.floor((now - startedAt) / (15 * SEC)) % 3)
  return all.slice(0, n)
}

/** 演示用的“近 5 分钟商品榜”：包含讲解中、正在起量、点高转化低，数字随时间平滑变化 */
export function demoProductMetrics(startedAt: number, now: number): ProductMetricsState {
  const t = Math.max(0, now - startedAt)
  const phase = Math.floor(t / (3 * SEC))
  const wave = (seed: number, amp: number): number => Math.round(amp * Math.sin(phase / 2 + seed))
  const explainSlot = Math.floor(t / EXPLAIN_PERIOD)
  const inGap = mod(t, EXPLAIN_PERIOD) >= EXPLAIN_PERIOD - EXPLAIN_GAP
  const currentCart = inGap ? undefined : (explainSlot % 5) + 1

  const raw: Omit<RankedProductMetric, 'rank'>[] = [
    {
      cartIndex: 3,
      title: '经典款百搭小白鞋 透气板鞋',
      explaining: currentCart === 3,
      clicks5m: Math.max(12, 48 + wave(0.2, 6)),
      clicksDelta: 11 + (phase % 5),
      clicksTrend: 'up',
      clickRatePct: 14.2,
      conversionRatePct: 4.18,
      conversionRateKind: 'click',
      clickConvertRatePct: 4.18,
      exposureConvertRatePct: 0.59,
      signal: { kind: 'surging', label: '正在起量', detail: '近5分钟点击 ↑11' }
    },
    {
      cartIndex: 5,
      title: '真皮通勤托特包 大容量',
      explaining: currentCart === 5,
      clicks5m: Math.max(10, 39 + wave(1.1, 4)),
      clicksDelta: 6,
      clicksTrend: 'up',
      clickRatePct: 12.6,
      conversionRatePct: 0.72,
      conversionRateKind: 'click',
      clickConvertRatePct: 0.72,
      exposureConvertRatePct: 0.09,
      signal: { kind: 'highClickLowConvert', label: '点高转化低', detail: '点击 39 · 转化 0.72%' }
    },
    {
      cartIndex: 1,
      title: '纯棉圆领短袖T恤 男女同款 宽松百搭',
      explaining: currentCart === 1,
      clicks5m: Math.max(6, 24 + wave(2.0, 3)),
      clicksDelta: -2,
      clicksTrend: 'down',
      clickRatePct: 9.84,
      conversionRatePct: 3.12,
      conversionRateKind: 'click',
      clickConvertRatePct: 3.12,
      exposureConvertRatePct: 0.31
    },
    {
      cartIndex: 2,
      title: '冰丝阔腿裤 夏季薄款垂感',
      explaining: currentCart === 2,
      clicks5m: Math.max(4, 17 + wave(2.8, 2)),
      clicksDelta: 0,
      clicksTrend: 'flat',
      clickRatePct: 8.15,
      conversionRatePct: 2.65,
      conversionRateKind: 'click',
      clickConvertRatePct: 2.65,
      exposureConvertRatePct: 0.22
    },
    {
      cartIndex: 4,
      title: '防晒冰袖 两双装',
      explaining: currentCart === 4,
      clicks5m: Math.max(2, 11 + wave(3.6, 2)),
      clicksDelta: 3,
      clicksTrend: 'up',
      clickRatePct: 6.4,
      conversionRatePct: 1.95,
      conversionRateKind: 'click',
      clickConvertRatePct: 1.95,
      exposureConvertRatePct: 0.12
    }
  ]

  const ranking: RankedProductMetric[] = [...raw]
    .sort((a, b) => b.clicks5m - a.clicks5m || a.cartIndex - b.cartIndex)
    .map((item, idx) => ({ ...item, rank: idx + 1 }))

  return {
    connected: true,
    tab: 'cart',
    lastSampleAt: now - 2_000,
    lastNonEmptyAt: now - 2_000,
    columns: {
      hasClicks5m: true,
      hasClickRate: true,
      hasClickConvertRate: true,
      hasExposureConvertRate: true
    },
    conversionRateKind: 'click',
    ranking,
    totalRows: ranking.length,
    staleAfterMs: PRODUCT_METRICS_STALE_MS
  }
}

/** 每 3 秒来一条评论；演示一开始就当作已经聊了一会儿 */
const COMMENT_PERIOD = 3 * SEC
const COMMENTS_BEFORE = 12
/** 每 22 秒来一单，第 6 秒来第一单 */
const ORDER_PERIOD = 22 * SEC
const ORDER_FROM = 6 * SEC

const DEMO_COMMENTS: Pick<LiveComment, 'user' | 'text'>[] = [
  { user: '山里的风', text: '主播好' },
  { user: '小满不吃糖', text: '小白鞋偏码吗？平时穿 38' },
  { user: '一只橘子', text: '3 号链接有黑色吗' },
  { user: '早睡第九天', text: '已拍，什么时候发货' },
  { user: '云朵工厂', text: '阔腿裤会不会很长，我 155 能穿吗，有没有加短的版本，想配小白鞋穿，另外洗了会不会缩水' },
  { text: '来了来了' },
  { user: '晚风吹过南边的小山坡上那棵树', text: '有运费险吗' },
  { user: '阿柚', text: '托特包能装 14 寸电脑吗' },
  { user: '半糖去冰', text: '想看上身效果' },
  { user: '今天也要开心', text: 'T 恤透不透' }
]

const DEMO_ORDERS: Pick<OrderAlert, 'orders' | 'amountYuan' | 'cartIndexes'>[] = [
  { orders: 2, amountYuan: 398, cartIndexes: [3] },
  { orders: 1, amountYuan: 59, cartIndexes: [1] },
  { orders: 5, amountYuan: 615.9, cartIndexes: [2, 4, 5] },
  { orders: 1 }
]

/** 演示用的 OBS 画面状态、下单提示、实时评论 */
export function demoPrompterScreen(startedAt: number, now: number): PrompterScreenState {
  const t = Math.max(0, now - startedAt)
  const lastComment = Math.floor(t / COMMENT_PERIOD)
  const comments: LiveComment[] = []
  for (let i = Math.max(-COMMENTS_BEFORE, lastComment - LIVE_COMMENTS_KEEP + 1); i <= lastComment; i++) {
    comments.push({ id: `demo-comment-${i}`, at: startedAt + i * COMMENT_PERIOD, ...DEMO_COMMENTS[mod(i, DEMO_COMMENTS.length)]! })
  }

  const recent: OrderAlert[] = []
  let totalOrders = 128
  let totalYuan = 23_400
  for (let i = 0; ORDER_FROM + i * ORDER_PERIOD <= t; i++) {
    const order = DEMO_ORDERS[i % DEMO_ORDERS.length]!
    recent.unshift({ id: `demo-order-${i}`, at: startedAt + ORDER_FROM + i * ORDER_PERIOD, ...order })
    totalOrders += order.orders ?? 0
    totalYuan += order.amountYuan ?? 0
  }

  return {
    orders: { status: 'ready', totalOrders, totalYuan, recent: recent.slice(0, ORDER_ALERT_KEEP) },
    comments: { enabled: true, live: true, comments },
    obs: { state: 'ok', sourceName: '直播场景' }
  }
}

/** 每 2 分钟一轮：先来一条普通的，再来一条紧急的，紧急的还在时又来一条普通的 */
const MESSAGE_PERIOD = 2 * MIN
const DEMO_MESSAGES: (Pick<PrompterMessage, 'text' | 'level'> & { from: number })[] = [
  { from: 10 * SEC, text: '语速放慢一点', level: 'normal' },
  { from: 45 * SEC, text: '价格说错了，先更正', level: 'urgent' },
  { from: 60 * SEC, text: '回答一下尺码，很多人在问', level: 'normal' }
]

/** 演示用的中控发来的话 */
export function demoPrompterMessages(startedAt: number, now: number): PrompterMessagesState {
  const round = Math.floor(Math.max(0, now - startedAt) / MESSAGE_PERIOD)
  const messages = DEMO_MESSAGES.map(({ from, text, level }, i): PrompterMessage => {
    const at = startedAt + round * MESSAGE_PERIOD + from
    return { id: `demo-message-${round}-${i}`, text, level, at, until: at + PROMPTER_MESSAGE_MS[level] }
  })
  return { screenOpen: true, messages: messages.filter((m) => m.at <= now && now < m.until).reverse() }
}

/** 每轮商品讲到 3 号、开讲 8 秒时弹一次商品信息 */
export function demoProductCard(startedAt: number, now: number): ProductCardState {
  const round = 5 * EXPLAIN_PERIOD
  const at = startedAt + Math.floor(Math.max(0, now - startedAt) / round) * round + 2 * EXPLAIN_PERIOD + 8 * SEC
  const until = at + PRODUCT_CARD_SECONDS.default * SEC
  if (now < at || now >= until) return { screenOpen: true, card: null }
  const facts = splitCardFacts([
    { label: '颜色', value: '白色、米色' },
    { label: '鞋面材料', value: '头层牛皮' },
    { label: '内里材料', value: '猪皮' },
    { label: '内里加绒', value: '不加绒' },
    { label: '大底材料', value: '橡胶' },
    { label: '跟高', value: '3.5 厘米' },
    { label: '尺码范围', value: '35-40' },
    { label: '尺码建议', value: '按平时的码拍，脚背高拍大一码' }
  ])
  return { screenOpen: true, card: { id: `demo-card-${at}`, cartIndex: 3, name: '经典款百搭小白鞋', styleNo: 'DEMO-01', ...facts, at, until } }
}
