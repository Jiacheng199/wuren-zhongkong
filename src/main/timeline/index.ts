/**
 * 直播脚本时间轴运行器。
 * 每秒看一次：开播时间 + 规则 → 到点的动作交给引擎（engine.submit），未来 5 分钟要做的事交给引擎显示（engine.setUpcoming）。
 * 时间轴只“提交”，档位、倒数、确认、去重、限频、暂停全由引擎管。
 */
import type { Engine } from '@shared/engine'
import type { SessionConfig, TimelineRule, UpcomingItem } from '@shared/types'
import { buildRequest, currentExplainProductId, isTimed, MINUTE, timedDueTimes, type Phase } from './schedule'

export { buildRequest, timedDueTimes, triggerText } from './schedule'

export interface TimelineOptions {
  engine: Pick<Engine, 'getState' | 'submit' | 'setUpcoming' | 'raiseAlert'>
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

/** 一次到点的编号。秒杀结束用的是“开始那一次”的时间，这样开始前就能在“即将执行”里跳过结束。 */
const occId = (ruleId: string, startAt: number, phase: Phase): string => `${ruleId}@${startAt}${phase === 'end' ? '#end' : ''}`

export function createTimeline(options: TimelineOptions): Timeline {
  const { engine, getConfig } = options
  const now = options.now ?? (() => Date.now())
  const tickMs = options.tickMs ?? 1000
  const horizonMs = options.horizonMs ?? 5 * MINUTE
  const graceMs = options.graceMs ?? MINUTE
  const holdMs = options.onlineHoldMs ?? 30_000
  const rearmRatio = options.onlineRearmRatio ?? 0.9

  let timer: ReturnType<typeof setInterval> | undefined
  let liveKey: number | undefined
  /** 已经处理过（提交、跳过或配错告警）的到点 */
  const handled = new Set<string>()
  /** 已开始的秒杀，到时间要恢复原价。下播也照样恢复，所以不随开播时间清空。 */
  const pendingEnds = new Map<string, PendingEnd>()
  const online = new Map<string, { aboveSince?: number; armed: boolean }>()
  let lastExplain: string | undefined
  let explainSeen = false
  let lastUpcomingKey = ''

  function resetForLive(liveStartedAt: number | undefined): void {
    liveKey = liveStartedAt
    handled.clear()
    online.clear()
    explainSeen = false
  }

  function isSkipped(id: string): boolean {
    return engine.getState().upcoming.some((u) => u.id === id && u.skipped)
  }

  function fire(rule: TimelineRule, phase: Phase, id: string, at: number, config: SessionConfig): void {
    handled.add(id)
    if (isSkipped(id)) return
    const built = buildRequest(rule, phase, config, engine.getState().levels)
    if (!built.ok) {
      if (!built.skip) engine.raiseAlert({ code: 'other', feature: 'F0', message: `直播脚本「${rule.name}」没执行：${built.why}` })
      return
    }
    engine.submit(built.request)
    if (phase === 'main' && rule.action.kind === 'flashStart' && rule.action.durationMinutes) {
      const dueAt = at + rule.action.durationMinutes * MINUTE
      pendingEnds.set(occId(rule.id, at, 'end'), { rule, dueAt })
    }
  }

  function upcomingSummary(rule: TimelineRule, phase: Phase, config: SessionConfig): string {
    const built = buildRequest(rule, phase, config, engine.getState().levels)
    if (built.ok) return built.request.summary
    return built.skip ? `「${rule.name}」（${built.why}，不会执行）` : `「${rule.name}」配置有问题：${built.why}`
  }

  function tick(): void {
    const t = now()
    const config = getConfig()
    const state = engine.getState()
    const live = state.liveStartedAt
    if (live !== liveKey) resetForLive(live)
    const rules = config.timeline.filter((r) => r.enabled)

    // 1. 秒杀到时间恢复原价（不管有没有在播）
    for (const [id, end] of [...pendingEnds]) {
      if (end.dueAt > t) continue
      pendingEnds.delete(id)
      fire(end.rule, 'end', id, end.dueAt, config)
    }

    if (live !== undefined) {
      // 2. 按时间的规则：只做 graceMs 以内到点的，更早错过的不补
      for (const rule of rules.filter((r) => isTimed(r.trigger))) {
        for (const due of timedDueTimes(rule.trigger, live, t - graceMs + 1, t)) {
          const id = occId(rule.id, due, 'main')
          if (!handled.has(id)) fire(rule, 'main', id, due, config)
        }
      }

      // 3. 在线人数超过 N：连续超过 holdMs 才触发；触发后要先跌回阈值的 rearmRatio 以下才能再触发
      const count = state.onlineCount
      for (const rule of rules) {
        if (rule.trigger.type !== 'onlineAbove') continue
        const threshold = rule.trigger.count
        const s = online.get(rule.id) ?? { armed: true }
        online.set(rule.id, s)
        if (count === undefined) {
          s.aboveSince = undefined
        } else if (s.armed) {
          if (count > threshold) {
            s.aboveSince ??= t
            if (t - s.aboveSince >= holdMs) {
              s.armed = false
              s.aboveSince = undefined
              fire(rule, 'main', occId(rule.id, t, 'main'), t, config)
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
          if (rule.trigger.type === 'onProduct' && rule.trigger.productId === cur) fire(rule, 'main', occId(rule.id, t, 'main'), t, config)
        }
      }
      lastExplain = cur
      explainSeen = true
    }

    // 5. 未来 horizonMs 内要做的事
    const items: UpcomingItem[] = []
    const seen = new Set<string>()
    const add = (id: string, rule: TimelineRule, phase: Phase, dueAt: number): void => {
      if (seen.has(id) || handled.has(id)) return
      seen.add(id)
      items.push({ id, ruleId: rule.id, dueAt, summary: upcomingSummary(rule, phase, config), skipped: false })
    }
    for (const [id, end] of pendingEnds) if (end.dueAt <= t + horizonMs) add(id, end.rule, 'end', end.dueAt)
    if (live !== undefined) {
      for (const rule of rules.filter((r) => isTimed(r.trigger))) {
        for (const due of timedDueTimes(rule.trigger, live, t + 1, t + horizonMs)) {
          add(occId(rule.id, due, 'main'), rule, 'main', due)
          const d = rule.action.kind === 'flashStart' ? rule.action.durationMinutes : undefined
          if (d && due + d * MINUTE <= t + horizonMs) add(occId(rule.id, due, 'end'), rule, 'end', due + d * MINUTE)
        }
      }
    }
    items.sort((a, b) => a.dueAt - b.dueAt)
    const key = JSON.stringify(items.map((i) => [i.id, i.summary]))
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
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
      lastUpcomingKey = ''
      engine.setUpcoming([])
    },
    tick
  }
}
