/**
 * 20261220-214051-a454（0.1.122 讲 5 号迟迟不切、间歇读不到列表）全链路离线回放回归。
 *
 * 严格覆盖：
 * 1. 分句与无标点多号句（4/5 同句、先讲完 4 再看 5）；
 * 2. 预告护栏（RD-0042：讲完 4 再讲 5 / 讲完 1 再讲 7）与连续提到 5 号不再无限续命预告拦截；
 * 3. 模型复核超时（1.5s）、迟到模型结果丢弃、同号重复与弱后续句（提问/感谢）不覆盖强 5 号复核；
 * 4. 等待复核或执行期间，后续 4 号提及 / 4 号续弹 / 4 号状态抖动 / 列表暂失（notConsole / empty cart）不静默吞掉 5 号；
 * 5. 列表暂失后恢复（不锁 60 秒去重、不误退档）、人工手点 5 号（21:39:36 绝不算自动命中）与 21:39:44 防重复；
 * 6. 可追溯性：脱敏日志转换、话术备注含拦截/丢弃原因、脱敏不破坏 21:39:36 手动操作摘要。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type EngineState, type LogEntry, type SessionConfig } from '@shared/types'
import type { PageSnapshotEx } from '../../preload/page/protocol'
import { createEngine } from '../engine'
import { createExecutor } from '../executor/executor'
import { createFakeBridge } from '../executor/fakeBridge'
import { connectPageToEngine } from '../executor/wire'
import { buildSections } from '../feedback/report'
import { buildRecap } from '../recap/report'
import { parseTranscript } from '../recap/transcriptFile'
import { createMemoryLogStore } from '../store'
import type { AsrListeners, StreamingAsr, Timers } from './asr/types'
import { createVoice, type FinalSentence, type VoiceEvent } from './index'
import { analyzeVoiceCommand, parseVoiceCommand } from './parse'
import { createCommandStream } from './stream'

const timers: Timers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

const KEY = 'sk-secret-a454-test-key-0001'
const API = { url: 'https://llm.example.test/v1', model: 'flash', key: KEY }
const yes = (cartIndex: number, why = '主播要讲') => JSON.stringify({ explain: true, cartIndex, why })
const no = (why = '不是要讲') => JSON.stringify({ explain: false, why })

const BASE_CONFIG: SessionConfig = {
  products: [],
  voice: DEFAULT_VOICE,
  timeline: [],
  levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
  voiceDirectExplain: { enabled: true },
  voiceIntentModel: { enabled: true },
  keepExplain: { enabled: true, intervalSec: 10 },
  limits: { ...DEFAULT_LIMITS }
}

function manualProvider() {
  let listeners: AsrListeners | null = null
  const provider: StreamingAsr = {
    name: 'manual',
    needsAudio: false,
    start: async (l) => {
      listeners = l
      l.onState('open')
    },
    sendAudio: () => undefined,
    stop: async () => {
      listeners = null
    }
  }
  return { provider, get l() { return listeners! } }
}

function fakeModel() {
  const pending: Array<(r: { ok: boolean; status: number; text: () => Promise<string> }) => void> = []
  const bodies: string[] = []
  const fetch = vi.fn((_url: string, init: { body: string; signal: AbortSignal }) => {
    bodies.push(init.body)
    return new Promise<{ ok: boolean; status: number; text: () => Promise<string> }>((resolve) => {
      pending.push(resolve)
      init.signal.addEventListener('abort', () => {
        const idx = pending.indexOf(resolve)
        if (idx >= 0) pending.splice(idx, 1)
      })
    })
  })
  const answer = async (content: string) => {
    const next = pending.shift()
    if (!next) throw new Error('没有等待中的模型请求')
    next({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) })
    await vi.advanceTimersByTimeAsync(0)
  }
  return { fetch, answer, bodies, get waiting() { return pending.length }, get first() { return pending[0] } }
}

function makeCart(explainingIndex?: number) {
  return [1, 4, 5, 6, 7].map((cartIndex) => ({
    cartIndex,
    pageRowId: `row-${cartIndex}`,
    title: `商品${cartIndex}号`,
    explaining: cartIndex === explainingIndex
  }))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 20, 21, 35, 0))
})
afterEach(() => vi.useRealTimers())

describe('a454 离线回放：分句、多号句与预告护栏', () => {
  it('无标点“4号讲完了我们来看5号链接”等转品句不误拦 5 号，同时仍拦住真正的预告', () => {
    for (const good of [
      '4号讲完了我们来看5号链接',
      '4号链接已经讲完了我们看5号链接',
      '4号不讲了切一下5号链接',
      '4号卖完了上5号链接',
      '4号讲过了我们来看5号链接'
    ]) {
      const a = analyzeVoiceCommand(good, DEFAULT_VOICE)
      expect(a.command, good).toMatchObject({ type: 'explain', cartIndex: 5 })
      expect(a.candidates, good).toContain(5)
    }

    for (const preview of [
      '讲完4号再讲5号链接',
      '过完4号再过5号链接',
      '讲完1号再讲7号链接',
      '马上过我们的5号链接',
      '待会讲5号链接'
    ]) {
      const a = analyzeVoiceCommand(preview, DEFAULT_VOICE)
      expect(a.command, preview).toBeNull()
      expect(a.candidates, preview).not.toContain(5)
      expect(a.candidates, preview).not.toContain(7)
      expect(a.blocked.some((b) => b.reason === 'later'), preview).toBe(true)
    }
  })

  it('预告 5 号后的紧邻说明被拦，但不会无限刷新预告窗口；超过 3 秒后正常提到 5 号链接应切品', () => {
    const s = createCommandStream({ getTemplate: () => DEFAULT_VOICE })
    // t=0: 预告 5 号（讲完 4 再讲 5）
    expect(s.push({ sentenceId: 's0', text: '讲完4号再讲5号链接', isFinal: true, at: 0 })).toBeNull()
    // t=1500: 紧邻说明（在首次预告 3 秒内，必须拦）
    expect(s.push({ sentenceId: 's1', text: '因为5号链接是加绒的', isFinal: true, at: 1500 })).toBeNull()
    // t=3200: 距真正预告已超过 3 秒（仅距 s1 1.7 秒），此时已正式讲 5 号，不应再被连锁吞掉
    const fired = s.push({ sentenceId: 's2', text: '5号链接今天福利价', isFinal: true, at: 3200 })
    expect(fired?.command).toMatchObject({ type: 'explain', cartIndex: 5 })
  })

  it('保留 RD-0042 与 RD-0010 护栏：感谢下单、复述提问、分句预告均不误切', () => {
    for (const text of ['感谢下单5号链接', '你问的是5号链接吗', '有宝宝问5号链接多少钱', '5号链接卖完了']) {
      expect(parseVoiceCommand(text, DEFAULT_VOICE), text).toBeNull()
    }
    const s = createCommandStream({ getTemplate: () => DEFAULT_VOICE })
    expect(s.push({ sentenceId: 'p1', text: '讲完四号', isFinal: true, at: 0 })).toBeNull()
    expect(s.push({ sentenceId: 'p2', text: '再讲', isFinal: true, at: 800 })).toBeNull()
    expect(s.push({ sentenceId: 'p3', text: '五号链接', isFinal: true, at: 1600 })).toBeNull()
  })
})

describe('a454 离线回放：等待复核期间不被 4 号提及、弱后续句或状态抖动吞掉', () => {
  async function setupVoice(config: SessionConfig = BASE_CONFIG) {
    const logStore = createMemoryLogStore()
    const engine = createEngine({ logStore })
    engine.setConfig(config)
    const clicks: ActionRecord[] = []
    engine.setExecutor({
      execute: async (r) => {
        clicks.push(r)
        return { ok: true, verified: true }
      }
    })
    engine.reportPage({
      liveStartedAt: Date.now() - 10 * 60_000,
      currentExplain: { cartIndex: 4, title: '商品4号' },
      cart: makeCart(4),
      cartUpdatedAt: Date.now()
    })
    engine.resume()
    const p = manualProvider()
    const model = fakeModel()
    const events: VoiceEvent[] = []
    const finals: FinalSentence[] = []
    const voice = createVoice({
      engine,
      getConfig: () => config,
      provider: p.provider,
      timers,
      isLive: () => engine.getState().liveStartedAt !== undefined,
      onEvent: (e) => events.push(e),
      onFinalSentence: (f) => finals.push(f),
      intentJudge: { enabled: () => true, getModelApi: () => API, fetch: model.fetch as never, timeoutMs: 1500 }
    })
    await voice.start()
    let seq = 0
    const say = (text: string, isFinal = true, id?: string) =>
      p.l.onResult({ sentenceId: id ?? `s${seq++}`, text, isFinal, at: Date.now() })
    return { engine, logStore, clicks, p, model, events, finals, voice, say }
  }

  it.each([
    '4号讲完了',
    '4号先不讲了',
    '感谢下单4号链接',
    '你问的是4号链接吗',
    '4号链接这个鞋底特别软',
    '尺码不对可以退换',
    '先别急着拍'
  ])('复核 5 号期间听到“%s”，不中断 5 号复核，超时仍可按规则切到 5 号', async (followUp) => {
    const { clicks, say, voice } = await setupVoice()
    say('来讲解5号链接')
    await vi.advanceTimersByTimeAsync(400)
    // 先来中间结果，再来终句
    say(followUp, false, 'follow')
    await vi.advanceTimersByTimeAsync(200)
    say(followUp, true, 'follow')
    // 到达首次 1.5s 超时
    await vi.advanceTimersByTimeAsync(900)
    expect(clicks.filter((c) => c.kind === 'explain').map((c) => c.cartIndex)).toEqual([5])
    await voice.stop()
  })

  it('复核 5 号（强口令）期间，后续 5 号提问或感谢不覆盖原 5 号复核', async () => {
    const { clicks, model, say, finals, voice } = await setupVoice()
    say('讲解5号链接')
    await vi.advanceTimersByTimeAsync(500)
    say('5号链接多少钱？')
    expect(model.waiting).toBe(1)
    await model.answer(yes(5))
    expect(clicks.filter((c) => c.kind === 'explain').map((c) => c.cartIndex)).toEqual([5])
    expect(finals.find((f) => f.text === '5号链接多少钱？')?.note).toContain('保留原口令')
    await voice.stop()
  })

  it('规则拿不准的 5 号正在等模型复核时，后一句中间结果仍提 5 号不误取消复核', async () => {
    const { clicks, model, say, voice } = await setupVoice()
    say('讲解5号链接是吧') // 规则标 uncertain，需要模型确认
    await vi.advanceTimersByTimeAsync(300)
    say('5号链接这双鞋', false, 'next')
    expect(model.waiting).toBe(1)
    await model.answer(yes(5))
    expect(clicks.filter((c) => c.kind === 'explain').map((c) => c.cartIndex)).toEqual([5])
    await voice.stop()
  })

  it('等待 5 号复核期间：4 号续弹、列表暂失导致 currentExplain 抖动（4→无→4）均不取消 5 号复核', async () => {
    const { engine, clicks, model, say, voice } = await setupVoice()
    // 先把 4 号进入持续讲解（模拟 21:35:05 切到 4 号后）
    engine.startKeepExplain()
    say('来看5号链接')
    await vi.advanceTimersByTimeAsync(300)
    // 列表短暂读不到导致 currentExplain 抖动为 undefined，再恢复为 4 号
    engine.reportPage({ currentExplain: undefined })
    await vi.advanceTimersByTimeAsync(200)
    engine.reportPage({ currentExplain: { cartIndex: 4, title: '商品4号' } })
    expect(model.waiting).toBe(1)
    await model.answer(yes(5))
    expect(clicks.filter((c) => c.kind === 'explain').map((c) => c.cartIndex)).toEqual([5])
    await voice.stop()
  })

  it('复核超时后迟到模型结果（不同号或已过期）一律忽略，绝不重复提交', async () => {
    const { clicks, model, say, voice } = await setupVoice()
    say('讲解5号链接')
    const lateResolve = model.first!
    await vi.advanceTimersByTimeAsync(1500)
    expect(clicks.filter((c) => c.kind === 'explain').map((c) => c.cartIndex)).toEqual([5])
    // 迟到的模型返回了另一个号或同号，均不得再次提交
    lateResolve({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: yes(6) } }] }) })
    await vi.advanceTimersByTimeAsync(3000)
    expect(clicks.filter((c) => c.kind === 'explain').map((c) => c.cartIndex)).toEqual([5])
    await voice.stop()
  })

  it('21:39:36 人工手点 5 号：取消等待中的 5 号复核（不算自动命中），21:39:44 再说 5 号被防重复拦截且备注写明原因', async () => {
    const { engine, clicks, model, say, finals, events, voice } = await setupVoice()
    say('来看5号链接')
    await vi.advanceTimersByTimeAsync(400)
    // 21:39:36 用户手动点 5 号，下一秒页面切到 5 号
    engine.noteManualAction('explain')
    await vi.advanceTimersByTimeAsync(1000)
    engine.reportPage({ currentExplain: { cartIndex: 5, title: '商品5号' }, cart: makeCart(5) })
    await vi.advanceTimersByTimeAsync(1500)
    // 绝不能算自动命中、绝不自动点页面
    expect(clicks.filter((c) => c.kind === 'explain')).toEqual([])
    expect(events.some((e) => e.type === 'judged' && e.decidedBy === 'dropped')).toBe(true)

    // 21:39:44（8 秒后）再说 5 号口令 -> 已在讲解中，防重复拦截，话术备注带具体拦截原因
    await vi.advanceTimersByTimeAsync(6500)
    say('来看5号链接')
    await model.answer(yes(5))
    expect(clicks.filter((c) => c.kind === 'explain')).toEqual([])
    expect(finals.at(-1)?.note).toContain('执行被拦截')
    expect(finals.at(-1)?.note).toContain('5 号正在讲解中')
    await voice.stop()
  })

  it('4 号正在执行续弹时收到 5 号口令：5 号稳妥排队，等续弹结束后满 1 秒立即切到 5 号，不被 4 号续弹覆盖', async () => {
    const logStore = createMemoryLogStore()
    const engine = createEngine({ logStore })
    engine.setConfig(BASE_CONFIG)
    let finishPop: (() => void) | undefined
    const executed: Array<{ kind: string; cartIndex?: number; at: number }> = []
    engine.setExecutor({
      execute: (r) => {
        executed.push({ kind: r.kind, cartIndex: r.cartIndex, at: Date.now() })
        if (r.kind === 'explainPop') {
          return new Promise((resolve) => {
            finishPop = () => resolve({ ok: true, verified: true })
          })
        }
        return Promise.resolve({ ok: true, verified: true })
      }
    })
    engine.reportPage({
      liveStartedAt: Date.now() - 60_000,
      currentExplain: { cartIndex: 4, title: '商品4号' },
      cart: makeCart(4),
      cartUpdatedAt: Date.now()
    })
    engine.resume()
    // 等 10 秒触发 4 号第 1 次续弹并停在执行中
    await vi.advanceTimersByTimeAsync(10_000)
    expect(executed).toHaveLength(1)
    expect(executed[0]).toMatchObject({ kind: 'explainPop', cartIndex: 4 })

    const p = manualProvider()
    const model = fakeModel()
    const voice = createVoice({
      engine,
      getConfig: () => BASE_CONFIG,
      provider: p.provider,
      timers,
      isLive: () => engine.getState().liveStartedAt !== undefined,
      intentJudge: { enabled: () => true, getModelApi: () => API, fetch: model.fetch as never, timeoutMs: 1500 }
    })
    await voice.start()
    p.l.onResult({ sentenceId: 's1', text: '讲解5号链接', isFinal: true, at: Date.now() })
    await model.answer(yes(5))
    // 4 号续弹结束，再等 1 秒点击间隔后应切到 5 号
    finishPop!()
    await vi.advanceTimersByTimeAsync(1100)
    expect(executed.map((e) => [e.kind, e.cartIndex])).toEqual([
      ['explainPop', 4],
      ['explain', 5]
    ])
    await voice.stop()
  })

  it('很久之前自动切过 5 号（仍在 recent 中）时，现在人工手点切回 5 号仍会取消等待中的 6 号复核', async () => {
    const { engine, clicks, model, say, events, voice } = await setupVoice()
    // 先自动切到 5 号（留在 state.recent 里）
    say('讲解5号链接')
    await model.answer(yes(5))
    expect(clicks.map((c) => c.cartIndex)).toEqual([5])
    engine.reportPage({ currentExplain: { cartIndex: 5, title: '商品5号' }, cart: makeCart(5) })

    // 2 分钟后再切回 4 号，随后主播说 6 号但运营手动切回 5 号
    await vi.advanceTimersByTimeAsync(120_000)
    engine.reportPage({ currentExplain: { cartIndex: 4, title: '商品4号' }, cart: makeCart(4) })
    say('讲解6号链接')
    await vi.advanceTimersByTimeAsync(300)
    engine.reportPage({ currentExplain: { cartIndex: 5, title: '商品5号' }, cart: makeCart(5) })
    await vi.advanceTimersByTimeAsync(1500)
    expect(clicks.filter((c) => c.kind === 'explain').map((c) => c.cartIndex)).toEqual([5])
    expect(events.some((e) => e.type === 'judged' && e.decidedBy === 'dropped' && e.dropReason?.includes('已换品'))).toBe(true)
    await voice.stop()
  })
})

describe('a454 离线回放：列表暂失与恢复、执行前检查与脱敏日志', () => {
  it('列表暂失（不在中控台 / 读不到商品列表）一下都没点：不锁 60 秒去重、不退回确认档，恢复后说 5 号立即切品', async () => {
    const logStore = createMemoryLogStore()
    const engine = createEngine({ logStore })
    engine.setConfig(BASE_CONFIG)
    const bridge = createFakeBridge(() => Date.now())
    bridge.state.cart = makeCart(4).map((c) => ({ ...c, price: 99 }))
    const connection = connectPageToEngine(
      { onSnapshot: () => () => undefined, onManualAction: () => () => undefined },
      engine
    )
    const executor = createExecutor({ bridge, verifyPollMs: 10, verifyTimeoutMs: 200 })
    engine.setExecutor(executor)
    // 先上报正常快照（含 4 号讲解中、5 号在列表里）
    const emitSnap = (over: Partial<PageSnapshotEx> = {}) => {
      const snap: PageSnapshotEx = {
        at: Date.now(),
        url: 'https://buyin.jinritemai.com/dashboard/live/control',
        page: bridge.state.page,
        loggedIn: bridge.state.loggedIn,
        live: true,
        cart: bridge.state.cart,
        currentExplainCartIndex: bridge.state.cart.find((c) => c.explaining)?.cartIndex,
        grants: [],
        missing: [],
        ...over
      }
      connection.ingest(snap)
    }
    emitSnap()
    engine.resume()

    const submit5 = () =>
      engine.submit({
        kind: 'explain',
        feature: 'F2',
        level: 'confirm',
        cartIndex: 5,
        summary: '该切到 5 号了',
        reason: { type: 'voice', text: '讲解5号链接', verb: '讲解', cartIndex: 5 }
      })

    // 1) 21:36:08 暂时不在中控台
    bridge.state.page = 'other'
    const r1 = submit5()
    await vi.advanceTimersByTimeAsync(1200)
    expect(engine.getState().recent.find((r) => r.id === r1.id)).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('当前不在直播中控台页面')
    })
    expect(bridge.clicks).toHaveLength(0)

    // 2) 21:36:18 回到中控台但暂时读不到商品列表
    bridge.state.page = 'liveConsole'
    const origGetSnapshot = bridge.getSnapshot.bind(bridge)
    const missingSpy = vi.spyOn(bridge, 'getSnapshot').mockResolvedValueOnce({
      ...(await origGetSnapshot()),
      cart: [],
      missing: ['cart']
    })
    const r2 = submit5()
    await vi.advanceTimersByTimeAsync(1200)
    missingSpy.mockRestore()
    expect(engine.getState().recent.find((r) => r.id === r2.id)).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('暂时读不到商品列表')
    })
    expect(bridge.clicks).toHaveLength(0)
    // 两次都没点页面：直接讲解不应被退回确认档
    expect(engine.getState().degraded).toBeUndefined()

    // 3) 列表恢复后 2 秒内再说 5 号：不该被 60 秒去重锁死，应立即直接切到 5 号
    emitSnap()
    await vi.advanceTimersByTimeAsync(2000)
    const r3 = submit5()
    expect(r3.status).toBe('executing')
    await vi.advanceTimersByTimeAsync(1500)
    expect(engine.getState().recent.find((r) => r.id === r3.id)?.status).toBe('succeeded')
    expect(bridge.state.cart.find((c) => c.cartIndex === 5)?.explaining).toBe(true)

    connection.dispose()
  })

  it('脱敏修复：之前有手动操作评论日志时，21:39:36 手动点讲解的摘要保持“运营在页面上手动操作”，不误改成“回复评论”', () => {
    const now = Date.now()
    const logs: LogEntry[] = [
      { id: 'l1', at: now - 60_000, feature: 'F4', kind: 'replyComment', reason: { type: 'manual', by: 'operator' }, summary: '运营在页面上手动操作' },
      { id: 'l2', at: now - 10_000, feature: 'F2', kind: 'explain', reason: { type: 'manual', by: 'operator' }, summary: '运营在页面上手动操作' }
    ]
    const state: EngineState = {
      mode: 'running',
      liveStartedAt: now - 600_000,
      levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
      upcoming: [],
      pending: [],
      recent: [],
      alerts: [],
      mic: { ok: true, level: 0.5, speaking: true }
    }
    const sec = buildSections({
      now,
      version: '0.1.124',
      system: 'Windows 11',
      device: 'TEST',
      readOnly: false,
      state,
      config: BASE_CONFIG,
      extra: [],
      logs,
      errors: [],
      secrets: []
    }).find((s) => s.id === 'log')!
    expect(sec.text).toContain('讲解｜运营在页面上手动操作｜手动操作')
    expect(sec.text).not.toContain('讲解｜回复评论｜手动操作')
  })

  it('可追溯脱敏日志：模型否决/复核被取代/规则拦截写入 logStore，不含原话与昵称、不被复盘重复计入触发数', async () => {
    const logStore = createMemoryLogStore()
    const engine = createEngine({ logStore })
    engine.setConfig(BASE_CONFIG)
    engine.setExecutor({ execute: async () => ({ ok: true, verified: true }) })
    const startAt = Date.now()
    engine.reportPage({ liveStartedAt: startAt, currentExplain: { cartIndex: 4, title: '商品4号' }, cart: makeCart(4), cartUpdatedAt: startAt })
    engine.resume()
    const p = manualProvider()
    const model = fakeModel()
    const voice = createVoice({
      engine,
      logStore,
      getConfig: () => BASE_CONFIG,
      provider: p.provider,
      timers,
      isLive: () => engine.getState().liveStartedAt !== undefined,
      intentJudge: { enabled: () => true, getModelApi: () => API, fetch: model.fetch as never, timeoutMs: 1500 }
    })
    await voice.start()
    // 1) 规则拦截：预告 5 号（带观众昵称，日志里绝不能泄露）
    p.l.onResult({ sentenceId: 's1', text: '小鹿宝宝等一下，讲完4号再讲5号链接', isFinal: true, at: Date.now() })
    // 2) 超过 3 秒预告窗口后，模型否决：5 号链接（模型理由里故意带昵称，脱敏日志绝不能泄露）
    await vi.advanceTimersByTimeAsync(4000)
    p.l.onResult({ sentenceId: 's2', text: '谢谢小鹿宝宝关注5号链接', isFinal: true, at: Date.now() })
    await model.answer(no('在回复小鹿宝宝'))
    // 3) 复核被后续改口取代
    await vi.advanceTimersByTimeAsync(1000)
    p.l.onResult({ sentenceId: 's3', text: '讲解5号链接', isFinal: true, at: Date.now() })
    await vi.advanceTimersByTimeAsync(400)
    p.l.onResult({ sentenceId: 's4', text: '不对，讲解6号链接', isFinal: true, at: Date.now() })
    await model.answer(yes(6))
    await vi.advanceTimersByTimeAsync(100)

    const logs = logStore.recent(200).reverse()
    const traceLogs = logs.filter((l) => !l.actionId && l.kind === 'explain')
    expect(traceLogs.some((l) => l.summary.includes('口令未触发') && l.detail?.includes('预告稍后讲解'))).toBe(true)
    expect(traceLogs.some((l) => l.summary.includes('口令复核判定不切') && l.summary.includes('5 号'))).toBe(true)
    expect(traceLogs.some((l) => l.summary.includes('口令复核未提交') && l.detail?.includes('改口为 6 号'))).toBe(true)
    // 不泄露原话和观众昵称
    expect(JSON.stringify(traceLogs)).not.toContain('小鹿宝宝')

    // 复盘里只把真正提交的 6 号算作触发口令，不被脱敏诊断日志重复计数
    const recap = buildRecap(
      { id: '话术-20261220-2135', startedAt: startAt, endedAt: Date.now() + 5000, state: 'ended' },
      logs,
      parseTranscript([])
    )
    expect(recap.voice.total).toBe(1)

    // 反馈摘要里能直接看到 5 号为什么没切（且无昵称泄露）
    const feedback = buildSections({
      now: Date.now() + 5000,
      version: '0.1.124',
      system: 'Windows 11',
      device: 'TEST',
      readOnly: false,
      state: engine.getState(),
      config: BASE_CONFIG,
      extra: [],
      logs,
      errors: [],
      secrets: [KEY]
    }).find((s) => s.id === 'log')!
    expect(feedback.text).toContain('口令未触发（5 号）')
    expect(feedback.text).toContain('口令复核判定不切（候选 5 号）')
    expect(feedback.text).toContain('口令复核未提交（候选 5 号）')
    expect(feedback.text).not.toContain('小鹿宝宝')
    expect(feedback.text).not.toContain(KEY)

    await voice.stop()
  })
})
