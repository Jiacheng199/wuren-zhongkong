/**
 * 演示模式（网址带 ?demo=1）：不连引擎，用一份会自己变化的假状态。
 * 只给单独开发和截图用，正式运行时不会走到这里。时间全部由调用方传入，方便用假时钟测试。
 */
import type { ActionRecord, ActionRequest, Alert, EngineState, UpcomingItem } from '@shared/types'

export interface ConsoleActions {
  takeover(): void
  resume(): void
  confirm(id: string): void
  cancel(id: string): void
  skipUpcoming(id: string): void
  openWindow(name: 'config' | 'prompter'): void
  /** 手动校正开播时间：现在已经播了多少分钟（0–1440） */
  setLiveElapsedMinutes(minutes: number): void
  /** 停止持续讲解（不再自动续弹“弹出讲解卡”） */
  stopKeepExplain(): void
}

export interface Demo {
  getState(): EngineState
  /** 推进到 now：到期的确认作废、倒数执行、生成新的待确认和脚本动作 */
  tick(now: number): void
  subscribe(listener: (state: EngineState) => void): () => void
  actions(now: () => number): ConsoleActions
}

const CONFIRM_SEC = 10
/** 演示里续弹间隔取短一点，方便看倒计时走完（正式默认是配置里的间隔，不低于 10 秒） */
const KEEP_INTERVAL_MS = 30_000

const POP_REQUEST: ActionRequest = {
  kind: 'explainPop',
  feature: 'F2',
  level: 'confirm',
  cartIndex: 3,
  summary: '续弹讲解卡 3 号 小白鞋',
  reason: { type: 'keepExplain', cartIndex: 3, round: 1 }
}
const COUNTDOWN_SEC = 3

const CONFIRM_SAMPLES: ActionRequest[] = [
  { kind: 'explain', feature: 'F2', level: 'confirm', cartIndex: 3, summary: '讲解 3 号 小白鞋', reason: { type: 'voice', text: '来看 3 号链接', verb: '来看', cartIndex: 3 } },
  { kind: 'flashStart', feature: 'F1', level: 'confirm', cartIndex: 5, fromPrice: 199, toPrice: 89, summary: '5 号 羊毛围巾 改价 199 → 89（降 55%，需人工确认）', reason: { type: 'timeline', ruleId: 'r-flash', ruleName: '整点秒杀' } },
  { kind: 'explain', feature: 'F2', level: 'confirm', cartIndex: 8, summary: '讲解 8 号 保温杯', reason: { type: 'voice', text: '讲解 8 号链接', verb: '讲解', cartIndex: 8 } }
]

const COUNTDOWN_SAMPLES: ActionRequest[] = [
  { kind: 'grantLuckyBag', feature: 'F3', level: 'auto', targetName: '粉丝福袋', summary: '发放福袋「粉丝福袋」', reason: { type: 'timeline', ruleId: 'r-bag', ruleName: '每 10 分钟发福袋' } },
  { kind: 'grantCoupon', feature: 'F3', level: 'auto', targetName: '满 99 减 10', summary: '发放优惠券「满 99 减 10」', reason: { type: 'timeline', ruleId: 'r-coupon', ruleName: '在线超 500 人发券' } }
]

const UPCOMING_SAMPLES = [
  { ruleId: 'r-bag', summary: '发放福袋「粉丝福袋」' },
  { ruleId: 'r-notice', summary: '提词：提醒主播讲售后政策' },
  { ruleId: 'r-flash', summary: '5 号 羊毛围巾 恢复原价 199' },
  { ruleId: 'r-coupon', summary: '发放优惠券「满 99 减 10」' }
]

export function createDemo(start: number): Demo {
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
  // 持续讲解：3 号讲解成功后每 KEEP_INTERVAL 续弹一次；开场带几条续弹记录（含一次失败），看折叠效果
  const old = start - 160_000
  const pop = (round: number, at: number, patch: Partial<ActionRecord> = { status: 'succeeded' }): ActionRecord =>
    record({ ...POP_REQUEST, reason: { type: 'keepExplain', cartIndex: 3, round } }, at, patch)
  const history: ActionRecord[] = [
    pop(4, start - 10_000),
    pop(3, start - 40_000),
    pop(2, start - 70_000, { status: 'failed', detail: '点击后回查：没看到讲解卡' }),
    pop(1, start - 100_000),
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

  const alerts: Alert[] = [
    { id: id('alert'), code: 'elementMissing', feature: 'F3', message: '找不到“发放福袋”按钮，福袋自动发放已关闭', at: start - 30_000 },
    { id: id('alert'), code: 'loginExpired', message: '抖店后台登录已失效，请在左侧页面重新扫码登录', at: start - 5_000 }
  ]

  const upcoming: UpcomingItem[] = UPCOMING_SAMPLES.map((s, i) => ({ id: id('up'), ruleId: s.ruleId, summary: s.summary, dueAt: start + 25_000 + i * 70_000, skipped: false }))

  let state: EngineState = {
    mode: 'running',
    liveStartedAt: start - 47 * 60_000,
    // 演示“从打开软件时起算”的情况，方便看校正入口
    liveStartSource: 'seen',
    levels: { F1: 'confirm', F2: 'confirm', F3: 'auto' },
    currentExplain: { cartIndex: 3, title: '小白鞋' },
    keepExplain: { cartIndex: 3, title: '小白鞋', since: start - 130_000, count: 3, lastPopAt: start - 10_000, nextPopAt: start + 20_000 },
    onlineCount: 1286,
    upcoming,
    pending: [
      record(CONFIRM_SAMPLES[0]!, start, { status: 'pendingConfirm', deadlineAt: start + CONFIRM_SEC * 1000 }),
      record(COUNTDOWN_SAMPLES[0]!, start, { status: 'countdown', deadlineAt: start + COUNTDOWN_SEC * 1000 + 2000 })
    ],
    recent: history,
    alerts,
    mic: { ok: true, level: 0.5, speaking: true }
  }

  let nextConfirmAt = start + 14_000
  let nextCountdownAt = start + 21_000
  let sampleIdx = 1

  const emit = (): void => listeners.forEach((l) => l(state))
  const toRecent = (records: ActionRecord[]): ActionRecord[] => [...records, ...state.recent].slice(0, 20)

  const finish = (pendingId: string, patch: Partial<ActionRecord>, at: number): void => {
    const item = state.pending.find((p) => p.id === pendingId)
    if (!item) return
    state = { ...state, pending: state.pending.filter((p) => p.id !== pendingId), recent: toRecent([{ ...item, statusAt: at, deadlineAt: undefined, ...patch }]) }
  }

  const tick = (now: number): void => {
    // 到期：等确认的作废，倒数的执行（偶尔失败）
    for (const p of state.pending) {
      if (p.deadlineAt === undefined || p.deadlineAt > now) continue
      if (p.status === 'pendingConfirm') finish(p.id, { status: 'expired', detail: `${CONFIRM_SEC} 秒没人确认` }, now)
      else finish(p.id, seq % 4 === 0 ? { status: 'failed', detail: '点击后回查：页面没有变化' } : { status: 'succeeded' }, now)
    }

    // 运行中才会生成新的待确认和倒数
    if (state.mode === 'running') {
      if (now >= nextConfirmAt) {
        const req = CONFIRM_SAMPLES[sampleIdx++ % CONFIRM_SAMPLES.length]!
        state = { ...state, pending: [...state.pending, record(req, now, { status: 'pendingConfirm', deadlineAt: now + CONFIRM_SEC * 1000 })] }
        nextConfirmAt = now + 16_000
      }
      if (now >= nextCountdownAt) {
        const req = COUNTDOWN_SAMPLES[sampleIdx % COUNTDOWN_SAMPLES.length]!
        state = { ...state, pending: [...state.pending, record(req, now, { status: 'countdown', deadlineAt: now + COUNTDOWN_SEC * 1000 })] }
        nextCountdownAt = now + 23_000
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

    // 持续讲解到点：续弹一次（每 5 次里失败 1 次，演示失败不折叠）
    const ke = state.keepExplain
    if (ke && ke.nextPopAt !== undefined && now >= ke.nextPopAt && state.mode === 'running') {
      const round = ke.count + 1
      const failed = round % 5 === 0
      const r = pop(round, now, failed ? { status: 'failed', detail: '点击后回查：没看到讲解卡' } : { status: 'succeeded' })
      state = { ...state, recent: toRecent([r]), keepExplain: { ...ke, count: failed ? ke.count : round, lastPopAt: now, nextPopAt: now + KEEP_INTERVAL_MS } }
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

  return {
    getState: () => state,
    tick,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    actions(now) {
      return {
        takeover() {
          const at = now()
          state = {
            ...state,
            mode: 'paused',
            pausedBy: 'button',
            pausedAt: at,
            // 接管时持续讲解一起停，恢复后不会自己接着续弹
            keepExplain: undefined,
            pending: [],
            recent: toRecent(state.pending.map((p) => ({ ...p, status: 'cancelled' as const, statusAt: at, deadlineAt: undefined, detail: '一键接管' })))
          }
          emit()
        },
        resume() {
          const at = now()
          state = { ...state, mode: 'running', pausedBy: undefined, pausedAt: undefined }
          nextConfirmAt = at + 4_000
          nextCountdownAt = at + 9_000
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
        stopKeepExplain() {
          state = { ...state, keepExplain: undefined }
          emit()
        },
        openWindow(name) {
          window.alert(`演示模式：这里会打开“${name === 'config' ? '开播配置' : '提词屏'}”窗口`)
        }
      }
    }
  }
}
