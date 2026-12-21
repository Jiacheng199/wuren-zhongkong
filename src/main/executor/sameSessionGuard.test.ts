import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageRules } from '@shared/adapter'
import type { ActionExecutor, ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type SessionConfig } from '@shared/types'
import type { PageSnapshotEx } from '../../preload/page/protocol'
import { createEngine } from '../engine'
import { createMemoryLogStore } from '../store'
import { automaticCart } from './autoCart'
import type { PageBridgeEx } from './bridge'
import { browseGuard } from './browseGuard'
import { originalExplain } from './hiddenWorkPage'
import { attachCartSweeper, connectPageToEngine, createExplainTracker } from './wire'
import {
  analyzeIdentity,
  buildSameSessionDiag,
  classifyBackgroundGuard,
  createDiagnosticLog,
  type SameSessionDiag
} from './sameSessionGuard'

const BASE_SNAP: PageSnapshotEx = {
  at: 10_000,
  url: 'https://buyin.jinritemai.com/dashboard/live/control',
  page: 'liveConsole',
  loggedIn: true,
  live: true,
  cartPartial: true,
  cartTotalEstimate: 10,
  cart: [
    { cartIndex: 1, title: '1号休闲鞋', pageRowId: 'row-1', explaining: false },
    { cartIndex: 5, title: '5号短靴', pageRowId: 'row-5', explaining: true },
    { cartIndex: 6, title: '6号低帮鞋', pageRowId: 'row-6', explaining: false }
  ],
  currentExplainCartIndex: 5,
  grants: [],
  missing: []
}

const RULES: PageRules = {
  version: '1',
  urlPatterns: { liveConsole: ['buyin.jinritemai.com/dashboard/live/control'], shopAdmin: [], login: ['login'] },
  rules: {}
}

function makeFakeWebContents(url = BASE_SNAP.url, session = { id: 'sess-1' }) {
  const emitter = new EventEmitter()
  const ipc = new EventEmitter()
  let loading = false
  let destroyed = false
  let focused = false
  const wc = Object.assign(emitter, {
    id: Math.floor(Math.random() * 100000),
    session,
    ipc,
    getURL: () => url,
    setURL: (next: string) => { url = next },
    isLoadingMainFrame: () => loading,
    setLoading: (v: boolean) => { loading = v },
    isDestroyed: () => destroyed,
    destroy: () => { destroyed = true; emitter.emit('destroyed') },
    isFocused: () => focused,
    setFocused: (v: boolean) => { focused = v },
    getZoomFactor: () => 1,
    send: vi.fn(),
    sendInputEvent: vi.fn(),
    insertText: vi.fn()
  })
  return wc
}

describe('同场核验与后台工作页状态分类（20261221-124910-8b42）', () => {
  it('区分缺身份且原页在前台、部分字段缺失、加载中、失焦、独立页切换、浏览页各状态，不共用同一笼统文案', () => {
    const missingFront = classifyBackgroundGuard({
      snap: BASE_SNAP,
      workState: 'visible',
      browse: { attached: false, status: 'none', loading: false, conflict: false, missingFields: ['account', 'shop', 'room'] },
      hasIndependentPage: false,
      blocked: false,
      readOnly: false
    })
    expect(missingFront).toBeDefined()
    expect(missingFront!.blockKey).toBe('work:visible:missing')
    expect(missingFront!.actionMessage).toContain('无法核实账号、店铺或直播场次')
    expect(missingFront!.actionMessage).toContain('前台显示')
    expect(missingFront!.actionMessage).toContain('后台运行')
    expect(missingFront!.cartMessage).toContain('未自动补读商品列表')

    const partialFront = classifyBackgroundGuard({
      snap: { ...BASE_SNAP, observedIdentity: { account: '1001', shop: '2002' } },
      workState: 'visible',
      browse: { attached: false, status: 'none', loading: false, conflict: false, missingFields: ['room'] },
      hasIndependentPage: false,
      blocked: false,
      readOnly: false
    })
    expect(partialFront!.blockKey).toBe('work:visible:partial')
    expect(partialFront!.actionMessage).toContain('直播场次')
    expect(partialFront!.actionMessage).not.toContain('1001')
    expect(partialFront!.actionMessage).not.toContain('2002')

    const workLoading = classifyBackgroundGuard({
      snap: BASE_SNAP,
      workState: 'loading',
      browse: { attached: false, status: 'none', loading: false, conflict: false, missingFields: ['account', 'shop', 'room'] },
      hasIndependentPage: false,
      blocked: false,
      readOnly: false
    })
    expect(workLoading!.blockKey).toBe('work:loading')
    expect(workLoading!.actionMessage).toContain('加载')

    const workFocused = classifyBackgroundGuard({
      snap: BASE_SNAP,
      workState: 'focused',
      browse: { attached: false, status: 'none', loading: false, conflict: false, missingFields: ['account', 'shop', 'room'] },
      hasIndependentPage: false,
      blocked: false,
      readOnly: false
    })
    expect(workFocused!.blockKey).toBe('work:focused')
    expect(workFocused!.actionMessage).toContain('焦点')

    const browseConfirmable = classifyBackgroundGuard({
      snap: BASE_SNAP,
      workState: 'ready',
      browse: { attached: true, status: 'confirmable', loading: false, conflict: false, missingFields: ['account', 'shop', 'room'] },
      hasIndependentPage: false,
      blocked: false,
      readOnly: false
    })
    expect(browseConfirmable!.blockKey).toBe('browse:confirmable')
    expect(browseConfirmable!.actionMessage).toContain('确认同一场')
    expect(browseConfirmable!.actionMessage).toContain('取消')

    const browsePaused = classifyBackgroundGuard({
      snap: BASE_SNAP,
      workState: 'ready',
      browse: { attached: true, status: 'paused', loading: false, conflict: true, stopReason: '浏览页与原页的账号、店铺或直播场次不同', missingFields: [] },
      hasIndependentPage: false,
      blocked: false,
      readOnly: false
    })
    expect(browsePaused!.blockKey).toBe('browse:paused')
    expect(browsePaused!.actionMessage).toContain('账号、店铺或直播场次不同')

    const keys = new Set([missingFront, partialFront, workLoading, workFocused, browseConfirmable, browsePaused].map(v => v!.blockKey))
    expect(keys.size).toBe(6)
    const messages = new Set([missingFront, partialFront, workLoading, workFocused, browseConfirmable, browsePaused].map(v => v!.actionMessage))
    expect(messages.size).toBe(6)
  })

  it('analyzeIdentity 区分完整、部分缺失、全缺失与冲突，不返回任何原始 ID 值', () => {
    expect(analyzeIdentity(BASE_SNAP)).toEqual({ state: 'missing', missingFields: ['account', 'shop', 'room'] })
    expect(analyzeIdentity({ ...BASE_SNAP, observedIdentity: { account: '99887766', shop: '55443322' } })).toEqual({
      state: 'partial',
      missingFields: ['room']
    })
    expect(analyzeIdentity({
      ...BASE_SNAP,
      liveIdentity: { account: '99887766', shop: '55443322', room: '11223344' }
    })).toEqual({ state: 'complete', missingFields: [] })
  })

  it('脱敏诊断仅包含约定字段，绝不包含账号、店铺、房间原值、Cookie、评论原文或口令原话', () => {
    const log = createDiagnosticLog(10)
    const record: ActionRecord = {
      id: 'act-1',
      kind: 'explain',
      feature: 'F2',
      level: 'auto',
      cartIndex: 1,
      reason: { type: 'voice', text: '欢迎@张三看看1号链接', verb: '看', cartIndex: 1 },
      summary: '该切到 1 号了',
      createdAt: 1000,
      status: 'executing',
      statusAt: 1000
    }
    const diag: SameSessionDiag = buildSameSessionDiag({
      at: 1001,
      record,
      snap: { ...BASE_SNAP, observedIdentity: { account: 'SECRET_ACC_999', shop: 'SECRET_SHOP_888' } },
      workState: 'visible',
      browse: { attached: false, status: 'none', loading: false, conflict: false, missingFields: ['room'] },
      inputSent: false,
      readbackResult: 'none',
      cancelReason: 'work:visible:partial'
    })
    log.push(diag)
    const serialized = JSON.stringify(log.recent())
    expect(serialized).not.toContain('SECRET_ACC_999')
    expect(serialized).not.toContain('SECRET_SHOP_888')
    expect(serialized).not.toContain('张三')
    expect(serialized).not.toContain('休闲鞋')
    expect(Object.keys(diag).sort()).toEqual([
      'actionId', 'at', 'browseConfirmState', 'cancelReason', 'cartIndex',
      'identityState', 'inputSent', 'kind', 'missingIdentityFields',
      'readbackResult', 'trigger', 'workPageFocused', 'workPageLoading', 'workPageVisible'
    ])
    expect(diag).toMatchObject({
      actionId: 'act-1',
      cartIndex: 1,
      trigger: 'voice',
      identityState: 'partial',
      workPageVisible: true,
      workPageLoading: false,
      workPageFocused: false,
      browseConfirmState: 'none',
      inputSent: false,
      readbackResult: 'none',
      cancelReason: 'work:visible:partial'
    })
  })
})

describe('browseGuard：完整自动放行、部分缺失无冲突一次确认、已知冲突强制停止、关闭/取消解除绑定', () => {
  it('部分字段缺失且无冲突进入 confirmable，确认后 ready；已知冲突强制 paused 且迟到确认无效；关闭后回调 attached=false', async () => {
    const home = makeFakeWebContents()
    const copy = makeFakeWebContents(BASE_SNAP.url, home.session)
    const statuses: string[] = []
    const changes: boolean[] = []
    const pauses: string[] = []
    home.on('wzk-browse-status', (_wc, s) => statuses.push(s))

    let workSnap: PageSnapshotEx = {
      ...BASE_SNAP,
      observedIdentity: { account: '1001', shop: '2002' },
      liveIdentity: undefined
    }
    const copySnap: PageSnapshotEx = {
      ...BASE_SNAP,
      cart: [],
      browsing: true,
      observedIdentity: { account: '1001', shop: '2002' },
      liveIdentity: undefined
    }
    copy.send.mockImplementation((channel: string, msg: { id: number }) => {
      if (channel === 'page:snapshot') {
        queueMicrotask(() => copy.ipc.emit('page:reply', {}, { id: msg.id, ok: true, result: copySnap }))
      } else if (channel === 'page:setRules') {
        queueMicrotask(() => copy.ipc.emit('page:reply', {}, { id: msg.id, ok: true, result: { ok: true, errors: [] } }))
      }
    })

    const engine = createEngine({ logStore: createMemoryLogStore() })
    const guard = browseGuard(
      home as never,
      RULES,
      engine,
      async () => workSnap,
      (attached) => changes.push(attached),
      (why) => pauses.push(why)
    )
    guard.observe(workSnap)
    home.emit('wzk-browse-page', copy)
    expect(changes).toEqual([true])
    copy.ipc.emit('page:snapshotChanged', {}, copySnap)
    expect(statuses.at(-1)).toBe('confirmable')
    expect(guard.allowed()).toBe(false)
    expect(guard.info()).toMatchObject({ attached: true, status: 'confirmable', conflict: false, missingFields: ['room'] })

    home.emit('wzk-browse-confirm', copy)
    await vi.waitFor(() => expect(statuses.at(-1)).toBe('ready'))
    expect(guard.allowed()).toBe(true)

    // 关闭副本后 attached 必须回到 false，解除 bound 锁定
    home.emit('wzk-browse-page', null)
    expect(changes).toEqual([true, false])
    expect(guard.attached()).toBe(false)
    expect(guard.info()).toMatchObject({ attached: false, status: 'none' })

    // 再次打开副本但存在明确字段冲突：立即强制 paused，绝不允许 confirm
    const conflictCopy = makeFakeWebContents(BASE_SNAP.url, home.session)
    const conflictSnap: PageSnapshotEx = {
      ...copySnap,
      observedIdentity: { account: '1001', shop: '9999' }
    }
    home.emit('wzk-browse-page', conflictCopy)
    conflictCopy.ipc.emit('page:snapshotChanged', {}, conflictSnap)
    expect(statuses.at(-1)).toBe('paused')
    expect(pauses.at(-1)).toContain('账号、店铺或直播场次不同')
    expect(guard.info()).toMatchObject({ attached: true, status: 'paused', conflict: true })
    home.emit('wzk-browse-confirm', conflictCopy)
    expect(guard.allowed()).toBe(false)
    guard.dispose()
  })
})

describe('持续讲解防刷屏与 5 → 6 → 1 四种状态回读分支', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 21, 12, 39, 40))
  })
  afterEach(() => vi.useRealTimers())

  function createScenario() {
    const logStore = createMemoryLogStore()
    const engine = createEngine({ logStore, allowAuto: true })
    const cfg: SessionConfig = {
      products: [],
      voice: DEFAULT_VOICE,
      timeline: [],
      levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
      keepExplain: { enabled: true, intervalSec: 10 },
      voiceDirectExplain: { enabled: true },
      limits: { ...DEFAULT_LIMITS }
    }
    engine.setConfig(cfg)
    let onSnap: (s: PageSnapshotEx) => void = () => {}
    const connection = connectPageToEngine(
      { onSnapshot: (l) => { onSnap = l; return () => {} }, onManualAction: () => () => {} },
      engine
    )
    let guardBlock: { key: string; detail: string } | undefined = {
      key: 'work:visible:missing',
      detail: '无法核实账号、店铺或直播场次，且原直播页当前在前台显示（未隐藏），前台不会自动点击或滚动。请点顶部“后台运行”核对同场，或切到其他标签隐藏原页'
    }
    const execCalls: { kind: string; cartIndex?: number; at: number }[] = []
    let inputSentCount = 0
    const executor: ActionExecutor = {
      async execute(record) {
        execCalls.push({ kind: record.kind, cartIndex: record.cartIndex, at: Date.now() })
        if (guardBlock) {
          return { ok: false, verified: false, skipped: true, detail: guardBlock.detail, guardBlockKey: guardBlock.key } as ExecResult
        }
        inputSentCount++
        return { ok: true, verified: true, detail: `已执行 ${record.cartIndex} 号` }
      }
    }
    engine.setExecutor(executor)
    engine.resume()
    onSnap({ ...BASE_SNAP, at: Date.now() })
    const say = (n: number) => engine.submit({
      kind: 'explain',
      feature: 'F2',
      level: 'confirm',
      cartIndex: n,
      summary: `该切到 ${n} 号了`,
      reason: { type: 'voice', text: `讲解${n}号链接`, verb: '讲解', cartIndex: n }
    })
    const logs = () => logStore.recent(500).reverse()
    return {
      engine,
      connection,
      emit: (patch: Partial<PageSnapshotEx>) => onSnap({ ...BASE_SNAP, at: Date.now(), ...patch }),
      say,
      logs,
      execCalls,
      inputSentCount: () => inputSentCount,
      setGuardBlock: (next: typeof guardBlock) => { guardBlock = next }
    }
  }

  it('持续讲解被同一同场护栏原因连续拦截 30 轮（5 分钟）：只记 1 条被拦下，不刷屏最近操作与日志；原因变化或恢复立即清晰反映', async () => {
    const s = createScenario()
    // 连续跑 30 轮（300 秒），模拟现场每 10 秒一次被拦下
    await vi.advanceTimersByTimeAsync(300_000)
    const blockedLogs = s.logs().filter(l => l.kind === 'explainPop' && l.status === 'blocked')
    const execLogs = s.logs().filter(l => l.kind === 'explainPop' && l.status === 'executing')
    expect(blockedLogs).toHaveLength(1)
    expect(execLogs).toHaveLength(1)
    expect(s.engine.getState().recent.filter(r => r.kind === 'explainPop')).toHaveLength(1)
    expect(s.inputSentCount()).toBe(0)

    // 状态变化：用户点了“后台运行”，拦截原因从“原页在前台”变为“浏览页待确认同场” -> 必须清晰可见 1 条新记录
    s.setGuardBlock({ key: 'browse:confirmable', detail: '浏览页待确认同场，请点“确认同一场”' })
    await vi.advanceTimersByTimeAsync(50_000)
    const afterChange = s.logs().filter(l => l.kind === 'explainPop' && l.status === 'blocked')
    expect(afterChange).toHaveLength(2)
    expect(afterChange[1]!.detail).toContain('浏览页待确认同场')

    // 用户确认同场后解除拦截 -> 下一轮立即恢复成功续弹
    s.setGuardBlock(undefined)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(s.engine.getState().keepExplain).toMatchObject({ cartIndex: 5, count: 1 })
    expect(s.inputSentCount()).toBe(1)
  })

  it('5 → 6 → 1 分支 A（首次被拦，页面未变）：6 号与 1 号失败绝不把 1 号标成成功，下一次续弹仍锁定 5 号，且不误拦后续 1 号口令', async () => {
    const s = createScenario()
    await vi.advanceTimersByTimeAsync(25_000)
    const r6 = s.say(6)
    await vi.advanceTimersByTimeAsync(0)
    expect(s.engine.getState().recent.find(r => r.id === r6.id)?.status).toBe('failed')
    expect(s.engine.getState().keepExplain?.cartIndex).toBe(5)

    // 间隔超过 minClickIntervalMs（1 秒），再触发 1 号口令
    await vi.advanceTimersByTimeAsync(1500)
    const r1 = s.say(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(s.engine.getState().recent.find(r => r.id === r1.id)?.status).toBe('failed')
    expect(s.engine.getState().currentExplain?.cartIndex).toBe(5)
    expect(s.engine.getState().keepExplain?.cartIndex).toBe(5)
    expect(s.inputSentCount()).toBe(0)

    // 页面未变，后台解除拦截后再次说 1 号：不会被误判“1 号正在讲解中”，可正常执行成功
    s.setGuardBlock(undefined)
    await vi.advanceTimersByTimeAsync(1500)
    const r1Again = s.say(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(s.engine.getState().recent.find(r => r.id === r1Again.id)?.status).toBe('succeeded')
    expect(s.inputSentCount()).toBe(1)
  })

  it('5 → 6 → 1 分支 B/C（人工另处改为 1 或平台迟到回读到 1）：失败记录保持 failed，页面核实 1 号后可追溯切换续弹目标，且新 1 号口令不重复点', async () => {
    const s = createScenario()
    const r1 = s.say(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(s.engine.getState().recent.find(r => r.id === r1.id)?.status).toBe('failed')
    expect(s.inputSentCount()).toBe(0)

    // 8 秒后页面回读到 1 号已变为讲解中（人工另处操作或平台迟到回读）
    await vi.advanceTimersByTimeAsync(8_000)
    s.emit({
      cart: [
        { cartIndex: 1, title: '1号休闲鞋', pageRowId: 'row-1', explaining: true },
        { cartIndex: 5, title: '5号短靴', pageRowId: 'row-5', explaining: false },
        { cartIndex: 6, title: '6号低帮鞋', pageRowId: 'row-6', explaining: false }
      ],
      currentExplainCartIndex: 1
    })
    // 先前的 1 号失败记录绝不能被改成成功
    expect(s.engine.getState().recent.find(r => r.id === r1.id)?.status).toBe('failed')
    // 持续讲解目标切换到 1 号，日志中明确可追溯来源为“页面回读”
    expect(s.engine.getState().keepExplain?.cartIndex).toBe(1)
    expect(s.logs().some(l => l.kind === 'explainPop' && l.summary.includes('开始持续讲解 1 号') && l.detail?.includes('页面回读'))).toBe(true)

    // 切到 1 号后的第一轮续弹被拦必须可见（新商品），但后续连续拦截不再刷屏
    await vi.advanceTimersByTimeAsync(50_000)
    const pop1Blocks = s.logs().filter(l => l.kind === 'explainPop' && l.status === 'blocked' && l.cartIndex === 1)
    expect(pop1Blocks).toHaveLength(1)

    // 再次听到 1 号口令：已核实 1 号正在讲解中，不重复点
    const r1Repeat = s.say(1)
    expect(r1Repeat.status).toBe('blocked')
    expect(r1Repeat.detail).toContain('1 号正在讲解中，不重复点')
    expect(s.inputSentCount()).toBe(0)
  })

  it('5 → 6 → 1 分支 D（5 号滚出屏幕呈 unverifiedSince 时 1 号被拦，与静默探测期一键接管）：不误判 1 号，接管 1 秒内立即中止', async () => {
    const s = createScenario()
    // 5 号滚出虚拟列表，仅显示 1 号、6 号（均未讲解）
    s.emit({
      cart: [
        { cartIndex: 1, title: '1号休闲鞋', pageRowId: 'row-1', explaining: false },
        { cartIndex: 6, title: '6号低帮鞋', pageRowId: 'row-6', explaining: false }
      ],
      currentExplainCartIndex: undefined,
      cartPartial: true
    })
    expect(s.engine.getState().currentExplain?.cartIndex).toBe(5)
    expect(s.engine.getState().currentExplain?.unverifiedSince).toBeDefined()

    // 1 号被护栏拦截失败：5 号仍保持 unverifiedSince，1 号绝不被标成正在讲解
    const r1 = s.say(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(s.engine.getState().recent.find(r => r.id === r1.id)?.status).toBe('failed')
    expect(s.engine.getState().currentExplain?.cartIndex).toBe(5)
    expect(s.engine.getState().keepExplain?.cartIndex).toBe(5)

    // 先触发 1 轮被拦进入静默探测态，再切到挂起的执行器验证一键接管 1 秒内立即中止
    await vi.advanceTimersByTimeAsync(10_000)
    let aborted = false
    s.engine.setExecutor({
      execute(_record, signal) {
        signal.addEventListener('abort', () => { aborted = true }, { once: true })
        return new Promise(() => {})
      }
    })
    await vi.advanceTimersByTimeAsync(10_000)
    s.engine.takeover('hotkey')
    expect(aborted).toBe(true)
    expect(s.engine.getState().mode).toBe('paused')
    expect(s.engine.getState().keepExplain).toBeUndefined()
    // 静默探测被接管中止后，不会向最近操作写入多余的 cancelled 噪音
    expect(s.engine.getState().recent.filter(r => r.kind === 'explainPop' && r.status === 'cancelled')).toHaveLength(0)
  })

  it('explainTracker 在登出或换场后清空沿用的 unverifiedSince 旧值，避免跨场误沿用', () => {
    const tracker = createExplainTracker()
    expect(tracker.update({ at: 1, cart: BASE_SNAP.cart, currentExplainCartIndex: 5 }, true)).toMatchObject({ cartIndex: 5 })
    expect(tracker.update({ at: 2, cart: [{ cartIndex: 1, title: '1号休闲鞋', explaining: false }], cartPartial: true }, true)).toMatchObject({ cartIndex: 5, unverifiedSince: 2 })
    // 非虚拟列表整份画出且没有 5 号：应清掉旧值
    expect(tracker.update({ at: 3, cart: [{ cartIndex: 1, title: '1号休闲鞋', explaining: false }], cartPartial: false }, true)).toBeUndefined()

    // 登出后重新登录新场次，旧的 unverifiedSince 不得带入新场次
    const reportPage = vi.fn()
    let onSnap: (s: PageSnapshotEx) => void = () => {}
    connectPageToEngine(
      { onSnapshot: (l) => { onSnap = l; return () => {} }, onManualAction: () => () => {} },
      { reportPage, raiseAlert: vi.fn(), clearAlert: vi.fn(), noteManualAction: vi.fn() },
      { cart: false }
    )
    onSnap({ ...BASE_SNAP, at: 100 })
    onSnap({ ...BASE_SNAP, at: 200, page: 'login', loggedIn: false, live: false, cart: [], currentExplainCartIndex: undefined })
    onSnap({ ...BASE_SNAP, at: 300, cart: [{ cartIndex: 1, title: '1号休闲鞋', explaining: false }], currentExplainCartIndex: undefined, cartPartial: true })
    expect(reportPage.mock.calls.at(-1)![0].currentExplain).toBeUndefined()
  })
})

describe('autoCart 与后台动作拦截及目标行未核实互不混淆', () => {
  afterEach(() => vi.useRealTimers())

  it('三类原因文案明确区分：读表未全（autoCart）、目标行未核实（originalExplain）、动作受阻（guard）', async () => {
    vi.useFakeTimers()
    const snapWithKeyNoPid: PageSnapshotEx = {
      ...BASE_SNAP,
      liveIdentity: { account: '1001', shop: '2002', room: '3003' },
      cart: [{ cartIndex: 1, title: '1号休闲鞋', pageRowId: 'row-1', explaining: false }],
      currentExplainCartIndex: undefined
    }
    const source = {
      getSnapshot: async () => snapWithKeyNoPid,
      onSnapshot: () => () => {},
      onManualAction: () => () => {},
      scrollAt: vi.fn()
    } as unknown as PageBridgeEx
    const connection = connectPageToEngine(source, { reportPage: vi.fn(), raiseAlert: vi.fn(), clearAlert: vi.fn(), noteManualAction: vi.fn() })
    const background = {
      reader: vi.fn(),
      current: () => false,
      onNavigation: () => () => {},
      originalOnly: () => false,
      ready: () => true,
      work: { allowed: () => false, lease: async () => () => false },
      describeGuard: () => classifyBackgroundGuard({
        snap: snapWithKeyNoPid,
        workState: 'visible',
        browse: { attached: false, status: 'none', loading: false, conflict: false, missingFields: [] },
        hasIndependentPage: false,
        blocked: false,
        readOnly: false
      })
    }
    const sweeper = automaticCart(source, background as never, connection, attachCartSweeper({ bridge: source, connection }), () => false)
    connection.ingest(snapWithKeyNoPid)
    await vi.advanceTimersByTimeAsync(600)
    // liveIdentity 完整但缺少 productId 且原页在前台：autoCart 明确说明是“缺少稳定商品编号”且“未自动补读”，绝不谎称“无法核实账号、店铺或直播场次”
    const status = sweeper.getStatus()
    expect(status.complete).toBe(false)
    expect(status.reason?.message).toContain('未自动补读商品列表')
    expect(status.reason?.message).toContain('稳定商品编号')
    expect(status.reason?.message).not.toContain('无法核实账号、店铺或直播场次')
    sweeper.stop()

    // originalExplain 目标行未核实（读表未到 9 号）：明确区分“尚未在商品列表中读到”
    const rec: ActionRecord = {
      id: 'act-9', kind: 'explain', feature: 'F2', level: 'confirm', cartIndex: 9,
      reason: { type: 'manual', by: 'operator' }, summary: '讲解 9 号', createdAt: 1, statusAt: 1, status: 'executing'
    }
    expect(() => originalExplain(source, BASE_SNAP, rec, undefined, () => {}, async () => {})).toThrow(/尚未在商品列表中读到/)
  })
})
