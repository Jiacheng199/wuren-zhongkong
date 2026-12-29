/**
 * 长时间运行：用假时钟连续跑 6 小时，持续提交动作、确认、取消、接管、恢复、断网、页面崩溃，
 * 检查引擎对外的各种列表和定时器不会无限增长，并且护栏一直成立（暂停时不调执行器、两次点击间隔 ≥ 1 秒）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionExecutor, ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRequest, type Product, type SessionConfig } from '@shared/types'
import { RECENT_MAX, createEngine } from '../engine'
import { createMemoryLogStore } from '../store'
import { installStabilityCore } from './install'
import { createFakePlatform, fakeMainWindow, fakePage } from './testkit'

const HOURS = 6
const SECONDS = HOURS * 3600
const PRODUCT_COUNT = 30

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-13T18:00:00+08:00'))
})
afterEach(() => vi.useRealTimers())

/** 固定种子的伪随机数：每次跑的结果一样 */
function makeRandom(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 0x1_0000_0000
  }
}

describe('连续运行 6 小时', () => {
  it('列表和定时器不会无限增长，护栏一直成立', async () => {
    const random = makeRandom(20261213)
    const pick = (n: number): number => Math.floor(random() * n)

    const products: Product[] = Array.from({ length: PRODUCT_COUNT }, (_, i) => ({
      id: `p${i + 1}`,
      cartIndex: i + 1,
      title: `商品${i + 1}`,
      aliases: [],
      price: 100,
      priceMin: 40,
      priceMax: 120
    }))
    const config: SessionConfig = {
      products,
      voice: DEFAULT_VOICE,
      timeline: [],
      levels: { F1: 'auto', F2: 'auto', F3: 'auto' },
      limits: { ...DEFAULT_LIMITS, explainDedupeSec: 5, grantMinIntervalMin: 1, grantMaxPerSession: 1000 }
    }

    const logStore = createMemoryLogStore({ max: 2000 })
    // 自动档也打开，把倒数这条路一起跑到
    const engine = createEngine({ logStore, allowAuto: true })
    const fake = createFakePlatform()
    const stability = installStabilityCore({
      engine,
      logStore,
      marker: { crashed: false, recordCrash: () => 1, end: () => {} },
      platform: fake.platform,
      getMainWindow: fakeMainWindow
    })

    let execCalls = 0
    let calledWhilePaused = 0
    let tooFast = 0
    let lastCallAt = Number.NEGATIVE_INFINITY
    const executor: ActionExecutor = {
      execute(_record, signal) {
        const at = Date.now()
        execCalls++
        if (engine.getState().mode !== 'running') calledWhilePaused++
        if (at - lastCallAt < 1000) tooFast++
        lastCallAt = at
        const roll = random()
        // 大多数成功；有的失败、有的回读对不上、有的一直不返回（引擎 15 秒后判超时）
        if (roll < 0.03) return Promise.resolve<ExecResult>({ ok: false, verified: false, detail: '找不到按钮' })
        if (roll < 0.05) return Promise.resolve<ExecResult>({ ok: true, verified: false })
        if (roll < 0.06) return new Promise<ExecResult>(() => {})
        return new Promise<ExecResult>((resolve) => {
          const timer = setTimeout(() => resolve({ ok: true, verified: true }), 200 + pick(600))
          signal.addEventListener('abort', () => clearTimeout(timer))
        })
      }
    }
    engine.setConfig(config)
    engine.setExecutor(executor)
    await fake.ready()
    engine.reportPage({ liveStartedAt: Date.now() })
    engine.resume()

    const request = (): ActionRequest => {
      const level = (['hint', 'confirm', 'auto'] as const)[pick(3)]!
      const n = 1 + pick(PRODUCT_COUNT)
      const roll = pick(10)
      if (roll < 5) return { kind: 'explain', feature: 'F2', level, cartIndex: n, summary: `切到 ${n} 号`, reason: { type: 'voice', text: `讲解 ${n} 号链接`, verb: '讲解', cartIndex: n } }
      if (roll < 6) return { kind: 'grantLuckyBag', feature: 'F3', level, targetName: `福袋${pick(3)}`, summary: '发福袋', reason: { type: 'timeline', ruleId: 'bag' } }
      if (roll < 7) return { kind: 'grantCoupon', feature: 'F3', level, targetName: `券${pick(3)}`, summary: '发券', reason: { type: 'timeline', ruleId: 'coupon' } }
      if (roll < 8) return { kind: 'flashStart', feature: 'F1', level, productId: `p${n}`, toPrice: 30 + pick(100), summary: `${n} 号改价`, reason: { type: 'timeline', ruleId: 'flash' } }
      if (roll < 9) return { kind: 'flashEnd', feature: 'F1', level, productId: `p${n}`, toPrice: 100, summary: `${n} 号恢复原价`, reason: { type: 'timeline', ruleId: 'flash' } }
      // 每条提醒的文字都不一样
      return { kind: 'prompterNotice', feature: 'F4', level: 'hint', summary: `提醒 ${Date.now()}`, reason: { type: 'timeline', ruleId: 'notice' } }
    }

    const max = { pending: 0, recent: 0, alerts: 0, upcoming: 0, halted: 0, timers: 0, logs: 0 }
    let submitted = 0
    let takeovers = 0
    let resumeAt: number | undefined
    let onlineAt: number | undefined
    const page = fakePage(1)

    for (let sec = 1; sec <= SECONDS; sec++) {
      await vi.advanceTimersByTimeAsync(1000)
      const state = engine.getState()

      // 每秒 0–2 个动作请求
      for (let i = pick(3); i > 0; i--) {
        engine.submit(request())
        submitted++
      }
      // 运营：有的确认、有的取消、有的不管（10 秒后作废）
      for (const p of engine.getState().pending) {
        const roll = random()
        if (p.status === 'pendingConfirm' && roll < 0.4) engine.confirm(p.id)
        else if (roll < 0.5) engine.cancel(p.id)
      }
      if (sec % 37 === 0) engine.noteManualAction('explain')
      if (sec % 11 === 0) engine.reportPage({ currentExplain: { cartIndex: 1 + pick(PRODUCT_COUNT) }, onlineCount: 1000 + pick(500) })
      if (sec % 5 === 0) engine.reportMic({ ok: true, level: random(), speaking: random() < 0.5 })
      if (sec % 30 === 0) {
        engine.setUpcoming(Array.from({ length: 5 }, (_, i) => ({ id: `u${sec}-${i}`, ruleId: 'r', dueAt: Date.now() + i * 60_000, summary: '脚本动作', skipped: false })))
        engine.skipUpcoming(`u${sec}-0`)
      }
      if (sec % 301 === 0) engine.raiseAlert({ code: 'micSilent', feature: 'F2', message: `麦克风 5 秒没有信号（${sec}）` })
      if (sec % 307 === 0) engine.clearAlert('micSilent')

      // 每 10 分钟一键接管一次，20 秒后恢复
      if (sec % 600 === 0) {
        engine.takeover(sec % 1200 === 0 ? 'hotkey' : 'button')
        takeovers++
        resumeAt = sec + 20
      }
      // 每 47 分钟断网 30 秒；每 83 分钟页面崩溃一次
      if (sec % (47 * 60) === 0) {
        fake.setOnline(false)
        onlineAt = sec + 30
      }
      if (sec === onlineAt) {
        fake.setOnline(true)
        resumeAt = sec + 20
      }
      if (sec % (83 * 60) === 0) {
        fake.emitRenderGone(page, { reason: 'crashed' })
        resumeAt = sec + 20
      }
      if (sec === resumeAt) engine.resume()
      // 每 2 小时下播再开播
      if (sec % 7200 === 3600) engine.reportPage({ liveStartedAt: undefined })
      if (sec % 7200 === 3660) engine.reportPage({ liveStartedAt: Date.now() })

      max.pending = Math.max(max.pending, state.pending.length)
      max.recent = Math.max(max.recent, state.recent.length)
      max.alerts = Math.max(max.alerts, state.alerts.length)
      max.upcoming = Math.max(max.upcoming, state.upcoming.length)
      max.halted = Math.max(max.halted, Object.keys(engine.getHalted()).length)
      max.timers = Math.max(max.timers, vi.getTimerCount())
      if (sec % 600 === 0) max.logs = Math.max(max.logs, logStore.recent(100_000).length)
    }

    // 确实跑了足够多的东西
    expect(submitted).toBeGreaterThan(15_000)
    expect(execCalls).toBeGreaterThan(1_000)
    expect(takeovers).toBe(HOURS * 6)
    expect(page.reloads).toBe(Math.floor(SECONDS / (83 * 60)))

    // 护栏
    expect(calledWhilePaused).toBe(0)
    expect(tooFast).toBe(0)

    // 列表都有上限
    expect(max.recent).toBeLessThanOrEqual(RECENT_MAX)
    // 同一个动作同时只会有一个在处理：30 个商品的讲解 / 改价 / 恢复 + 6 个福袋和券
    expect(max.pending).toBeLessThanOrEqual(PRODUCT_COUNT * 3 + 6)
    // 停用一项挂一条，另外断网、麦克风、改价越界、页面崩溃各最多一条
    expect(max.alerts).toBeLessThanOrEqual(max.halted + 4)
    expect(max.upcoming).toBeLessThanOrEqual(5)
    expect(max.halted).toBeLessThanOrEqual(PRODUCT_COUNT * 2 + 6)
    expect(max.logs).toBeLessThanOrEqual(2000)
    // 定时器：每个等确认 / 倒数的动作一个，加上执行超时、限速、断网轮询、执行器自己的
    expect(max.timers).toBeLessThanOrEqual(max.pending + 6)

    // 收尾：接管后引擎不留任何定时器，只剩断网轮询；退出后一个不剩
    engine.takeover('button')
    await vi.advanceTimersByTimeAsync(2000)
    expect(engine.getState().pending).toEqual([])
    expect(vi.getTimerCount()).toBe(1)
    expect(fake.blockers()).toBe(1)
    stability.dispose()
    expect(vi.getTimerCount()).toBe(0)
    expect(fake.blockers()).toBe(0)
  }, 120_000)
})
