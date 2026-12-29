/**
 * 直播脚本时间轴运行器。
 * 每秒看一次：开播时间 + 规则 → 到点的动作交给引擎（engine.submit），未来 5 分钟要做的事交给引擎显示（engine.setUpcoming）。
 * 时间轴只“提交”，档位、倒数、确认、去重、限频、暂停全由引擎管。
 */
import type { Engine, LogStore } from '@shared/engine'
import type { ActionRecord, ActionStatus, EngineState, SessionConfig, TimelineRule, UpcomingItem } from '@shared/types'
import { buildRequest, currentExplainProductId, isTimed, MINUTE, timedOccurrences, type Phase } from './schedule'

export { buildRequest, timedDueTimes, timedOccurrences, triggerText } from './schedule'

export interface TimelineOptions {
  engine: Pick<Engine, 'getState' | 'submit' | 'setUpcoming' | 'raiseAlert'> & Partial<Pick<Engine, 'subscribe'>>
  getConfig: () => SessionConfig
  now?: () => number
  /** 多久看一次，默认 1 秒 */
  tickMs?: number
  /** “即将执行”看多远，默认 5 分钟 */
  horizonMs?: number
  /** 到点后多久内还补做（比如软件卡了一下）；更早错过的不补，默认 60 秒 */
  graceMs?: number
  /** 在线人数要连续超过阈值多久才算数，默认 30 秒 */
  onlineHoldMs?: number
  /** 触发过以后，在线人数要先跌到阈值的这个比例以下，才能再次触发，默认 0.9 */
  onlineRearmRatio?: number
  /** 开播时间变动在这个范围内算同一场（页面计时卡顿、估算偏差），默认 2 分钟 */
  liveDriftMs?: number
  /** 秒杀开始提交后，最多等多久看它有没有执行成功，默认 10 分钟 */
  flashStartWaitMs?: number
  /** 写操作日志（开播时间校正等），一般传 logStore.append；不传就打到 console */
  log?: LogStore['append']
}

export interface Timeline {
  start(): void
  stop(): void
  /** 立刻算一次（定时器每秒也会调）；测试用 */
  tick(): void
}

interface PendingEnd {
  rule: TimelineRule
  dueAt: number
}

/** 提交了的秒杀开始，等引擎告诉我们它执行成功了没有 */
interface AwaitingStart {
  rule: TimelineRule
  endId: string
  submittedAt: number
}

/**
 * 一次到点的编号：规则 + 第几次（不是绝对时间），开播时间小幅漂移时编号不变，不会重复触发。
 * 秒杀结束用“开始那一次”的编号加 #end，这样开始前就能在“即将执行”里跳过结束。
 */
const occId = (ruleId: string, occ: string, phase: Phase): string => `${ruleId}@${occ}${phase === 'end' ? '#end' : ''}`

/** 这些状态说明秒杀开始没有生效，不需要恢复原价 */
const START_DEAD: ActionStatus[] = ['blocked', 'failed', 'cancelled', 'expired']

export function createTimeline(options: TimelineOptions): Timeline {
  const { engine, getConfig } = options
  const now = options.now ?? (() => Date.now())
  const tickMs = options.tickMs ?? 1000
  const horizonMs = options.horizonMs ?? 5 * MINUTE
  const graceMs = options.graceMs ?? MINUTE
  const holdMs = options.onlineHoldMs ?? 30_000
  const rearmRatio = options.onlineRearmRatio ?? 0.9
  const driftMs = options.liveDriftMs ?? 2 * MINUTE
  const startWaitMs = options.flashStartWaitMs ?? 10 * MINUTE

  let timer: ReturnType<typeof setInterval> | undefined
  let unsubscribe: (() => void) | undefined
  /** 当前这一场的开播时间（跟着小幅漂移更新）；undefined = 没开播 */
  let liveKey: number | undefined
  let liveSource: EngineState['liveStartSource']
  /** 已经处理过（提交、跳过或配错告警）的到点，按“规则 + 第几次”记 */
  const handled = new Set<string>()
  /** 运营在“即将执行”里跳过的编号。自己也记一份，免得这一条暂时不在列表里时引擎把标记丢了。 */
  const skipped = new Set<string>()
  /** 已经执行成功的秒杀，到时间要恢复原价。下播也照样恢复，所以不随开播时间清空。 */
  const pendingEnds = new Map<string, PendingEnd>()
  const awaiting = new Map<string, AwaitingStart>()
  const online = new Map<string, { aboveSince?: number; armed: boolean; count: number }>()
  const eventCount = new Map<string, number>()
  let lastExplain: string | undefined
  let explainSeen = false
  let lastUpcomingKey = ''

  function resetForLive(liveStartedAt: number | undefined): void {
    liveKey = liveStartedAt
    handled.clear()
    online.clear()
    eventCount.clear()
    explainSeen = false
    // 新的一场编号从头数，上一场的跳过标记不能带过来（还没恢复的秒杀除外）
    for (const id of [...skipped]) if (!pendingEnds.has(id)) skipped.delete(id)
  }

  /**
   * 开播时间变了，判断是哪种情况：
   * - 没开播 → 开播、开播 → 没开播：新的一场（或者下播）
   * - 新来源是 manual（运营填了“已经播了 N 分钟”），或者从 seen / manual 变成 page：同一场里的校正
   * - 其他（page 上的估算漂移等）：2 分钟以内算同一场，差得更多算新的一场
   */
  function followLive(live: number | undefined, source: EngineState['liveStartSource'], config: SessionConfig): void {
    const prevSource = liveSource
    liveSource = source
    if (live === liveKey) return
    if (live === undefined || liveKey === undefined) {
      resetForLive(live)
      return
    }
    const isCorrection = source === 'manual' || (source === 'page' && prevSource !== undefined && prevSource !== 'page')
    if (isCorrection) {
      correctLive(liveKey, live, source, config)
      return
    }
    if (Math.abs(live - liveKey) <= driftMs) {
      liveKey = live // 同一场，只是估得更准了
      return
    }
    resetForLive(live)
  }

  /**
   * 同一场里校正开播时间：校正前触发过的不再触发；按新时间已经过去的定时规则一律跳过、不补（循环规则从下一次开始）；
   * 还没到的按新时间重排（每秒的计算自然按新的 liveKey 来）。
   */
  function correctLive(prev: number, next: number, source: EngineState['liveStartSource'], config: SessionConfig): void {
    const t = now()
    liveKey = next
    const passed: string[] = []
    for (const rule of config.timeline.filter((r) => r.enabled && isTimed(r.trigger))) {
      for (const o of timedOccurrences(rule.trigger, next, next, t)) {
        const id = occId(rule.id, String(o.k), 'main')
        if (handled.has(id)) continue
        handled.add(id)
        passed.push(rule.name)
      }
    }
    const before = Math.round((t - prev) / MINUTE)
    const after = Math.round((t - next) / MINUTE)
    const delta = Math.round((prev - next) / MINUTE)
    const how = source === 'manual' ? '运营手动校正' : '页面读到了开播时长'
    const names = [...new Set(passed)]
    const summary =
      `开播时间校正（${how}）：已播时长 ${before} 分钟 → ${after} 分钟（${delta >= 0 ? '+' : ''}${delta} 分钟），` +
      (passed.length ? `跳过 ${passed.length} 条已经过去的脚本动作，不补触发` : '没有需要跳过的脚本动作')
    const entry = { feature: 'F0' as const, kind: 'skipUpcoming' as const, summary, ...(names.length ? { detail: `跳过：${names.join('、')}` } : {}) }
    if (options.log) options.log(entry)
    else console.info('[timeline]', summary, entry.detail ?? '')
  }

  function rememberSkips(state: EngineState): void {
    for (const u of state.upcoming) if (u.skipped) skipped.add(u.id)
  }

  /** 看提交过的秒杀开始：成功了才安排恢复原价；被拦下、失败、取消、过期就不管了 */
  function checkStarts(state: EngineState): void {
    if (!awaiting.size) return
    const byId = new Map<string, ActionRecord>()
    for (const r of [...state.pending, ...state.recent]) byId.set(r.id, r)
    const t = now()
    for (const [recordId, a] of [...awaiting]) {
      const r = byId.get(recordId)
      if (r && r.status === 'succeeded') {
        awaiting.delete(recordId)
        // 从真正改成秒杀价的那一刻算持续时间
        pendingEnds.set(a.endId, { rule: a.rule, dueAt: r.statusAt + (a.rule.action.durationMinutes ?? 0) * MINUTE })
      } else if (r && r.status === 'hinted') {
        // 提示档：软件只提醒，人自己去改价；到时间同样只提醒恢复原价
        awaiting.delete(recordId)
        pendingEnds.set(a.endId, { rule: a.rule, dueAt: r.statusAt + (a.rule.action.durationMinutes ?? 0) * MINUTE })
      } else if ((r && START_DEAD.includes(r.status)) || t - a.submittedAt > startWaitMs) {
        awaiting.delete(recordId)
      }
    }
  }

  function fire(rule: TimelineRule, phase: Phase, id: string, config: SessionConfig): void {
    handled.add(id)
    if (skipped.has(id)) return
    const built = buildRequest(rule, phase, config, engine.getState().levels)
    if (!built.ok) {
      if (!built.skip) engine.raiseAlert({ code: 'other', feature: 'F0', key: rule.id, message: `直播脚本「${rule.name}」没执行：${built.why}` })
      return
    }
    const record = engine.submit(built.request)
    if (phase === 'main' && rule.action.kind === 'flashStart' && rule.action.durationMinutes) {
      awaiting.set(record.id, { rule, endId: `${id}#end`, submittedAt: now() })
      checkStarts(engine.getState())
      // 引擎可能当场就给了结果（比如被护栏拦下），记录里拿得到
      if (awaiting.has(record.id) && START_DEAD.includes(record.status)) awaiting.delete(record.id)
    }
  }

  function upcomingSummary(rule: TimelineRule, phase: Phase, config: SessionConfig): string {
    const built = buildRequest(rule, phase, config, engine.getState().levels)
    if (built.ok) return built.request.summary
    return built.skip ? `「${rule.name}」（${built.why}，不会执行）` : `「${rule.name}」配置有问题：${built.why}`
  }

  function nextEventId(rule: TimelineRule): string {
    const n = eventCount.get(rule.id) ?? 0
    eventCount.set(rule.id, n + 1)
    return occId(rule.id, `e${n}`, 'main')
  }

  function tick(): void {
    const t = now()
    const config = getConfig()
    const state = engine.getState()
    rememberSkips(state)
    checkStarts(state)
    followLive(state.liveStartedAt, state.liveStartSource, config)
    const live = liveKey
    const rules = config.timeline.filter((r) => r.enabled)

    // 1. 秒杀到时间恢复原价（不管有没有在播）
    for (const [id, end] of [...pendingEnds]) {
      if (end.dueAt > t) continue
      pendingEnds.delete(id)
      fire(end.rule, 'end', id, config)
    }

    if (live !== undefined) {
      // 2. 按时间的规则：只做 graceMs 以内到点的，更早错过的不补
      for (const rule of rules.filter((r) => isTimed(r.trigger))) {
        for (const o of timedOccurrences(rule.trigger, live, t - graceMs + 1, t)) {
          const id = occId(rule.id, String(o.k), 'main')
          if (!handled.has(id)) fire(rule, 'main', id, config)
        }
      }

      // 3. 在线人数超过 N：连续超过 holdMs 才触发；触发后要先跌回阈值的 rearmRatio 以下才能再触发
      const count = state.onlineCount
      for (const rule of rules) {
        if (rule.trigger.type !== 'onlineAbove') continue
        const threshold = rule.trigger.count
        const s = online.get(rule.id) ?? { armed: true, count: 0 }
        online.set(rule.id, s)
        if (count === undefined) {
          s.aboveSince = undefined
        } else if (s.armed) {
          if (count > threshold) {
            s.aboveSince ??= t
            if (t - s.aboveSince >= holdMs) {
              s.armed = false
              s.aboveSince = undefined
              fire(rule, 'main', nextEventId(rule), config)
            }
          } else s.aboveSince = undefined
        } else if (count < threshold * rearmRatio) {
          s.armed = true
        }
      }

      // 4. 讲到某个商品：讲解切换到这个商品的那一刻触发一次；开始看的时候已经在讲的不算
      const cur = currentExplainProductId(state, config.products)
      if (explainSeen && cur !== lastExplain && cur !== undefined) {
        for (const rule of rules) {
          if (rule.trigger.type === 'onProduct' && rule.trigger.productId === cur) fire(rule, 'main', nextEventId(rule), config)
        }
      }
      lastExplain = cur
      explainSeen = true
    }

    // 5. 未来 horizonMs 内要做的事。秒杀的“恢复原价”只在开始真的成功后（或者开始还没到点时）才显示。
    const items: UpcomingItem[] = []
    const seen = new Set<string>()
    const add = (id: string, rule: TimelineRule, phase: Phase, dueAt: number): void => {
      if (seen.has(id) || handled.has(id)) return
      seen.add(id)
      items.push({ id, ruleId: rule.id, dueAt, summary: upcomingSummary(rule, phase, config), skipped: skipped.has(id) })
    }
    for (const [id, end] of pendingEnds) if (end.dueAt <= t + horizonMs) add(id, end.rule, 'end', end.dueAt)
    if (live !== undefined) {
      for (const rule of rules.filter((r) => isTimed(r.trigger))) {
        for (const o of timedOccurrences(rule.trigger, live, t + 1, t + horizonMs)) {
          const id = occId(rule.id, String(o.k), 'main')
          if (handled.has(id)) continue
          add(id, rule, 'main', o.due)
          const d = rule.action.kind === 'flashStart' ? rule.action.durationMinutes : undefined
          if (d && o.due + d * MINUTE <= t + horizonMs) add(`${id}#end`, rule, 'end', o.due + d * MINUTE)
        }
      }
    }
    items.sort((a, b) => a.dueAt - b.dueAt)
    const key = JSON.stringify(items.map((i) => [i.id, i.dueAt, i.summary]))
    if (key !== lastUpcomingKey) {
      lastUpcomingKey = key
      engine.setUpcoming(items)
    }
  }

  return {
    start() {
      if (timer) return
      tick()
      timer = setInterval(tick, tickMs)
      // 秒杀开始的结果一出来就记下（recent 只留 20 条，光靠每秒看可能错过）
      unsubscribe = engine.subscribe?.((state) => {
        rememberSkips(state)
        checkStarts(state)
      })
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
      unsubscribe?.()
      unsubscribe = undefined
      lastUpcomingKey = ''
      engine.setUpcoming([])
    },
    tick
  }
}
