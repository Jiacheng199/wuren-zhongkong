/**
 * 演示模式（网址带 ?demo=1）：不连引擎，用一份会自己变化的假状态。
 * 只给单独开发和截图用，正式运行时不会走到这里。时间全部由调用方传入，方便用假时钟测试。
 */
import type { ConfigFocus, ConfigSection, WindowName } from '@shared/ipc'
import type { ProductCardApi, ProductCardState } from '@shared/productCard'
import type { PrompterMessagesApi, PrompterMessagesState } from '@shared/prompterMessage'
import type { ActionRecord, ActionRequest, Alert, CartReadStatus, CartRow, EngineState, LogEntry, PageWindowState, TakeoverSource, UpcomingItem } from '@shared/types'
import { createPrompterMessages } from '../../main/prompter/messages'
import { createProductCards } from '../../main/prompter/productCard'

export interface ConsoleActions {
  takeover(): void
  resume(): void
  confirm(id: string): void
  cancel(id: string): void
  skipUpcoming(id: string): void
  /** section 只对 config 有用：打开后停在哪一页 */
  openWindow(name: WindowName, section?: ConfigSection, focus?: ConfigFocus): void
  /** 手动校正开播时间：现在已经播了多少分钟（0–1440） */
  setLiveElapsedMinutes(minutes: number): void
  /** 停止持续讲解（不再自动续弹“弹出讲解卡”） */
  stopKeepExplain(): void
  /** 操作台：运营点某一行的“讲解”，软件代点（不出卡片）。结果之后出现在最近操作里 */
  explainNow(cartIndex: number): Promise<{ ok: boolean; message?: string }>
  /** 关掉一条告警（只是不再显示） */
  dismissAlert(id: string): Promise<{ ok: boolean; message?: string }>
}

export interface Demo {
  getState(): EngineState
  /** 推进到 now：到期的确认作废、倒数执行、生成新的待确认和脚本动作 */
  tick(now: number): void
  subscribe(listener: (state: EngineState) => void): () => void
  actions(now: () => number): ConsoleActions
  /** 按指定来源暂停（演示“调出百应页面”自动暂停用） */
  pause(source: TakeoverSource, at: number): void
  /** 操作台演示：商品列表读到了前几个（模拟没读全、读全部商品时一点点变长） */
  setCartCount(count: number): void
  getCartCount(): number
}

const SECTION_NAME: Record<ConfigSection, string> = { products: '商品', explain: '讲解', comments: '评论回复', media: '播素材', prompter: '提词屏', script: '直播脚本', ai: 'AI 模型', computer: '这台电脑' }

const CONFIRM_SEC = 10
/** 演示里续弹间隔取短一点，方便看倒计时走完（正式默认是配置里的间隔，不低于 10 秒） */
const KEEP_INTERVAL_MS = 30_000

const POP_REQUEST = { kind: 'explainPop', feature: 'F2', level: 'confirm' } as const
const COUNTDOWN_SEC = 3

const CONFIRM_SAMPLES: ActionRequest[] = [
  { kind: 'explain', feature: 'F2', level: 'confirm', cartIndex: 3, summary: '讲解 3 号 小白鞋', reason: { type: 'voice', text: '来看 3 号链接', verb: '来看', cartIndex: 3 } },
  { kind: 'flashStart', feature: 'F1', level: 'confirm', cartIndex: 5, fromPrice: 199, toPrice: 89, summary: '5 号 羊毛围巾 改价 199 → 89（降 55%，需人工确认）', reason: { type: 'timeline', ruleId: 'r-flash', ruleName: '整点秒杀' } },
  { kind: 'explain', feature: 'F2', level: 'confirm', cartIndex: 8, summary: '讲解 8 号 保温杯', reason: { type: 'voice', text: '讲解 8 号链接', verb: '讲解', cartIndex: 8 } }
]

/** 回复评论：评论助手匹配到标准答案，运营确认后才发（第 9 条） */
const REPLY_SAMPLES: ActionRequest[] = [
  {
    kind: 'replyComment',
    feature: 'F4',
    level: 'confirm',
    replyText: '亲，下单后 48 小时内发货，默认中通快递，偏远地区可能慢 1–2 天，下单后可以在订单里看物流哦～',
    summary: '回复评论：什么时候发货',
    reason: { type: 'comment', text: '主播，今天拍的什么时候发货啊？', nickname: '小鹿乱撞', answerId: 'a-ship' }
  },
  {
    kind: 'replyComment',
    feature: 'F4',
    level: 'confirm',
    replyText: '@橘子汽水 这款是网面鞋，建议手洗或者装洗衣袋轻柔机洗，别暴晒，阴干就好～',
    summary: '回复评论：能不能机洗（模型起草）',
    reason: { type: 'comment', text: '这个鞋能机洗吗', nickname: '橘子汽水', byModel: true }
  },
  {
    kind: 'replyComment',
    feature: 'F4',
    level: 'confirm',
    replyText: '3 号小白鞋偏大半码，平时穿 38 的建议拍 37.5，脚背高的拍正常码～',
    summary: '回复评论：尺码怎么选',
    reason: { type: 'comment', text: '3号鞋子偏大还是偏小，我平时38', nickname: '橘子汽水', answerId: 'a-size' }
  },
  {
    kind: 'replyComment',
    feature: 'F4',
    level: 'auto',
    replyText: '支持 7 天无理由退换，运费险已经帮大家买好了，放心拍～',
    summary: '回复评论：能不能退换',
    reason: { type: 'comment', text: '不合适能退吗', nickname: '用户8812', answerId: 'a-return' }
  }
]

/** 听到口令直接讲解（第 13 条）：语音触发、档位 auto，不出确认卡片直接执行 */
const DIRECT_SAMPLES: ActionRequest[] = [
  { kind: 'explain', feature: 'F2', level: 'auto', cartIndex: 5, summary: '讲解 5 号 羊毛围巾', reason: { type: 'voice', text: '我现在给大家介绍一下 5 号链接', verb: '介绍', cartIndex: 5 } },
  { kind: 'explain', feature: 'F2', level: 'auto', cartIndex: 2, summary: '讲解 2 号 运动袜', reason: { type: 'voice', text: '来看 2 号链接', verb: '来看', cartIndex: 2 } }
]

const COUNTDOWN_SAMPLES: ActionRequest[] = [
  { kind: 'grantLuckyBag', feature: 'F3', level: 'auto', targetName: '粉丝福袋', summary: '发放福袋「粉丝福袋」', reason: { type: 'timeline', ruleId: 'r-bag', ruleName: '每 10 分钟发福袋' } },
  { kind: 'grantCoupon', feature: 'F3', level: 'auto', targetName: '满 99 减 10', summary: '发放优惠券「满 99 减 10」', reason: { type: 'timeline', ruleId: 'r-coupon', ruleName: '在线超 500 人发券' } }
]

/** 讲解选了倒数自动（第 17 条） */
const AUTO_EXPLAIN_SAMPLES: ActionRequest[] = [
  { kind: 'explain', feature: 'F2', level: 'auto', cartIndex: 5, summary: '讲解 5 号 羊毛围巾', reason: { type: 'voice', text: '来看 5 号链接', verb: '来看', cartIndex: 5 } },
  { kind: 'explain', feature: 'F2', level: 'auto', cartIndex: 8, summary: '讲解 8 号 保温杯', reason: { type: 'voice', text: '讲解 8 号链接', verb: '讲解', cartIndex: 8 } }
]

const UPCOMING_SAMPLES = [
  { ruleId: 'r-bag', summary: '发放福袋「粉丝福袋」' },
  { ruleId: 'r-notice', summary: '提词：提醒主播讲售后政策' },
  { ruleId: 'r-flash', summary: '5 号 羊毛围巾 恢复原价 199' },
  { ruleId: 'r-coupon', summary: '发放优惠券「满 99 减 10」' }
]

/** 演示的商品表：56 个商品，模拟中控台购物车 */
const DEMO_TITLES = ['连衣裙', '运动袜', '小白鞋', '帆布包', '羊毛围巾', '防晒衣', '遮阳帽', '保温杯', '加绒卫衣', '牛仔裤', '真丝睡衣', '羽绒马甲', '针织开衫', '老爹鞋', '双肩包', '冰丝袖套', '雪地靴', '围巾手套套装', '儿童外套', '情侣卫衣']
export function demoCart(currentIndex: number | undefined): CartRow[] {
  return Array.from({ length: 56 }, (_, i) => {
    const n = i + 1
    const base = DEMO_TITLES[i % DEMO_TITLES.length]!
    return {
      cartIndex: n,
      productId: `p${n}`,
      title: n === 37 ? '【爆款】加厚加绒连帽卫衣 男女同款宽松百搭秋冬外套' : i < DEMO_TITLES.length ? base : `${base} ${Math.floor(i / DEMO_TITLES.length) + 1} 代`,
      price: [59, 79, 99, 129, 9.9, 199][n % 6],
      explaining: n === currentIndex
    }
  })
}

/** 演示开场时商品列表只读到前 41 个（页面一共 56 个），用来演示“没读全”和“读全部商品” */
export const DEMO_CART_TOTAL = 56
export const DEMO_CART_INITIAL = 41

export interface DemoOptions {
  /** 商品列表一直不更新（演示“可能不是最新”） */
  cartStale?: boolean
  /** many：告警很多，看会不会把别的挤没；none：没有告警 */
  alerts?: 'many' | 'none'
  /** 改价、福袋和券只提示，脚本里也没有它们（平时的样子） */
  usual?: boolean
  /** 讲解是倒数自动（默认是确认，另外开着直接讲） */
  explainAuto?: boolean
}

/** 演示“告警很多”时另外加的几条 */
const MORE_ALERTS: Pick<Alert, 'code' | 'feature' | 'message'>[] = [
  { code: 'verifyMismatch', feature: 'F2', message: '讲解 2 号 运动袜：点完回读页面，对不上；已停止这个商品后续的自动执行' },
  { code: 'asrError', feature: 'F2', message: '语音识别断开了，正在重连，口令暂时听不到' },
  { code: 'voiceJudgeDown', feature: 'F2', message: '判断讲解口令的模型（qwen-plus）：没按时答，等了 1.5 秒还没答完（上限 1.5 秒）。多半是这个模型太慢，换个快的。现在只按规则判断' },
  { code: 'mediaPlayFailed', feature: 'F5', message: '素材“下单提示”没播成：输出设备找不到' }
]

export function createDemo(start: number, options: DemoOptions = {}): Demo {
  let seq = 0
  const id = (p: string): string => `${p}-${++seq}`
  const listeners = new Set<(s: EngineState) => void>()

  const record = (req: ActionRequest, at: number, patch: Partial<ActionRecord>): ActionRecord => ({
    ...req,
    id: id('act'),
    createdAt: at,
    statusAt: at,
    status: 'hinted',
    ...patch
  })

  // 开场就有各种结果的最近操作，方便截图
  // 3 号已成功续弹 3 次，最近操作只显示中间那次失败。
  const old = start - 160_000
  const failedPop = (cartIndex: number, title: string | undefined, round: number, at: number): ActionRecord =>
    record(
      { ...POP_REQUEST, cartIndex, summary: `续弹讲解卡 ${cartIndex} 号 ${title ?? ''}`.trim(), reason: { type: 'keepExplain', cartIndex, round } },
      at, { status: 'failed', detail: '点击后回查：没看到讲解卡' }
    )
  const history: ActionRecord[] = [
    failedPop(3, '小白鞋', 2, start - 70_000),
    record(REPLY_SAMPLES[1]!, start - 110_000, { status: 'succeeded' }),
    record(REPLY_SAMPLES[2]!, start - 115_000, { status: 'succeeded' }),
    record(DIRECT_SAMPLES[0]!, start - 117_000, { status: 'succeeded' }),
    record(DIRECT_SAMPLES[1]!, start - 118_000, { status: 'failed', detail: '点完回读：没看到 2 号的“讲解中”标记' }),
    record(REPLY_SAMPLES[0]!, start - 120_000, { status: 'failed', detail: '发送后回读评论列表，没找到这条回复' }),
    record(CONFIRM_SAMPLES[0]!, start - 130_000, { status: 'succeeded', level: 'confirm' }),
    record(CONFIRM_SAMPLES[0]!, old - 15_000, { status: 'succeeded', level: 'confirm' }),
    record({ ...CONFIRM_SAMPLES[2]!, level: 'hint', summary: '该讲 8 号 保温杯 了' }, old - 40_000, { status: 'hinted' }),
    record(COUNTDOWN_SAMPLES[0]!, old - 70_000, { status: 'cancelled', detail: '运营取消' }),
    record(CONFIRM_SAMPLES[1]!, old - 95_000, { status: 'expired', detail: '10 秒没人确认' }),
    record({ ...CONFIRM_SAMPLES[0]!, summary: '讲解 3 号 小白鞋' }, old - 120_000, { status: 'blocked', detail: '60 秒内重复触发同一商品' }),
    record({ ...CONFIRM_SAMPLES[1]!, toPrice: 9.9, summary: '5 号 羊毛围巾 改价 199 → 9.9' }, old - 160_000, { status: 'blocked', detail: '低于价格下限 59 元' }),
    record(COUNTDOWN_SAMPLES[1]!, old - 200_000, { status: 'failed', detail: '点击后回查：券仍显示“未发放”' }),
    record({ kind: 'explain', feature: 'F2', level: 'hint', cartIndex: 2, summary: '讲解 2 号 运动袜', reason: { type: 'manual', by: 'operator' } }, old - 260_000, { status: 'succeeded' })
  ]

  const alerts: Alert[] = options.alerts === 'none' ? [] : [
    { id: id('alert'), code: 'elementMissing', feature: 'F3', message: '找不到“发放福袋”按钮，福袋自动发放已关闭', at: start - 30_000 },
    { id: id('alert'), code: 'loginExpired', message: '抖店后台登录已失效，请在左侧页面重新扫码登录', at: start - 5_000 }
  ]

  if (options.alerts === 'many') alerts.push(...MORE_ALERTS.map((a, i) => ({ ...a, id: id('alert'), at: start - (i + 2) * 40_000 })))

  const countdownSamples = options.explainAuto ? AUTO_EXPLAIN_SAMPLES : COUNTDOWN_SAMPLES
  const confirmSamples = options.usual ? CONFIRM_SAMPLES.filter((r) => r.feature !== 'F1') : CONFIRM_SAMPLES
  const upcoming: UpcomingItem[] = UPCOMING_SAMPLES.filter((s) => !options.usual || s.ruleId === 'r-notice').map((s, i) => ({ id: id('up'), ruleId: s.ruleId, summary: s.summary, dueAt: start + 25_000 + i * 70_000, skipped: false }))

  let state: EngineState = {
    mode: 'running',
    liveStartedAt: start - 47 * 60_000,
    // 演示“从打开软件时起算”的情况，方便看校正入口
    liveStartSource: 'seen',
    levels: { F1: options.usual ? 'hint' : 'confirm', F2: options.explainAuto ? 'auto' : 'confirm', F3: options.usual ? 'hint' : 'auto' },
    currentExplain: { cartIndex: 3, title: '小白鞋' },
    cart: demoCart(3).slice(0, DEMO_CART_INITIAL),
    cartUpdatedAt: options.cartStale ? start - 40_000 : start,
    keepExplain: { cartIndex: 3, title: '小白鞋', since: start - 130_000, count: 3, lastPopAt: start - 10_000, nextPopAt: start + 20_000 },
    onlineCount: 1286,
    upcoming,
    pending: [
      record(CONFIRM_SAMPLES[0]!, start, { status: 'pendingConfirm', deadlineAt: start + CONFIRM_SEC * 1000 }),
      ...(options.usual && !options.explainAuto ? [] : [record(countdownSamples[0]!, start, { status: 'countdown', deadlineAt: start + COUNTDOWN_SEC * 1000 + 2000 })]),
      record(REPLY_SAMPLES[1]!, start, { status: 'pendingConfirm', deadlineAt: start + 14_000 })
    ],
    recent: history,
    alerts,
    mic: { ok: true, level: 0.5, speaking: true }
  }

  let nextConfirmAt = start + 14_000
  let nextCountdownAt = start + 21_000
  let nextReplyAt = start + 19_000
  let nextDirectAt = start + 9_000
  let directIdx = 0
  let replyIdx = 0
  let sampleIdx = 1
  let popAttempts = 0

  const emit = (): void => listeners.forEach((l) => l(state))
  const toRecent = (records: ActionRecord[]): ActionRecord[] => [...records, ...state.recent].slice(0, 20)

  const finish = (pendingId: string, patch: Partial<ActionRecord>, at: number): void => {
    const item = state.pending.find((p) => p.id === pendingId)
    if (!item) return
    state = { ...state, pending: state.pending.filter((p) => p.id !== pendingId), recent: toRecent([{ ...item, statusAt: at, deadlineAt: undefined, ...patch }]) }
  }

  let cartCount = DEMO_CART_INITIAL
  // 操作台点的讲解：0.9 秒后出结果（每 4 次里失败 1 次）
  let operatorExplain: { cartIndex: number; at: number } | null = null
  let operatorCount = 0

  const tick = (now: number): void => {
    if (operatorExplain && now >= operatorExplain.at) {
      const { cartIndex } = operatorExplain
      operatorExplain = null
      const row = state.cart?.find((r) => r.cartIndex === cartIndex)
      const failed = ++operatorCount % 4 === 0
      const r = record(
        { kind: 'explain', feature: 'F2', level: 'confirm', cartIndex, summary: `讲解 ${cartIndex} 号 ${row?.title ?? ''}`.trim(), reason: { type: 'manual', by: 'operator' } },
        now,
        failed ? { status: 'failed', detail: '点完回读：没看到“讲解中”标记' } : { status: 'succeeded' }
      )
      state = {
        ...state,
        recent: toRecent([r]),
        ...(failed ? {} : { currentExplain: { cartIndex, title: row?.title }, cart: demoCart(cartIndex).slice(0, cartCount), keepExplain: undefined })
      }
    }
    if (!options.cartStale) state = { ...state, cartUpdatedAt: now }

    // 到期：等确认的作废，倒数的执行（偶尔失败）
    for (const p of state.pending) {
      if (p.deadlineAt === undefined || p.deadlineAt > now) continue
      if (p.status === 'pendingConfirm') finish(p.id, { status: 'expired', detail: `${CONFIRM_SEC} 秒没人确认` }, now)
      else finish(p.id, seq % 4 === 0 ? { status: 'failed', detail: '点击后回查：页面没有变化' } : { status: 'succeeded' }, now)
    }

    // 运行中才会生成新的待确认和倒数
    if (state.mode === 'running') {
      if (now >= nextConfirmAt) {
        const req = confirmSamples[sampleIdx++ % confirmSamples.length]!
        state = { ...state, pending: [...state.pending, record(req, now, { status: 'pendingConfirm', deadlineAt: now + CONFIRM_SEC * 1000 })] }
        nextConfirmAt = now + 16_000
      }
      if (now >= nextCountdownAt && (!options.usual || options.explainAuto)) {
        const req = countdownSamples[sampleIdx % countdownSamples.length]!
        state = { ...state, pending: [...state.pending, record(req, now, { status: 'countdown', deadlineAt: now + COUNTDOWN_SEC * 1000 })] }
        nextCountdownAt = now + 23_000
      }
      if (now >= nextReplyAt) {
        // 第 3 条样例演示以后才开的自动发送档：倒数 3 秒，可取消
        const req = REPLY_SAMPLES[replyIdx++ % REPLY_SAMPLES.length]!
        const auto = req.level === 'auto'
        state = { ...state, pending: [...state.pending, record(req, now, auto ? { status: 'countdown', deadlineAt: now + COUNTDOWN_SEC * 1000 } : { status: 'pendingConfirm', deadlineAt: now + CONFIRM_SEC * 1000 })] }
        nextReplyAt = now + 19_000
      }
      if (now >= nextDirectAt) {
        // 直接讲解：先显示“执行中”1.5 秒（点下去、等回读），然后进最近操作
        const req = DIRECT_SAMPLES[directIdx++ % DIRECT_SAMPLES.length]!
        state = { ...state, pending: [...state.pending, record(req, now, { status: 'executing', deadlineAt: now + 1_500 })] }
        nextDirectAt = now + 27_000
      }
    }

    // 脚本动作到点：变成一条“已提示”记录，再排一条新的到 5 分钟以后
    const due = state.upcoming.filter((u) => u.dueAt <= now)
    if (due.length > 0) {
      const done = due
        .filter((u) => !u.skipped)
        .map((u) =>
          record({ kind: 'prompterNotice', feature: 'F3', level: 'hint', summary: u.summary, reason: { type: 'timeline', ruleId: u.ruleId, ruleName: u.summary } }, now, {
            status: state.mode === 'paused' ? 'blocked' : 'hinted',
            detail: state.mode === 'paused' ? '已暂停' : undefined
          })
        )
      const refill = due.map((u) => ({ ...u, id: id('up'), skipped: false, dueAt: now + 4 * 60_000 + Math.round(Math.random() * 50_000) }))
      state = { ...state, upcoming: [...state.upcoming.filter((u) => u.dueAt > now), ...refill], recent: done.length ? toRecent(done) : state.recent }
    }

    // 每 5 次演示一次失败，下一轮恢复，次数只算成功的。
    const ke = state.keepExplain
    if (ke && ke.nextPopAt !== undefined && now >= ke.nextPopAt && state.mode === 'running') {
      const failed = ++popAttempts % 5 === 0
      state = {
        ...state,
        recent: failed ? toRecent([failedPop(ke.cartIndex, ke.title, popAttempts, now)]) : state.recent,
        keepExplain: { ...ke, ...(!failed && { count: ke.count + 1, lastPopAt: now }), nextPopAt: now + KEEP_INTERVAL_MS }
      }
    }

    // 麦克风：每 60 秒里有 6 秒没信号，并带一条告警；其余时间说话 / 停顿交替
    const phase = Math.floor((now - start) / 1000) % 60
    const micOk = !(phase >= 40 && phase < 46)
    const speaking = micOk && phase % 7 < 5
    const level = micOk ? (speaking ? 0.35 + 0.5 * Math.abs(Math.sin(now / 180)) : 0.04) : 0
    let nextAlerts = state.alerts
    const hasMicAlert = nextAlerts.some((a) => a.code === 'micSilent')
    if (!micOk && !hasMicAlert) nextAlerts = [{ id: id('alert'), code: 'micSilent', feature: 'F2', message: '麦克风 5 秒没有信号，讲解口令暂时听不到', at: now }, ...nextAlerts]
    if (micOk && hasMicAlert) nextAlerts = nextAlerts.filter((a) => a.code !== 'micSilent')

    state = { ...state, mic: { ok: micOk, level, speaking }, alerts: nextAlerts, onlineCount: 1200 + Math.round(120 * Math.sin(now / 20_000)) }
    emit()
  }

  const pauseWith = (source: TakeoverSource, at: number): void => {
    state = {
      ...state,
      mode: 'paused',
      pausedBy: source,
      pausedAt: at,
      // 接管时持续讲解一起停，恢复后不会自己接着续弹
      keepExplain: undefined,
      pending: [],
      recent: toRecent(state.pending.map((p) => ({ ...p, status: 'cancelled' as const, statusAt: at, deadlineAt: undefined, detail: '一键接管' })))
    }
    emit()
  }

  return {
    getState: () => state,
    tick,
    pause: pauseWith,
    setCartCount(count) {
      cartCount = Math.max(0, Math.min(DEMO_CART_TOTAL, count))
      const current = state.cart?.find((r) => r.explaining)?.cartIndex ?? state.currentExplain?.cartIndex
      state = { ...state, cart: demoCart(current).slice(0, cartCount) }
      emit()
    },
    getCartCount: () => cartCount,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    actions(now) {
      return {
        takeover() {
          pauseWith('button', now())
        },
        resume() {
          const at = now()
          state = { ...state, mode: 'running', pausedBy: undefined, pausedAt: undefined }
          nextConfirmAt = at + 4_000
          nextCountdownAt = at + 9_000
          nextReplyAt = at + 6_000
          nextDirectAt = at + 12_000
          emit()
        },
        confirm(pendingId) {
          const p = state.pending.find((x) => x.id === pendingId)
          if (!p || p.status !== 'pendingConfirm') return
          finish(pendingId, { status: 'succeeded' }, now())
          emit()
        },
        cancel(pendingId) {
          finish(pendingId, { status: 'cancelled', detail: '运营取消' }, now())
          emit()
        },
        skipUpcoming(upId) {
          state = { ...state, upcoming: state.upcoming.map((u) => (u.id === upId ? { ...u, skipped: true } : u)) }
          emit()
        },
        setLiveElapsedMinutes(minutes) {
          // 和主进程一样：没在直播时不起作用
          if (state.liveStartedAt === undefined) return
          state = { ...state, liveStartedAt: now() - minutes * 60_000, liveStartSource: 'manual' }
          emit()
        },
        async dismissAlert(id) {
          if (!state.alerts.some((a) => a.id === id)) return { ok: false, message: '这条告警已经没有了' }
          state = { ...state, alerts: state.alerts.filter((a) => a.id !== id) }
          emit()
          return { ok: true }
        },
        async explainNow(cartIndex) {
          if (state.mode === 'paused') return { ok: false, message: '已暂停，点“恢复”后才能代点' }
          const row = state.cart?.find((r) => r.cartIndex === cartIndex)
          if (!row) return { ok: false, message: `商品列表里没有 ${cartIndex} 号` }
          if (row.explaining) {
            // 正在讲解的再点：再弹一次讲解卡，并接上持续讲解（和 A 路的做法一样）
            const at = now()
            const ke = state.keepExplain
            const round = (ke?.cartIndex === cartIndex ? ke.count : 0) + 1
            state = {
              ...state,
              recent: toRecent([record({ ...POP_REQUEST, cartIndex, summary: `再弹一次讲解卡 ${cartIndex} 号 ${row.title}`, reason: { type: 'manual', by: 'operator' } }, at, { status: 'succeeded' })]),
              keepExplain: { cartIndex, title: row.title, since: ke?.cartIndex === cartIndex ? ke.since : at, count: round, lastPopAt: at, nextPopAt: at + KEEP_INTERVAL_MS }
            }
            emit()
            return { ok: true, message: ke ? '已再弹一次讲解卡' : '已再弹一次讲解卡，持续讲解接上了' }
          }
          if (operatorExplain) return { ok: false, message: `${operatorExplain.cartIndex} 号还没点完` }
          operatorExplain = { cartIndex, at: now() + 900 }
          return { ok: true }
        },
        stopKeepExplain() {
          state = { ...state, keepExplain: undefined }
          emit()
        },
        openWindow(name, section) {
          const page = name === 'config' && section ? `，停在“${SECTION_NAME[section]}”` : ''
          window.alert(`演示模式：这里会${name === 'prompter' ? '打开“提词屏”窗口' : `在左边打开“${{ config: '开播配置', recap: '下播复盘', feedback: '反馈' }[name]}”`}${page}`)
        }
      }
    }
  }
}

/** 演示用的播放素材记录（正式运行时从操作日志 recentLogs 里取 kind 'mediaCue'） */
export function demoMediaLogs(start: number): LogEntry[] {
  return [
    {
      id: 'media-1',
      at: start - 25_000,
      feature: 'F5',
      kind: 'mediaCue',
      reason: { type: 'voice', text: '欢迎来到直播间的宝宝们', verb: '欢迎来到' },
      summary: '播放素材“开场音效”（语音“欢迎来到直播间的宝宝们”命中“欢迎来到”）：播完',
      status: 'succeeded'
    },
    {
      id: 'media-2',
      at: start - 140_000,
      feature: 'F5',
      kind: 'mediaCue',
      reason: { type: 'manual', by: 'operator' },
      summary: '播放素材“下单提示”（手动）：失败',
      status: 'failed',
      detail: '输出设备找不到'
    }
  ]
}

/**
 * 演示用的百应页面窗口（网址带 pagewin=1 时用）：开场收在后台；调出时按“调出百应页面”暂停，和主进程的做法一样。
 */
export function createDemoPageWindow(demo: Pick<Demo, 'pause'>, now: () => number = Date.now, rendering: PageWindowState['rendering'] = 'ok') {
  let state: PageWindowState = { separate: true, summoned: false, rendering }
  return {
    getPageWindowState: async (): Promise<PageWindowState> => state,
    setPageSummoned: async (summoned: boolean): Promise<{ ok: boolean; message?: string; state: PageWindowState }> => {
      state = { ...state, summoned }
      if (summoned) demo.pause('pageSummoned', now())
      return { ok: true, state }
    },
    enterBackgroundBrowse: async (): Promise<{ ok: boolean; message?: string; state?: PageWindowState }> => {
      state = {
        ...state,
        summoned: false,
        background: state.background ? { ...state.background, phase: 'ready', hasBrowseCopy: true, canEnterBrowse: false } : undefined
      }
      return { ok: true, state }
    },
    closeBackgroundBrowse: async (): Promise<{ ok: boolean; message?: string; state?: PageWindowState }> => {
      state = {
        ...state,
        background: state.background
          ? { ...state.background, phase: 'visible', hasBrowseCopy: false, canEnterBrowse: true, probeStage: undefined }
          : undefined
      }
      return { ok: true, state }
    },
    /** 演示“运营直接点关闭页面窗口”：变回在后台 */
    closeByUser(): void {
      state = { ...state, summoned: false }
    }
  }
}

/**
 * 演示用的“商品列表读到哪了 / 读全部商品”：开场只读到前 41 个、页面估计一共 56 个；
 * 点“读全部商品”后每 200 毫秒多读到 1 个，读到 56 个后返回“读全了”。
 */
export function createDemoCartRead(demo: Pick<Demo, 'setCartCount' | 'getCartCount'>, now: () => number = Date.now) {
  let state: CartReadStatus['state'] = 'idle'
  let lastCompleteAt: number | undefined
  let totalConfirmed = false
  const status = (): CartReadStatus => {
    const known = demo.getCartCount()
    const complete = known >= DEMO_CART_TOTAL
    return {
      known,
      total: DEMO_CART_TOTAL,
      totalConfirmed,
      missing: DEMO_CART_TOTAL - known,
      complete,
      lastCompleteAt,
      state,
      manual: state !== 'idle',
      reason: state === 'idle' && !complete ? { code: 'notScrolled', message: '收在后台的页面只读到前面一部分，可以点“读全部商品”' } : undefined
    }
  }
  return {
    getCartRead: async (): Promise<CartReadStatus | null> => status(),
    readAllCart: async (): Promise<{ ok: boolean; message?: string; status: CartReadStatus | null }> => {
      state = 'reading'
      while (demo.getCartCount() < DEMO_CART_TOTAL) {
        await new Promise((r) => setTimeout(r, 200))
        demo.setCartCount(demo.getCartCount() + 1)
      }
      state = 'idle'
      totalConfirmed = true
      lastCompleteAt = now()
      return { ok: true, message: `读全了，一共 ${DEMO_CART_TOTAL} 个商品`, status: status() }
    }
  }
}

/** 演示用的“给主播发消息”：收不收、显示多久用主进程那一套；0.3 秒后算提词屏画出来了，stuck 时一直画不出来 */
export function createDemoPrompterMessages(options: { open?: boolean; stuck?: boolean } = {}): Pick<PrompterMessagesApi, 'send' | 'withdraw'> & { getState(): PrompterMessagesState; subscribe(listener: (state: PrompterMessagesState) => void): () => void } {
  const listeners = new Set<(state: PrompterMessagesState) => void>()
  const messages = createPrompterMessages({ onChange: (s) => listeners.forEach((l) => l(s)) })
  messages.setScreenOpen(options.open !== false)
  return {
    getState: messages.getState,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async send(input) {
      const r = messages.send(input)
      if (r.ok && !options.stuck) setTimeout(() => messages.shown([r.id]), 300)
      return r
    },
    withdraw: async (id) => messages.withdraw(id)
  }
}

/** 演示用的“弹商品信息”：计时、收起用主进程那一套，0.3 秒后算提词屏画出来了 */
export function createDemoProductCard(open: boolean): Pick<ProductCardApi, 'show' | 'hide'> & { getState(): ProductCardState; subscribe(listener: (state: ProductCardState) => void): () => void } {
  const listeners = new Set<(state: ProductCardState) => void>()
  const cards = createProductCards({
    pick: () => ({ ok: true, explain: { cartIndex: 3 }, content: { cartIndex: 3, name: '小白鞋', key: [{ label: '跟高', value: '3.5 厘米' }], more: [] } }),
    onChange: (s) => listeners.forEach((l) => l(s))
  })
  cards.setScreenOpen(open)
  return {
    getState: cards.getState,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async show() {
      const r = cards.show()
      const id = cards.getState().card?.id
      if (r.ok) setTimeout(() => cards.shown(id), 300)
      return r
    },
    hide: async () => cards.hide()
  }
}
