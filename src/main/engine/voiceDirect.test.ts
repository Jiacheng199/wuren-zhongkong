/**
 * 听到口令直接讲解（CLAUDE.md 已定的第 13 条）：开关打开后，语音触发、商品表里能确定是哪个商品的讲解，
 * 不出确认卡片、不倒数，直接执行。全部用假时钟。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionExecutor, ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type ActionRequest, type EngineState, type LogEntry, type Product, type SessionConfig } from '@shared/types'
import { createMemoryLogStore } from '../store'
import { createEngine } from './index'

const OK: ExecResult = { ok: true, verified: true }
const FAIL: ExecResult = { ok: false, verified: false, detail: '找不到讲解按钮' }
const MISMATCH: ExecResult = { ok: true, verified: false }
const VISIBLE = { ok: false, verified: false, skipped: true, guardBlockKey: 'work:visible:missing' }

const products: Product[] = [
  { id: 'p1', cartIndex: 1, title: '保温杯', aliases: [] },
  { id: 'p2', cartIndex: 2, title: '小白鞋', aliases: [] },
  { id: 'p3', cartIndex: 3, title: '袜子', aliases: [] },
  { id: 'p4', cartIndex: 4, title: '帽子', aliases: [] }
]

interface Over {
  direct?: boolean | null
  levels?: Partial<EngineState['levels']>
  products?: Product[]
  keepExplain?: SessionConfig['keepExplain']
  overrideManualWhileRunning?: boolean
  allowAuto?: boolean
  resume?: boolean
}

function makeConfig(over: Over = {}): SessionConfig {
  const config: SessionConfig = {
    products: over.products ?? products,
    voice: DEFAULT_VOICE,
    timeline: [],
    levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm', ...over.levels },
    ...(over.overrideManualWhileRunning !== undefined ? { overrideManualWhileRunning: over.overrideManualWhileRunning } : {}),
    limits: { ...DEFAULT_LIMITS }
  }
  // null 表示配置里根本没有这一项
  if (over.direct !== null) config.voiceDirectExplain = { enabled: over.direct ?? true }
  if (over.keepExplain) config.keepExplain = over.keepExplain
  return config
}

interface Call {
  record: ActionRecord
  signal: AbortSignal
  at: number
}

function setup(over: Over = {}) {
  const logStore = createMemoryLogStore()
  const calls: Call[] = []
  const results: Array<ExecResult | Promise<ExecResult>> = []
  const executor: ActionExecutor = {
    execute: (record, signal) => {
      calls.push({ record, signal, at: Date.now() })
      return Promise.resolve(results.shift() ?? OK)
    }
  }
  const engine = createEngine({ logStore, allowAuto: over.allowAuto })
  engine.setConfig(makeConfig(over))
  engine.setExecutor(executor)
  if (over.resume !== false) engine.resume()
  const logs = (): Array<LogEntry & { level?: string }> => logStore.recent(5000).reverse()
  const find = (id: string): ActionRecord | undefined => [...engine.getState().pending, ...engine.getState().recent].find((r) => r.id === id)
  return { engine, calls, results, logs, find }
}

/** 语音模块提交的讲解：level 是当前 F2 档位 */
const voice = (n: number, level: ActionRequest['level'] = 'confirm'): ActionRequest => ({
  kind: 'explain',
  feature: 'F2',
  level,
  cartIndex: n,
  summary: `该切到 ${n} 号了`,
  reason: { type: 'voice', text: `给大家介绍一下 ${n} 号链接`, verb: '介绍', cartIndex: n }
})

const tick = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

let T0 = 0
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 13, 20, 0, 0))
  T0 = Date.now()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('听到口令直接讲解：什么时候直接执行', () => {
  it('开关打开、商品表里有这个序号：不进待确认、不倒数，直接执行', async () => {
    const t = setup()
    const r = t.engine.submit(voice(3))
    expect(r).toMatchObject({ status: 'executing', level: 'auto', productId: 'p3' })
    expect(r.deadlineAt).toBeUndefined()
    expect(t.engine.getState().pending).toHaveLength(0)
    expect(t.calls).toHaveLength(1)
    expect(t.calls[0]!.at).toBe(T0)
    expect(t.calls[0]!.record).toMatchObject({ kind: 'explain', cartIndex: 3, level: 'auto', reason: { type: 'voice' } })
    await tick(0)
    expect(t.find(r.id)).toMatchObject({ status: 'succeeded', level: 'auto', detail: expect.stringContaining('直接执行') })
  })

  it('控制台能看到刚才直接执行了什么：记录在“最近操作”里，从执行中变成已完成', async () => {
    const t = setup()
    let finish: (r: ExecResult) => void = () => {}
    t.results.push(new Promise<ExecResult>((resolve) => (finish = resolve)))
    const r = t.engine.submit(voice(3))
    expect(t.engine.getState().recent[0]).toMatchObject({ id: r.id, status: 'executing', level: 'auto', detail: expect.stringContaining('直接执行'), reason: { type: 'voice' } })
    finish(OK)
    await tick(0)
    expect(t.engine.getState().recent[0]).toMatchObject({ id: r.id, status: 'succeeded', level: 'auto' })
  })

  it('每次直接执行都记日志，level 记成 auto，带触发的那句话', async () => {
    const t = setup()
    const r = t.engine.submit(voice(3))
    await tick(0)
    const mine = t.logs().filter((l) => l.actionId === r.id)
    expect(mine.map((l) => l.status)).toEqual(['executing', 'succeeded'])
    for (const entry of mine) {
      expect(entry).toMatchObject({ kind: 'explain', feature: 'F2', level: 'auto', cartIndex: 3, productId: 'p3', at: T0, reason: { type: 'voice', text: '给大家介绍一下 3 号链接' } })
    }
  })

  it('开关没开、或配置里没有这一项：照旧出确认卡片', async () => {
    for (const direct of [false, null] as const) {
      const t = setup({ direct })
      const r = t.engine.submit(voice(3))
      expect(r).toMatchObject({ status: 'pendingConfirm', level: 'confirm' })
      await tick(5000)
      expect(t.calls).toHaveLength(0)
    }
  })

  it('拿不准：没有商品表时照旧出卡片；表里没有这个序号照旧拦下', async () => {
    const empty = setup({ products: [] })
    expect(empty.engine.submit(voice(3)).status).toBe('pendingConfirm')
    await tick(5000)
    expect(empty.calls).toHaveLength(0)

    const t = setup()
    expect(t.engine.submit(voice(9))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('没有 9 号') })
    expect(t.calls).toHaveLength(0)
  })

  it('只管语音触发的讲解：时间轴、评论、运营发起的讲解照旧出卡片', async () => {
    const t = setup()
    const reasons: ActionRequest['reason'][] = [
      { type: 'timeline', ruleId: 'r1' },
      { type: 'comment', text: '想看 2 号' },
      { type: 'manual', by: 'operator' }
    ]
    reasons.forEach((reason, i) => {
      expect(t.engine.submit({ ...voice(i + 1), reason }).status).toBe('pendingConfirm')
    })
    await tick(5000)
    expect(t.calls).toHaveLength(0)
  })

  it('只管讲解：语音原因的别的动作不直接执行', async () => {
    const t = setup()
    const bag = t.engine.submit({ kind: 'grantLuckyBag', feature: 'F3', level: 'confirm', targetName: '福袋A', summary: '发福袋', reason: voice(1).reason })
    expect(bag.status).toBe('pendingConfirm')
    await tick(5000)
    expect(t.calls).toHaveLength(0)
  })

  it('F2 是提示档：还是只提示；F2 关闭：拦下', async () => {
    const hint = setup({ levels: { F2: 'hint' } })
    expect(hint.engine.submit(voice(3, 'hint')).status).toBe('hinted')
    expect(hint.engine.submit(voice(2, 'confirm')).status).toBe('hinted')
    const off = setup({ levels: { F2: 'off' } })
    expect(off.engine.submit(voice(3)).status).toBe('blocked')
    await tick(5000)
    expect(hint.calls).toHaveLength(0)
    expect(off.calls).toHaveLength(0)
  })

  it('和 levels.F2 的自动档无关：F2 配成 auto 仍被锁成确认，直接讲解照常；别的原因的讲解不会因此自动执行', async () => {
    const t = setup({ levels: { F2: 'auto' } })
    expect(t.engine.getState().levels.F2).toBe('confirm')
    expect(t.engine.submit(voice(3, 'auto')).status).toBe('executing')
    expect(t.engine.submit({ ...voice(2, 'auto'), reason: { type: 'timeline', ruleId: 'r1' } }).status).toBe('pendingConfirm')
  })

  it('关掉开关后立刻回到出卡片', async () => {
    const t = setup()
    expect(t.engine.submit(voice(3)).status).toBe('executing')
    t.engine.setConfig(makeConfig({ direct: false }))
    expect(t.engine.submit(voice(2)).status).toBe('pendingConfirm')
  })
})

describe('听到口令直接讲解：护栏照旧', () => {
  it('已暂停（启动后还没恢复）时拦下，不执行', async () => {
    const t = setup({ resume: false })
    expect(t.engine.submit(voice(3))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('已暂停') })
    await tick(60_000)
    expect(t.calls).toHaveLength(0)
  })

  it('一键接管：正在执行的叫停，排队的取消，之后 1 秒内以及更久都不执行；恢复后不复活', async () => {
    const t = setup()
    t.results.push(new Promise<ExecResult>(() => {}))
    const a = t.engine.submit(voice(1))
    const b = t.engine.submit(voice(2)) // 排在后面等 1 秒间隔
    expect(t.calls).toHaveLength(1)
    expect(t.find(b.id)?.status).toBe('executing')
    await tick(500)

    t.engine.takeover('hotkey')
    expect(t.calls[0]!.signal.aborted).toBe(true)
    expect(t.find(a.id)?.status).toBe('cancelled')
    expect(t.find(b.id)?.status).toBe('cancelled')
    await tick(1000)
    expect(t.calls).toHaveLength(1)
    expect(t.engine.submit(voice(3)).status).toBe('blocked')
    await tick(600_000)
    expect(t.calls).toHaveLength(1)

    t.engine.resume()
    await tick(60_000)
    expect(t.calls).toHaveLength(1)
    expect(t.engine.submit(voice(3)).status).toBe('executing')
  })

  it('关闭接管覆盖手动操作时，运营手动点过讲解的 10 秒内不直接执行，退回出确认卡片；过了又直接执行', async () => {
    const t = setup({ overrideManualWhileRunning: false })
    t.engine.noteManualAction('explain')
    await tick(9_999)
    const r = t.engine.submit(voice(3))
    expect(r).toMatchObject({ status: 'pendingConfirm', level: 'confirm', detail: expect.stringContaining('手动') })
    await tick(1)
    expect(t.calls).toHaveLength(0)
    expect(t.engine.submit(voice(2)).status).toBe('executing')
  })

  it('关闭接管覆盖手动操作且没开直接讲解时，人工优先还是原来的做法：拦下', () => {
    const t = setup({ direct: false, overrideManualWhileRunning: false })
    t.engine.noteManualAction('explain')
    expect(t.engine.submit(voice(3))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('手动') })
  })

  it('关闭接管覆盖手动操作时，排队等间隔的时候运营手动点了讲解：这次直接执行作废', async () => {
    const t = setup({ overrideManualWhileRunning: false })
    t.engine.submit(voice(1))
    const b = t.engine.submit(voice(2))
    await tick(500)
    t.engine.noteManualAction('explain')
    expect(t.find(b.id)).toMatchObject({ status: 'blocked', detail: expect.stringContaining('手动') })
    await tick(60_000)
    expect(t.calls).toHaveLength(1)
  })

  it('RD-0081：默认开启接管覆盖手动操作时，运营手动点讲解后 1 秒内语音直接讲解可立即覆盖执行、排队中也不取消', async () => {
    const t = setup()
    t.engine.noteManualAction('explain')
    expect(t.logs().some((l) => l.kind === 'explain' && l.summary === '运营在页面上手动操作')).toBe(true)

    await tick(1000)
    const first = t.engine.submit(voice(1))
    expect(first).toMatchObject({ status: 'executing', level: 'auto' })
    const second = t.engine.submit(voice(2))
    expect(second).toMatchObject({ status: 'executing', level: 'auto' })

    // 排队等 1 秒间隔期间运营在页面上手动点过讲解：不取消队列里的自动动作
    await tick(500)
    t.engine.noteManualAction('explain')
    expect(t.find(second.id)?.status).toBe('executing')
    await tick(500)
    expect(t.calls.map((c) => c.record.cartIndex)).toEqual([1, 2])

    // 一键接管后立即停下不再执行
    t.engine.takeover('button')
    expect(t.engine.submit(voice(3))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('已暂停') })
    await tick(60_000)
    expect(t.calls).toHaveLength(2)
  })

  it('两次点击间隔不小于 1 秒：连着两句口令，第二个排队', async () => {
    const t = setup()
    t.engine.submit(voice(1))
    t.engine.submit(voice(2))
    await tick(999)
    expect(t.calls).toHaveLength(1)
    await tick(1)
    expect(t.calls.map((c) => [c.record.cartIndex, c.at - T0])).toEqual([
      [1, 0],
      [2, 1000]
    ])
  })

  it('同一商品正在讲解时不重复点；60 秒内同一商品不重复触发', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 3 } })
    expect(t.engine.submit(voice(3))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('正在讲解') })

    t.engine.submit(voice(2))
    await tick(30_000)
    expect(t.engine.submit(voice(2))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('60 秒') })
    expect(t.calls).toHaveLength(1)
  })
})

describe('主播又说回刚讲过的号', () => {
  it('页面已经换到别的商品：60 秒内也换回来；没换走的、点了没成功的照旧拦', async () => {
    const t = setup()
    const show = (n: number): void => t.engine.reportPage({ currentExplain: { cartIndex: n } })
    show(4)
    t.engine.submit(voice(1))
    await tick(5000)
    // 页面还停在原来的 4 号（没点成）：不算换走
    expect(t.engine.submit(voice(1))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('60 秒') })
    show(1)
    t.engine.submit(voice(2))
    await tick(5000)
    show(2)
    // 核对不到的旧值不算数
    t.engine.reportPage({ currentExplain: { cartIndex: 2, unverifiedSince: Date.now() } })
    expect(t.engine.submit(voice(1))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('60 秒') })
    show(2)
    // 脚本触发的不放开
    expect(t.engine.submit({ ...voice(1), reason: { type: 'timeline', ruleId: 'r' } })).toMatchObject({ status: 'blocked', detail: expect.stringContaining('60 秒') })
    expect(t.engine.submit(voice(1)).status).toBe('executing')
    await tick(5000)
    expect(t.calls.map((c) => c.record.cartIndex)).toEqual([1, 2, 1])
  })

  it('页面还停在这个号、但别的号正在点：排在后面换回来，间隔不低于 1 秒；没有别的在点时照旧拦', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 1 } })
    expect(t.engine.submit(voice(1))).toMatchObject({ status: 'blocked', detail: expect.stringContaining('正在讲解') })
    t.results.push(new Promise<ExecResult>((done) => setTimeout(() => done(OK), 3000)))
    t.engine.submit(voice(2))
    await tick(2000)
    const back = t.engine.submit(voice(1))
    expect(back.status).toBe('executing')
    // 前一个刚点完，页面状态还没报上来：也照样去点，执行器点之前会自己看
    await tick(10_000)
    expect(t.calls.map((c) => [c.record.cartIndex, c.at - T0])).toEqual([[2, 0], [1, 4000]])
    expect(t.find(back.id)?.status).toBe('succeeded')
  })

  it('接管以后，排着队等换回来的一起取消', async () => {
    const t = setup()
    t.engine.reportPage({ currentExplain: { cartIndex: 1 } })
    t.results.push(new Promise<ExecResult>(() => {}))
    t.engine.submit(voice(2))
    await tick(500)
    const back = t.engine.submit(voice(1))
    t.engine.takeover('voice')
    await tick(20_000)
    expect(t.calls).toHaveLength(1)
    expect(t.find(back.id)).toMatchObject({ status: 'cancelled', detail: '一键接管，已取消' })
  })
})

describe('听到口令直接讲解：回读', () => {
  it('一次没成功：记失败、告警，不按商品停用，直接讲解还开着', async () => {
    const t = setup()
    t.results.push(FAIL)
    const r = t.engine.submit(voice(3))
    await tick(1000)
    expect(t.find(r.id)).toMatchObject({ status: 'failed', detail: expect.stringContaining('找不到讲解按钮') })
    expect(t.engine.getState().alerts[0]).toMatchObject({ code: 'pageActionFailed', feature: 'F2' })
    expect(t.engine.getHalted()).toEqual({})
    expect(t.engine.submit(voice(2)).status).toBe('executing')
  })

  it('连续 2 次对不上：告警写明，本场停掉直接讲解、退回确认档', async () => {
    const t = setup()
    t.engine.reportPage({ liveStartedAt: T0 - 60_000 })
    t.results.push(MISMATCH, MISMATCH)
    t.engine.submit(voice(1))
    await tick(1000)
    const second = t.engine.submit(voice(2))
    await tick(1000)
    expect(t.calls).toHaveLength(2)
    expect(t.find(second.id)).toMatchObject({ status: 'failed', detail: expect.stringContaining('先出卡片等你确认') })
    const alert = t.engine.getState().alerts[0]!
    expect(alert).toMatchObject({ code: 'verifyMismatch', feature: 'F2' })
    expect(alert.message).toContain('听到口令直接讲解')
    expect(alert.message).toContain('先出卡片等你确认')
    expect(Object.keys(t.engine.getHalted())).toEqual(['voiceDirectExplain'])
    expect(t.engine.getState().degraded).toEqual({ directExplain: true })

    // 之后的口令出确认卡片，确认了才执行
    const third = t.engine.submit(voice(3))
    expect(third).toMatchObject({ status: 'pendingConfirm', level: 'confirm' })
    await tick(5000)
    expect(t.calls).toHaveLength(2)
    t.engine.confirm(third.id)
    await tick(0)
    expect(t.calls).toHaveLength(3)

    // 接管再恢复、配置重复下发，都不会自己重新打开
    t.engine.takeover('button')
    t.engine.resume()
    t.engine.setConfig(makeConfig())
    expect(t.engine.submit(voice(4)).status).toBe('pendingConfirm')
  })

  it('退回确认档只管本场：新的一场、或运营关掉再打开开关后恢复直接执行', async () => {
    for (const how of ['newSession', 'retoggle'] as const) {
      const t = setup()
      t.engine.reportPage({ liveStartedAt: T0 - 60_000 })
      t.results.push(FAIL, FAIL)
      t.engine.submit(voice(1))
      await tick(1000)
      t.engine.submit(voice(2))
      await tick(1000)
      expect(t.engine.submit(voice(3)).status).toBe('pendingConfirm')

      if (how === 'newSession') {
        t.engine.reportPage({ liveStartedAt: undefined })
        t.engine.reportPage({ liveStartedAt: Date.now() })
      } else {
        t.engine.setConfig(makeConfig({ direct: false }))
        t.engine.setConfig(makeConfig())
      }
      expect(t.engine.getHalted()).toEqual({})
      expect(t.engine.getState().degraded).toBeUndefined()
      expect(t.engine.submit(voice(4)).status).toBe('executing')
    }
  })

  it('成功一次清零：失败、成功、失败不会退回确认档', async () => {
    const t = setup()
    t.results.push(FAIL, OK, FAIL)
    for (const n of [1, 2, 3]) {
      t.engine.submit(voice(n))
      await tick(1000)
    }
    expect(t.calls).toHaveLength(3)
    expect(t.engine.getHalted()).toEqual({})
    expect(t.engine.submit(voice(4)).status).toBe('executing')
  })

  it('执行器让着运营跳过（skipped）：不计入连续失败', async () => {
    const t = setup()
    const SKIP: ExecResult = { ok: false, verified: false, skipped: true }
    t.results.push(FAIL, SKIP, SKIP)
    for (const n of [1, 2, 3]) {
      t.engine.submit(voice(n))
      await tick(1000)
    }
    expect(t.engine.getHalted()).toEqual({})
    expect(t.engine.submit(voice(4)).status).toBe('executing')
  })

  it('确认后执行的讲解失败不算进直接讲解的连续失败', async () => {
    const t = setup()
    t.results.push(FAIL, FAIL)
    t.engine.submit(voice(1)) // 直接执行，失败 1 次
    await tick(1000)
    const byTimeline = t.engine.submit({ ...voice(2), reason: { type: 'timeline', ruleId: 'r1' } })
    t.engine.confirm(byTimeline.id) // 确认后执行，失败
    await tick(1000)
    expect(t.engine.getHalted()).not.toHaveProperty('voiceDirectExplain')
    expect(t.engine.submit(voice(3)).status).toBe('executing')
  })
})

describe('RD-0107 前台挡住语音换品', () => {
  it.each(['直接讲解', '自动档'])('%s 留下原商品的确认卡，确认后只执行一次', async (mode) => {
    const auto = mode === '自动档'
    const level = auto ? 'auto' : 'confirm'
    const t = setup({ direct: !auto, allowAuto: auto, levels: { F2: level }, products: [] })
    t.engine.reportPage({ cart: [{ cartIndex: 3, pageRowId: 'row3', title: '袜子', explaining: false }] })
    t.results.push(VISIBLE)
    const { id } = t.engine.submit(voice(3, level))
    await tick(auto ? 3000 : 0)
    const pageTarget = { rowId: 'row3', title: '袜子' }
    expect(t.engine.getState().pending).toMatchObject([{ id, status: 'pendingConfirm', level: 'confirm', pageTarget, deadlineAt: Date.now() + 10_000 }])
    expect(t.engine.getState().recent).toEqual([])
    expect(t.engine.isExecuting()).toBe(false)
    expect(t.engine.submit(voice(3, level)).status).toBe('blocked')
    t.engine.reportPage({ cart: [{ cartIndex: 3, pageRowId: 'other', title: '换过的商品', explaining: false }] })
    await tick(3000)
    expect(t.calls).toHaveLength(1)
    t.engine.confirm(id)
    t.engine.confirm(id)
    await tick(1000)
    expect(t.calls).toHaveLength(2)
    expect(t.calls[1]?.record).toMatchObject({ id, level: 'confirm', pageTarget })
    expect(t.find(id)?.status).toBe('succeeded')
    expect(t.engine.submit(voice(3, level)).status).toBe('blocked')
  })

  it('确认时前台又出现，原卡按原时间作废，没点过不占用去重时间', async () => {
    const t = setup()
    t.results.push(VISIBLE, { ...VISIBLE, guardBlockKey: 'work:visible:bound' })
    const { id } = t.engine.submit(voice(3))
    await tick(3000)
    t.engine.confirm(id)
    await tick(0)
    expect(t.engine.getState().pending).toMatchObject([{ id, productId: 'p3', deadlineAt: T0 + 10_000 }])
    await tick(7000)
    t.engine.confirm(id)
    expect(t.find(id)?.status).toBe('expired')
    expect(t.calls).toHaveLength(2)
    expect(t.engine.submit(voice(3)).status).toBe('executing')
  })

  it.each(['改口', '操作台', '页面手动', '下播', '接管', '取消'])('%s 后旧卡失效', async (what) => {
    const t = setup()
    t.engine.reportPage({ liveStartedAt: T0 })
    t.results.push(VISIBLE, VISIBLE)
    const { id } = t.engine.submit(voice(3))
    await tick(0)
    expect(t.find(id)?.status).toBe('pendingConfirm')
    if (what === '改口') t.engine.submit(voice(2))
    if (what === '操作台') t.engine.explainByOperator(2)
    if (what === '页面手动') t.engine.noteManualAction('explain')
    if (what === '下播') t.engine.reportPage({ liveStartedAt: undefined })
    if (what === '接管') t.engine.takeover('button')
    if (what === '取消') t.engine.cancel(id)
    t.engine.confirm(id)
    await tick(2000)
    expect(t.find(id)?.status).toBe('cancelled')
    expect(t.calls.filter(c => c.record.id === id)).toHaveLength(1)
    expect(t.engine.getState().pending.map(r => r.cartIndex)).toEqual(what === '改口' ? [2] : [])
  })

  it('旧口令的前台拦截晚到，只保留新口令', async () => {
    const t = setup()
    t.results.push(VISIBLE, VISIBLE)
    t.engine.submit(voice(3))
    t.engine.submit(voice(2))
    await tick(1000)
    expect(t.engine.getState().pending.map(r => r.cartIndex)).toEqual([2])
  })

  it('其他拦截、普通确认卡和发出过输入的操作不再出卡', async () => {
    const t = setup()
    t.results.push({ ...VISIBLE, guardBlockKey: 'browse:checking' }, { ...VISIBLE, skipped: false }, VISIBLE)
    t.engine.submit(voice(1))
    t.engine.submit(voice(2))
    t.engine.setConfig(makeConfig({ direct: false }))
    t.engine.confirm(t.engine.submit(voice(3)).id)
    await tick(3000)
    expect(t.calls).toHaveLength(3)
    expect(t.engine.getState().pending).toEqual([])
    expect(t.engine.getState().recent.map(r => r.status)).toEqual(['failed', 'failed', 'failed'])
  })
})

describe('听到口令直接讲解：和持续讲解衔接', () => {
  it('直接讲解成功后和确认后讲解成功一样开始续弹；换一句口令就换品', async () => {
    const t = setup({ keepExplain: { enabled: true, intervalSec: 60 } })
    t.engine.submit(voice(3))
    await tick(0)
    expect(t.engine.getState().keepExplain).toMatchObject({ cartIndex: 3, count: 0, nextPopAt: T0 + 60_000 })
    await tick(60_000)
    expect(t.calls.map((c) => c.record.kind)).toEqual(['explain', 'explainPop'])

    await tick(10_000)
    t.engine.submit(voice(2))
    await tick(0)
    expect(t.engine.getState().keepExplain).toMatchObject({ cartIndex: 2, count: 0 })
  })

  it('直接讲解没成功不会开始续弹', async () => {
    const t = setup({ keepExplain: { enabled: true, intervalSec: 60 } })
    t.results.push(FAIL)
    t.engine.submit(voice(3))
    await tick(600_000)
    expect(t.engine.getState().keepExplain).toBeUndefined()
    expect(t.calls).toHaveLength(1)
  })
})
