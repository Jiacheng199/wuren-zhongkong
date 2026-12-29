import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageRules } from '@shared/adapter'
import type { ActionExecutor, ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type ActionRecord, type SessionConfig } from '@shared/types'
import { PAGE_EVENTS_EX, type PageSnapshotEx } from '../../preload/page/protocol'
import { createEngine } from '../engine'
import { createMemoryLogStore } from '../store'
import { automaticCart } from './autoCart'
import type { PageBridgeEx } from './bridge'
import { isLiveControlUrl } from './backgroundExplain'
import { browseGuard } from './browseGuard'
import { hiddenHint, originalExplain } from './hiddenWorkPage'
import { isModalBlockedReason } from './blockerMessage'
import { attachCartSweeper, connectPageToEngine, createExplainTracker } from './wire'
import {
  analyzeIdentity,
  buildSameSessionDiag,
  classifyBackgroundGuard,
  createDiagnosticLog,
  formatBackgroundFeedbackLines,
  summarizeBackgroundState,
  type BackgroundExplainState,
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
    expect(missingFront!.actionMessage).toMatch(/^原直播页当前在前台显示（未隐藏）/)
    expect(missingFront!.actionMessage).toContain('无法核实账号、店铺或直播场次')
    expect(missingFront!.actionMessage).toContain('前台显示')
    expect(missingFront!.actionMessage).toContain('开启后台运行')
    expect(missingFront!.actionMessage).toContain('后台运行')
    expect(missingFront!.cartMessage).toContain('未自动补读商品列表')
    expect(hiddenHint).toBe(missingFront!.actionMessage)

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

    const browseChecking = classifyBackgroundGuard({
      snap: BASE_SNAP,
      workState: 'ready',
      browse: { attached: true, status: 'checking', loading: false, conflict: false, missingFields: ['account', 'shop', 'room'] },
      hasIndependentPage: false,
      blocked: false,
      readOnly: false
    })
    expect(browseChecking!.blockKey).toBe('browse:checking')
    expect(browseChecking!.actionMessage).toContain('请稍候')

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

    const keys = new Set([missingFront, partialFront, workLoading, workFocused, browseChecking, browsePaused].map(v => v!.blockKey))
    expect(keys.size).toBe(6)
    const messages = new Set([missingFront, partialFront, workLoading, workFocused, browseChecking, browsePaused].map(v => v!.actionMessage))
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

describe('browseGuard：没有冲突自动放行、已知冲突强制停止、关闭解除绑定', () => {
  it('部分字段缺失且无冲突直接 ready；关闭后回调 attached=false；已知冲突强制 paused', () => {
    const home = makeFakeWebContents()
    const copy = makeFakeWebContents(BASE_SNAP.url, home.session)
    const statuses: string[] = []
    const changes: boolean[] = []
    const pauses: string[] = []
    home.on('wzk-browse-status', (_wc, s) => statuses.push(s))

    const workSnap: PageSnapshotEx = {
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

    const engine = createEngine({ logStore: createMemoryLogStore() })
    const guard = browseGuard(
      home as never,
      RULES,
      engine,
      (attached) => changes.push(attached),
      (why) => pauses.push(why)
    )
    guard.observe(workSnap)
    home.emit('wzk-browse-page', copy)
    expect(changes).toEqual([true])
    expect(guard.allowed()).toBe(false)
    copy.ipc.emit('page:snapshotChanged', {}, copySnap)
    expect(statuses).toEqual(['checking', 'ready'])
    expect(guard.allowed()).toBe(true)
    expect(guard.info()).toMatchObject({ attached: true, status: 'ready', conflict: false, missingFields: ['room'] })

    // 关闭副本后 attached 必须回到 false，解除 bound 锁定
    home.emit('wzk-browse-page', null)
    expect(changes).toEqual([true, false])
    expect(guard.attached()).toBe(false)
    expect(guard.info()).toMatchObject({ attached: false, status: 'none' })

    // 再次打开副本但存在明确字段冲突：立即强制 paused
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
    expect(guard.allowed()).toBe(false)
    // 停了以后，副本再读回一致的值也不会自己恢复
    conflictCopy.ipc.emit('page:snapshotChanged', {}, copySnap)
    expect(statuses.at(-1)).toBe('paused')
    expect(guard.allowed()).toBe(false)
    guard.dispose()
  })

  it('browseGuard 允许合法 query/普通锚点，拒绝 #/screen 与 #!/screen 子路由，并响应 wzk-browse-query-ready 与加载结束后恢复', () => {
    const home = makeFakeWebContents('https://buyin.jinritemai.com/dashboard/live/control?room=123#top')
    const readyEvents: boolean[] = []
    home.on('wzk-browse-ready', (r: boolean) => readyEvents.push(r))

    const engine = createEngine({ logStore: createMemoryLogStore() })
    const guard = browseGuard(
      home as never,
      RULES,
      engine,
      () => {},
      () => {}
    )

    // 带合法 query 和普通锚点：应放行 wzk-browse-ready(true)
    guard.observe({ ...BASE_SNAP, url: 'https://buyin.jinritemai.com/dashboard/live/control?room=123#top' })
    expect(readyEvents.at(-1)).toBe(true)

    // 模拟 did-start-navigation 清空 webTabs.available 后触发同步查询 wzk-browse-query-ready：立即回复 true
    readyEvents.length = 0
    home.emit('wzk-browse-query-ready')
    expect(readyEvents).toEqual([true])

    // 加载中 -> 加载结束首次收到快照时自动重发 wzk-browse-ready(true)
    readyEvents.length = 0
    home.setLoading(true)
    guard.observe({ ...BASE_SNAP, url: 'https://buyin.jinritemai.com/dashboard/live/control?room=123' })
    home.setLoading(false)
    guard.observe({ ...BASE_SNAP, url: 'https://buyin.jinritemai.com/dashboard/live/control?room=123' })
    expect(readyEvents).toEqual([true])

    // #/screen 与 #!/screen 子路由必须拒绝
    guard.observe({ ...BASE_SNAP, url: 'https://buyin.jinritemai.com/dashboard/live/control?room=123#/screen' })
    expect(readyEvents.at(-1)).toBe(false)
    guard.observe({ ...BASE_SNAP, url: 'https://buyin.jinritemai.com/dashboard/live/control?room=123' })
    expect(readyEvents.at(-1)).toBe(true)
    guard.observe({ ...BASE_SNAP, url: 'https://buyin.jinritemai.com/dashboard/live/control#!/screen' })
    expect(readyEvents.at(-1)).toBe(false)

    // dispose 后不再响应 wzk-browse-query-ready
    readyEvents.length = 0
    guard.dispose()
    home.emit('wzk-browse-query-ready')
    expect(readyEvents).toEqual([])
  })

  it('isLiveControlUrl 允许合法中控台带 query 与普通锚点，严格拦截子路由与非白名单地址', () => {
    expect(isLiveControlUrl('https://buyin.jinritemai.com/dashboard/live/control')).toBe(true)
    expect(isLiveControlUrl('https://buyin.jinritemai.com/dashboard/live/control/')).toBe(true)
    expect(isLiveControlUrl('https://buyin.jinritemai.com/dashboard/live/control?room_id=123&tab=cart')).toBe(true)
    expect(isLiveControlUrl('https://buyin.jinritemai.com/dashboard/live/control?room_id=123#section')).toBe(true)
    expect(isLiveControlUrl('https://buyin.jinritemai.com/dashboard/live/control#/screen')).toBe(false)
    expect(isLiveControlUrl('https://buyin.jinritemai.com/dashboard/live/control#!/screen')).toBe(false)
    expect(isLiveControlUrl('https://buyin.jinritemai.com/dashboard/live/other')).toBe(false)
    expect(isLiveControlUrl('http://buyin.jinritemai.com/dashboard/live/control')).toBe(false)
    expect(isLiveControlUrl('https://buyin.jinritemai.com:8443/dashboard/live/control')).toBe(false)
    expect(isLiveControlUrl('https://evil.example.com/dashboard/live/control')).toBe(false)
  })
})

describe('summarizeBackgroundState 全相位映射与 formatBackgroundFeedbackLines 脱敏验证', () => {
  const makeBg = (patch: Partial<BackgroundExplainState> = {}): BackgroundExplainState => ({
    workState: 'visible',
    browse: { attached: false, status: 'none', loading: false, conflict: false, missingFields: ['account', 'shop', 'room'] },
    hasIndependentPage: false,
    blocked: false,
    readOnly: false,
    snapLive: true,
    identityState: 'missing',
    missingFields: ['account', 'shop', 'room'],
    ...patch
  })

  it('准确映射 idle / loading / paused / checking / focused / visible / ready 七种相位', () => {
    // 1. idle（未安装 / 只读 / 未开播 / detached）
    expect(summarizeBackgroundState({})).toMatchObject({ phase: 'idle', canEnterBrowse: false, hasBrowseCopy: false })
    expect(summarizeBackgroundState({ bgState: makeBg({ readOnly: true }) })).toMatchObject({ phase: 'idle', reason: 'guard:readOnly' })
    expect(summarizeBackgroundState({ bgState: makeBg({ snapLive: false }) })).toMatchObject({ phase: 'idle', reason: 'live:idle' })
    expect(summarizeBackgroundState({ bgState: makeBg({ workState: 'detached' }) })).toMatchObject({ phase: 'idle', reason: 'work:detached' })

    // 2. loading（原页加载 / 浏览页加载 / 标签加载）
    expect(summarizeBackgroundState({ bgState: makeBg({ workState: 'loading' }) })).toMatchObject({ phase: 'loading', reason: 'work:loading' })
    expect(summarizeBackgroundState({
      bgState: makeBg({ browse: { attached: true, status: 'checking', loading: true, conflict: false, missingFields: [] } })
    })).toMatchObject({ phase: 'loading', reason: 'browse:loading', hasBrowseCopy: true })

    // 3. paused（guard blocked / browse paused / conflict）
    expect(summarizeBackgroundState({ bgState: makeBg({ blocked: true }) })).toMatchObject({ phase: 'paused', reason: 'guard:blocked' })
    expect(summarizeBackgroundState({
      bgState: makeBg({ workState: 'ready', browse: { attached: true, status: 'paused', loading: false, conflict: true, missingFields: [] } })
    })).toMatchObject({ phase: 'paused', reason: 'browse:conflict', hasBrowseCopy: true })

    // 4. checking
    expect(summarizeBackgroundState({
      bgState: makeBg({ workState: 'ready', browse: { attached: true, status: 'checking', loading: false, conflict: false, missingFields: [] }, missingFields: [] }),
      tabState: { hasBrowse: true, canBrowse: true, status: 'checking' }
    })).toMatchObject({ phase: 'checking', reason: 'browse:checking' })

    // 5. focused
    expect(summarizeBackgroundState({
      bgState: makeBg({ workState: 'focused' }),
      tabState: { hasBrowse: false, canBrowse: true }
    })).toMatchObject({ phase: 'focused', reason: 'work:focused' })

    // 6. visible（无副本缺身份 & 有已就绪副本但切回原页）
    expect(summarizeBackgroundState({
      bgState: makeBg({ workState: 'visible' }),
      tabState: { hasBrowse: false, canBrowse: true }
    })).toMatchObject({
      phase: 'visible',
      canEnterBrowse: true,
      hasBrowseCopy: false,
      reason: 'work:visible:missing',
      missingFields: ['account', 'shop', 'room']
    })
    expect(summarizeBackgroundState({
      bgState: makeBg({
        workState: 'visible',
        browse: { attached: true, status: 'ready', loading: false, conflict: false, missingFields: [] },
        identityState: 'complete',
        missingFields: []
      }),
      tabState: { hasBrowse: true, canBrowse: true, active: 0, status: 'ready' }
    })).toMatchObject({
      phase: 'visible',
      canEnterBrowse: true,
      hasBrowseCopy: true,
      reason: 'work:visible:bound'
    })

    // 7. ready（隐藏原页 / 浏览页就绪 / 独立离屏页）
    expect(summarizeBackgroundState({
      bgState: makeBg({ workState: 'ready', browse: { attached: true, status: 'ready', loading: false, conflict: false, missingFields: [] }, missingFields: [] }),
      tabState: { hasBrowse: true, canBrowse: true, active: 2, status: 'ready' }
    })).toMatchObject({ phase: 'ready', reason: 'browse:ready', hasBrowseCopy: true })
    expect(summarizeBackgroundState({
      bgState: makeBg({ workState: 'visible', hasIndependentPage: true, identityState: 'complete', missingFields: [] }),
      tabState: { hasBrowse: false, canBrowse: true }
    })).toMatchObject({ phase: 'ready', reason: 'independent:ready' })
    expect(summarizeBackgroundState({
      bgState: makeBg({ workState: 'ready', missingFields: ['room'] }),
      tabState: { hasBrowse: false, canBrowse: true }
    })).toMatchObject({ phase: 'ready', reason: 'work:ready' })
  })

  it('formatBackgroundFeedbackLines 输出 1~2 行纯脱敏诊断，最多 5 条且绝不泄漏 URL/query/账号/店铺/场次/商品名/评论/语音', () => {
    const bgState = makeBg({
      workState: 'visible',
      browse: {
        attached: false,
        status: 'none',
        loading: false,
        conflict: false,
        stopReason: 'https://buyin.jinritemai.com/dashboard/live/control?room_id=SECRET_ROOM_999&account=ACC_888',
        missingFields: ['account', 'shop', 'room']
      }
    })
    const singleLine = formatBackgroundFeedbackLines({
      bgState,
      tabState: { hasBrowse: false, canBrowse: true, reason: 'https://leak.invalid/?token=SECRET_TOKEN' }
    })
    expect(singleLine).toHaveLength(1)
    expect(singleLine[0]).toContain('后台工作页：原页在前台未隐藏')
    expect(singleLine[0]).toContain('浏览副本：无')
    expect(singleLine[0]).toContain('后台运行入口：可用')
    expect(singleLine[0]).toContain('缺失身份字段：账号、店铺、直播场次')

    const diags: SameSessionDiag[] = Array.from({ length: 7 }, (_, i) => ({
      at: 1000 + i,
      actionId: `act-${i}`,
      kind: i % 2 === 0 ? 'explain' : 'explainPop',
      cartIndex: i + 1,
      trigger: 'voice',
      identityState: 'missing',
      missingIdentityFields: ['account', 'shop', 'room'],
      workPageVisible: true,
      workPageLoading: false,
      workPageFocused: false,
      browseConfirmState: 'none',
      inputSent: false,
      readbackResult: 'none',
      // 模拟脏 cancelReason 试图注入敏感信息，必须被脱敏过滤
      cancelReason: i === 6 ? 'https://buyin.jinritemai.com/?room_id=SECRET_ROOM_999 评论原话' : 'work:visible:missing'
    }))

    const lines = formatBackgroundFeedbackLines({
      bgState,
      tabState: { hasBrowse: false, canBrowse: true, reason: 'https://leak.invalid/?token=SECRET_TOKEN' },
      diagnostics: diags
    })
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('后台近5次诊断：')
    // 仅保留最近 5 条（#3 ~ #7，不含 #1、#2）
    expect(lines[1]!.split(' | ')).toHaveLength(5)
    expect(lines[1]).not.toContain('#1[')
    expect(lines[1]).not.toContain('#2[')
    expect(lines[1]).toContain('#3[')
    expect(lines[1]).toContain('#7[')
    expect(lines[1]).toContain('@other]')

    const joined = lines.join('\n')
    expect(joined).not.toContain('http')
    expect(joined).not.toContain('SECRET_ROOM_999')
    expect(joined).not.toContain('ACC_888')
    expect(joined).not.toContain('SECRET_TOKEN')
    expect(joined).not.toContain('评论原话')
    expect(joined).not.toContain('room_id')
  })

  it('RD-0063：summarizeBackgroundState 与 formatBackgroundFeedbackLines 透传白名单 probeStage 并过滤脏值', () => {
    const withCopy = makeBg({
      workState: 'ready',
      browse: {
        attached: true,
        status: 'checking',
        loading: false,
        conflict: false,
        probeStage: 'rulesPending',
        missingFields: ['room']
      },
      missingFields: ['room']
    })
    const summary = summarizeBackgroundState({
      bgState: withCopy,
      tabState: { hasBrowse: true, canBrowse: true, status: 'checking' }
    })
    expect(summary).toMatchObject({
      phase: 'checking',
      hasBrowseCopy: true,
      probeStage: 'rulesPending'
    })
    const lines = formatBackgroundFeedbackLines({
      bgState: withCopy,
      tabState: { hasBrowse: true, canBrowse: true, status: 'checking' }
    })
    expect(lines[0]).toContain('核验阶段：rulesPending')

    // 无浏览副本时不透传 probeStage
    const noCopy = makeBg({
      workState: 'visible',
      browse: {
        attached: false,
        status: 'none',
        loading: false,
        conflict: false,
        probeStage: 'waitingReady',
        missingFields: []
      }
    })
    expect(summarizeBackgroundState({ bgState: noCopy, tabState: { hasBrowse: false, canBrowse: true } }).probeStage).toBeUndefined()
    expect(formatBackgroundFeedbackLines({ bgState: noCopy, tabState: { hasBrowse: false, canBrowse: true } })[0]).not.toContain('核验阶段')

    // 脏 probeStage（试图注入 URL/ID）必须被白名单丢弃
    const dirtyCopy = makeBg({
      workState: 'ready',
      browse: {
        attached: true,
        status: 'paused',
        loading: false,
        conflict: false,
        probeStage: 'https://buyin.jinritemai.com/?room_id=SECRET_999' as never,
        missingFields: []
      }
    })
    const dirtySummary = summarizeBackgroundState({
      bgState: dirtyCopy,
      tabState: { hasBrowse: true, canBrowse: true, status: 'paused' }
    })
    expect(dirtySummary.probeStage).toBeUndefined()
    const dirtyLines = formatBackgroundFeedbackLines({
      bgState: dirtyCopy,
      tabState: { hasBrowse: true, canBrowse: true, status: 'paused' }
    })
    expect(dirtyLines.join('\n')).not.toContain('SECRET_999')
    expect(dirtyLines.join('\n')).not.toContain('核验阶段')
  })
})

describe('RD-0063 browseGuard 浏览副本握手修复、长加载放行、in-page 导航与脱敏 probeStage', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('直播视频流/慢 CDN 导致 copy.isLoadingMainFrame() 长期为 true 时：dom-ready 后主动握手直接进入 ready，不触发 12s/30s 误超时，且真正跨文档重载立即暂停', async () => {
    const home = makeFakeWebContents()
    const copy = makeFakeWebContents(BASE_SNAP.url, home.session)
    const statuses: string[] = []
    const pauses: string[] = []
    home.on('wzk-browse-status', (_wc, s) => statuses.push(s))

    const workSnap: PageSnapshotEx = { ...BASE_SNAP, observedIdentity: undefined, liveIdentity: undefined }
    const copySnap: PageSnapshotEx = {
      ...BASE_SNAP,
      cart: [],
      browsing: true,
      observedIdentity: undefined,
      liveIdentity: undefined,
      missing: []
    }
    let setRulesCalls = 0
    let getSnapshotCalls = 0
    copy.send.mockImplementation((channel: string, msg: { id: number }) => {
      if (channel === 'page:setRules') {
        setRulesCalls++
        queueMicrotask(() => copy.ipc.emit('page:reply', {}, { id: msg.id, ok: true, result: { ok: true, errors: [] } }))
      } else if (channel === 'page:snapshot') {
        getSnapshotCalls++
        queueMicrotask(() => copy.ipc.emit('page:reply', {}, { id: msg.id, ok: true, result: copySnap }))
      }
    })

    const engine = createEngine({ logStore: createMemoryLogStore() })
    const guard = browseGuard(
      home as never,
      RULES,
      engine,
      () => {},
      (why) => pauses.push(why)
    )
    guard.observe(workSnap)

    // 模拟真实 Chromium：打开副本后一直处于 isLoadingMainFrame() === true
    copy.setLoading(true)
    home.emit('wzk-browse-page', copy)
    copy.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(guard.info()).toMatchObject({ attached: true, status: 'checking', loading: true, probeStage: 'mainFrameLoading' })

    // DOM 就绪，但视频预览流 / 慢 CDN 仍使 isLoadingMainFrame() === true
    copy.emit('dom-ready')
    await vi.advanceTimersByTimeAsync(10)
    expect(setRulesCalls).toBe(1)
    expect(getSnapshotCalls).toBe(1)
    expect(statuses.at(-1)).toBe('ready')
    expect(guard.info()).toMatchObject({ attached: true, status: 'ready', loading: false, probeStage: 'ok' })
    expect(guard.allowed()).toBe(true)

    // 推进 35 秒：deadline 与 probeTimer 已清除，不误超时也不再发轮询 RPC
    await vi.advanceTimersByTimeAsync(35_000)
    expect(pauses).toEqual([])
    expect(statuses.at(-1)).toBe('ready')
    expect(getSnapshotCalls).toBe(1)
    expect(guard.allowed()).toBe(true)
    expect(guard.info()).toMatchObject({ status: 'ready', loading: false, probeStage: 'ok' })

    // 真正跨文档重载必须立即强制暂停（安全护栏不可放宽）
    copy.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(statuses.at(-1)).toBe('paused')
    expect(pauses.at(-1)).toContain('浏览页已重新加载')
    expect(guard.allowed()).toBe(false)
    expect(guard.info()).toMatchObject({ status: 'paused', loading: true, probeStage: 'mainFrameLoading' })

    guard.dispose()
  })

  it('首次 setRules 超时或快照返回 missing=["rules"] 时静默重试，轮询成功后立刻停止定时器', async () => {
    const home = makeFakeWebContents()
    const copy = makeFakeWebContents(BASE_SNAP.url, home.session)
    const statuses: string[] = []
    home.on('wzk-browse-status', (_wc, s) => statuses.push(s))

    const workSnap: PageSnapshotEx = {
      ...BASE_SNAP,
      liveIdentity: { account: '1001', shop: '2002', room: '3003' }
    }
    const copySnap: PageSnapshotEx = {
      ...workSnap,
      cart: [],
      browsing: true,
      missing: []
    }

    let setRulesAttempts = 0
    let snapAttempts = 0
    let failSetRules = true
    copy.send.mockImplementation((channel: string, msg: { id: number }) => {
      if (channel === 'page:setRules') {
        setRulesAttempts++
        if (failSetRules) {
          // 首次 ready 期间下发规则报错（含 bridge 被动下发与 probeCopy 首次尝试）
          queueMicrotask(() => copy.ipc.emit('page:reply', {}, { id: msg.id, ok: false, error: 'temporary' }))
        } else {
          queueMicrotask(() => copy.ipc.emit('page:reply', {}, { id: msg.id, ok: true, result: { ok: true, errors: [] } }))
        }
      } else if (channel === 'page:snapshot') {
        snapAttempts++
        if (snapAttempts === 1) {
          // 首次快照回报规则尚未生效
          queueMicrotask(() => copy.ipc.emit('page:reply', {}, {
            id: msg.id,
            ok: true,
            result: { ...copySnap, page: 'other', live: false, missing: ['rules'] }
          }))
        } else {
          queueMicrotask(() => copy.ipc.emit('page:reply', {}, { id: msg.id, ok: true, result: copySnap }))
        }
      }
    })

    const engine = createEngine({ logStore: createMemoryLogStore() })
    const guard = browseGuard(
      home as never,
      RULES,
      engine,
      () => {},
      () => {},
      undefined,
      { checkTimeoutMs: 20_000, probeIntervalMs: 1000 }
    )
    guard.observe(workSnap)
    home.emit('wzk-browse-page', copy)

    // 1. page:ready 到达，首次 setRules 失败 -> 停在 rulesPending，且不产生未捕获异常
    copy.ipc.emit('page:ready', {}, { url: BASE_SNAP.url, title: '' })
    await vi.advanceTimersByTimeAsync(10)
    const afterReadyRules = setRulesAttempts
    expect(afterReadyRules).toBeGreaterThanOrEqual(1)
    expect(snapAttempts).toBe(0)
    expect(guard.info()).toMatchObject({ status: 'checking', probeStage: 'rulesPending' })

    // 2. 下一轮轮询：setRules 成功但 snapshot 返回 missing=['rules'] -> 重置 rulesAcked=false，仍为 rulesPending
    failSetRules = false
    await vi.advanceTimersByTimeAsync(1000)
    expect(setRulesAttempts).toBe(afterReadyRules + 1)
    expect(snapAttempts).toBe(1)
    expect(guard.info()).toMatchObject({ status: 'checking', probeStage: 'rulesPending' })

    // 3. 再下一轮轮询：自动重推 setRules 并读到 live 快照（同完整 liveIdentity）-> 自动进入 ready
    await vi.advanceTimersByTimeAsync(1000)
    expect(setRulesAttempts).toBe(afterReadyRules + 2)
    expect(snapAttempts).toBe(2)
    expect(statuses.at(-1)).toBe('ready')
    expect(guard.allowed()).toBe(true)
    expect(guard.info().probeStage).toBe('ok')

    // 4. 离开 checking 后轮询定时器已清除，不再发送任何新请求
    const sentBefore = copy.send.mock.calls.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(copy.send.mock.calls.length).toBe(sentBefore)

    guard.dispose()
  })

  it('home 正在加载时 probeStage 为 homeLoading，home 触发 did-stop-loading 后立即完成核验', async () => {
    const home = makeFakeWebContents()
    const copy = makeFakeWebContents(BASE_SNAP.url, home.session)
    const statuses: string[] = []
    home.on('wzk-browse-status', (_wc, s) => statuses.push(s))

    const workSnap: PageSnapshotEx = {
      ...BASE_SNAP,
      liveIdentity: { account: '1001', shop: '2002', room: '3003' }
    }
    const copySnap: PageSnapshotEx = { ...workSnap, cart: [], browsing: true, missing: [] }

    const engine = createEngine({ logStore: createMemoryLogStore() })
    const guard = browseGuard(home as never, RULES, engine, () => {}, () => {})
    guard.observe(workSnap)
    home.setLoading(true)
    home.emit('wzk-browse-page', copy)
    copy.ipc.emit('page:snapshotChanged', {}, copySnap)

    expect(statuses.at(-1)).toBe('checking')
    expect(guard.info()).toMatchObject({ status: 'checking', loading: true, probeStage: 'homeLoading' })

    home.setLoading(false)
    home.emit('did-stop-loading')
    expect(statuses.at(-1)).toBe('ready')
    expect(guard.info()).toMatchObject({ status: 'ready', loading: false, probeStage: 'ok' })

    guard.dispose()
  })

  it('副本 did-navigate-in-page：忽略子框架、同 URL 合法直播中控台不误暂停，不同 URL 或 #/screen 立即暂停', async () => {
    const home = makeFakeWebContents(BASE_SNAP.url)
    const copy = makeFakeWebContents(BASE_SNAP.url, home.session)
    const pauses: string[] = []
    const workSnap: PageSnapshotEx = {
      ...BASE_SNAP,
      liveIdentity: { account: '1001', shop: '2002', room: '3003' }
    }
    const copySnap: PageSnapshotEx = { ...workSnap, cart: [], browsing: true, missing: [] }
    copy.send.mockImplementation((channel: string, msg: { id: number }) => {
      if (channel === 'page:snapshot') {
        queueMicrotask(() => copy.ipc.emit('page:reply', {}, { id: msg.id, ok: true, result: copySnap }))
      }
    })

    const engine = createEngine({ logStore: createMemoryLogStore() })
    const guard = browseGuard(home as never, RULES, engine, () => {}, (why) => pauses.push(why))
    guard.observe(workSnap)
    home.emit('wzk-browse-page', copy)
    copy.ipc.emit('page:snapshotChanged', {}, copySnap)
    expect(guard.allowed()).toBe(true)

    // 1. 子框架 in-page 导航：忽略
    copy.emit('did-navigate-in-page', {}, 'https://buyin.jinritemai.com/iframe#/sub', false)
    expect(guard.allowed()).toBe(true)
    expect(pauses).toEqual([])

    // 2. 主框架同 URL 合法直播中控台 in-page 导航：复核不误暂停
    copy.emit('did-navigate-in-page', {}, BASE_SNAP.url, true)
    await vi.advanceTimersByTimeAsync(10)
    expect(guard.allowed()).toBe(true)
    expect(pauses).toEqual([])

    // 3. 主框架切到 #/screen 子路由：立即暂停
    copy.emit('did-navigate-in-page', {}, `${BASE_SNAP.url}#/screen`, true)
    expect(guard.allowed()).toBe(false)
    expect(pauses.at(-1)).toContain('浏览页已重新加载')

    guard.dispose()
  })

  it('默认 30s 超时前不误停，超时后保留前缀并附脱敏中文阶段提示，覆盖各 probeStage 枚举且绝不泄漏 URL/ID', async () => {
    const secretUrl = 'https://buyin.jinritemai.com/dashboard/live/control?room_id=SECRET_ROOM_777&shop=SECRET_SHOP_888'
    const home = makeFakeWebContents(secretUrl)
    const workSnap: PageSnapshotEx = {
      ...BASE_SNAP,
      url: secretUrl,
      observedIdentity: { account: 'SECRET_ACC_111', shop: 'SECRET_SHOP_888' }
    }
    const pauses: string[] = []
    const engine = createEngine({ logStore: createMemoryLogStore() })
    const guard = browseGuard(home as never, RULES, engine, () => {}, (why) => pauses.push(why))
    guard.observe(workSnap)

    // 1. waitingReady 默认 30s 超时（12s 时不暂停）
    const copy1 = makeFakeWebContents(secretUrl, home.session)
    home.emit('wzk-browse-page', copy1)
    expect(guard.info().probeStage).toBe('waitingReady')
    await vi.advanceTimersByTimeAsync(12_000)
    expect(pauses).toEqual([])
    expect(guard.info().status).toBe('checking')
    await vi.advanceTimersByTimeAsync(18_000)
    expect(pauses).toHaveLength(1)
    expect(pauses[0]).toMatch(/^无法确认浏览页直播状态/)
    expect(pauses[0]).toContain('浏览页尚未就绪')
    expect(pauses[0]).not.toContain('SECRET_')
    expect(pauses[0]).not.toContain('http')

    // 2. pageOther / notLiveYet 阶段诊断
    const copy2 = makeFakeWebContents(secretUrl, home.session)
    home.emit('wzk-browse-page', copy2)
    copy2.ipc.emit('page:snapshotChanged', {}, { ...workSnap, cart: [], browsing: true, page: 'other', live: false, missing: [] })
    expect(guard.info().probeStage).toBe('pageOther')
    copy2.ipc.emit('page:snapshotChanged', {}, { ...workSnap, cart: [], browsing: true, page: 'liveConsole', live: false, missing: [] })
    expect(guard.info().probeStage).toBe('notLiveYet')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(pauses.at(-1)).toMatch(/^无法确认浏览页直播状态/)
    expect(pauses.at(-1)).toContain('直播中')
    expect(pauses.at(-1)).not.toContain('SECRET_')

    // 3. loginPage 立即暂停
    const copy3 = makeFakeWebContents(secretUrl, home.session)
    home.emit('wzk-browse-page', copy3)
    copy3.ipc.emit('page:snapshotChanged', {}, { ...workSnap, cart: [], browsing: true, page: 'login', loggedIn: false, live: false, missing: [] })
    expect(guard.info()).toMatchObject({ status: 'paused', probeStage: 'loginPage' })

    // 4. browsingFlagMissing 立即暂停
    const copy4 = makeFakeWebContents(secretUrl, home.session)
    home.emit('wzk-browse-page', copy4)
    copy4.ipc.emit('page:snapshotChanged', {}, { ...workSnap, cart: [], browsing: false, missing: [] })
    expect(guard.info()).toMatchObject({ status: 'paused', probeStage: 'browsingFlagMissing' })

    // 5. urlMismatch 立即暂停
    const copy5 = makeFakeWebContents('https://buyin.jinritemai.com/dashboard/live/control?room_id=OTHER_999', home.session)
    home.emit('wzk-browse-page', copy5)
    copy5.ipc.emit('page:snapshotChanged', {}, { ...workSnap, url: copy5.getURL(), cart: [], browsing: true, missing: [] })
    expect(guard.info()).toMatchObject({ status: 'paused', probeStage: 'urlMismatch' })

    // 6. syncMismatch 诊断（仅在关闭覆盖模式 overrideManualWhileRunning=false 时生效）
    const legacyGuard = browseGuard(home as never, RULES, engine, () => {}, (why) => pauses.push(why), undefined, {
      overrideManualWhileRunning: () => false
    })
    const workWithProd: PageSnapshotEx = {
      ...workSnap,
      cart: [{ cartIndex: 5, title: '5号短靴', productId: 'prod-A', explaining: true }]
    }
    legacyGuard.observe(workWithProd)
    const copy6 = makeFakeWebContents(secretUrl, home.session)
    home.emit('wzk-browse-page', copy6)
    copy6.ipc.emit('page:snapshotChanged', {}, { ...workWithProd, cart: [], browsing: true, currentProduct: 'prod-B', missing: [] })
    expect(legacyGuard.info()).toMatchObject({ status: 'checking', probeStage: 'syncMismatch' })

    // 整体信息脱敏断言
    const serialized = JSON.stringify({ info: legacyGuard.info(), pauses })
    expect(serialized).not.toContain('SECRET_ROOM_777')
    expect(serialized).not.toContain('SECRET_SHOP_888')
    expect(serialized).not.toContain('SECRET_ACC_111')
    expect(serialized).not.toContain('OTHER_999')
    expect(serialized).not.toContain('prod-A')
    expect(serialized).not.toContain('prod-B')

    legacyGuard.dispose()
    guard.dispose()
  })

  it('RD-0081 browseGuard：默认 overrideManual=true 时人工操作与两页讲解商品暂不同步不退出接管；关闭时保留旧版停机，真实冲突始终立刻停止', async () => {
    const home = makeFakeWebContents(BASE_SNAP.url)
    const copy = makeFakeWebContents(BASE_SNAP.url, home.session)
    const pauses: string[] = []
    const workSnap: PageSnapshotEx = {
      ...BASE_SNAP,
      liveIdentity: { account: '1001', shop: '2002', room: '3003' },
      cart: [{ cartIndex: 5, title: '5号短靴', productId: 'prod-A', explaining: true }]
    }
    const copySnap: PageSnapshotEx = { ...workSnap, cart: [], browsing: true, currentProduct: 'prod-A', missing: [] }
    const engine = createEngine({ logStore: createMemoryLogStore() })
    const noteSpy = vi.spyOn(engine, 'noteManualAction')

    const guard = browseGuard(home as never, RULES, engine, () => {}, (why) => pauses.push(why))
    guard.observe(workSnap)
    home.emit('wzk-browse-page', copy)
    copy.ipc.emit('page:snapshotChanged', {}, copySnap)
    expect(guard.allowed()).toBe(true)
    expect(guard.info().status).toBe('ready')

    // 1. 运营在浏览页点讲解/续弹/发评论与 explainIntent：仍记 noteManualAction，但不暂停、保持 ready
    copy.ipc.emit('page:manualAction', {}, { kind: 'explain', text: '讲解', at: 2000 })
    copy.ipc.emit(PAGE_EVENTS_EX.explainIntent, {})
    expect(noteSpy).toHaveBeenCalledWith('explain')
    expect(pauses).toEqual([])
    expect(guard.allowed()).toBe(true)
    expect(guard.info().status).toBe('ready')

    // 2. 两页讲解商品短暂不一致超过 2.5 秒：仍保持 ready、不暂停
    copy.ipc.emit('page:snapshotChanged', {}, { ...copySnap, currentProduct: 'prod-B' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(pauses).toEqual([])
    expect(guard.allowed()).toBe(true)
    expect(guard.info().status).toBe('ready')

    // 3. 真实账号/店铺/场次冲突仍必须立刻停止并标 conflict=true
    const conflictCopy = makeFakeWebContents(BASE_SNAP.url, home.session)
    home.emit('wzk-browse-page', conflictCopy)
    conflictCopy.ipc.emit('page:snapshotChanged', {}, {
      ...copySnap,
      liveIdentity: { account: '1001', shop: '9999', room: '3003' }
    })
    expect(guard.allowed()).toBe(false)
    expect(guard.info()).toMatchObject({ status: 'paused', conflict: true })
    expect(pauses.at(-1)).toContain('账号、店铺或直播场次不同')
    guard.dispose()

    // 4. 显式传入 overrideManualWhileRunning: () => false 保留旧版人工停机与 2.5s syncMismatch 停机
    const legacyPauses: string[] = []
    const legacyGuard = browseGuard(home as never, RULES, engine, () => {}, (why) => legacyPauses.push(why), undefined, {
      overrideManualWhileRunning: () => false
    })
    legacyGuard.observe(workSnap)
    const legacyCopy = makeFakeWebContents(BASE_SNAP.url, home.session)
    home.emit('wzk-browse-page', legacyCopy)
    legacyCopy.ipc.emit('page:snapshotChanged', {}, { ...copySnap, currentProduct: 'prod-B' })
    expect(legacyGuard.info()).toMatchObject({ status: 'checking', probeStage: 'syncMismatch' })
    await vi.advanceTimersByTimeAsync(4600)
    expect(legacyPauses.at(-1)).toContain('两页讲解状态没有同步')
    legacyGuard.dispose()
  })
})

describe('RD-0083：读不到账号、店铺、场次时自动放行，读到不同的值仍然停', () => {
  type Id = { account?: string; shop?: string; room?: string }
  const FULL = { account: '1001', shop: '2002', room: '3003' }
  const withId = (id?: Id): Partial<PageSnapshotEx> => ({
    observedIdentity: id,
    liveIdentity: id?.account && id.shop && id.room ? { account: id.account, shop: id.shop, room: id.room } : undefined
  })

  function openPair(homeId?: Id, copyId?: Id, copyPatch: Partial<PageSnapshotEx> = {}, session?: { id: string }) {
    const home = makeFakeWebContents()
    const copy = makeFakeWebContents(BASE_SNAP.url, session ?? home.session)
    const statuses: string[] = []
    const pauses: string[] = []
    home.on('wzk-browse-status', (_wc, s) => statuses.push(s))
    const workSnap = (id?: Id): PageSnapshotEx => ({ ...BASE_SNAP, ...withId(id) })
    const copySnap = (id?: Id): PageSnapshotEx => ({ ...BASE_SNAP, cart: [], browsing: true, ...withId(id), ...copyPatch })
    const guard = browseGuard(
      home as never,
      RULES,
      createEngine({ logStore: createMemoryLogStore() }),
      () => {},
      (why) => pauses.push(why)
    )
    guard.observe(workSnap(homeId))
    home.emit('wzk-browse-page', copy)
    const readCopy = (id?: Id) => copy.ipc.emit('page:snapshotChanged', {}, copySnap(id))
    expect(guard.allowed()).toBe(false)
    readCopy(copyId)
    return { guard, statuses, pauses, readCopy, readHome: (id?: Id) => guard.observe(workSnap(id)) }
  }

  it('故障复现：两页都读不到账号、店铺、场次，不用人工确认，直接就绪并允许操作', () => {
    const { guard, statuses, pauses } = openPair()
    expect(statuses).toEqual(['checking', 'ready'])
    expect(guard.allowed()).toBe(true)
    expect(guard.info()).toMatchObject({ status: 'ready', conflict: false, missingFields: ['account', 'shop', 'room'] })
    expect(pauses).toEqual([])
    guard.dispose()
  })

  it.each<[string, Id | undefined, Id | undefined]>([
    ['只有原页读到', FULL, undefined],
    ['只有浏览页读到', undefined, FULL],
    ['两页各读到一部分，读到的都相同', { account: '1001', shop: '2002' }, { account: '1001' }]
  ])('%s：就绪', (_name, homeId, copyId) => {
    const { guard, pauses } = openPair(homeId, copyId)
    expect(guard.info().status).toBe('ready')
    expect(guard.allowed()).toBe(true)
    expect(pauses).toEqual([])
    guard.dispose()
  })

  it.each(['account', 'shop', 'room'] as const)('两页的 %s 都读到但不同（别的字段缺失）：立即停', (field) => {
    const { guard, pauses } = openPair({ [field]: '1' }, { [field]: '2' })
    expect(guard.allowed()).toBe(false)
    expect(guard.info()).toMatchObject({ status: 'paused', conflict: true })
    expect(pauses).toEqual(['浏览页与原页的账号、店铺或直播场次不同'])
    guard.dispose()
  })

  it('先读不到、后来两页陆续补上且一致：不停', () => {
    const { guard, statuses, pauses, readCopy, readHome } = openPair()
    readHome({ account: '1001' })
    readCopy({ account: '1001', shop: '2002' })
    readHome(FULL)
    readCopy(FULL)
    expect(pauses).toEqual([])
    expect(statuses).toEqual(['checking', 'ready'])
    expect(guard.allowed()).toBe(true)
    guard.dispose()
  })

  it.each(['原页', '浏览页'] as const)('%s后来补上的值和对方不同：立即停', (late) => {
    const { guard, pauses, readCopy, readHome } = late === '原页' ? openPair(undefined, FULL) : openPair(FULL, undefined)
    expect(guard.allowed()).toBe(true)
    ;(late === '原页' ? readHome : readCopy)({ room: '9999' })
    expect(guard.allowed()).toBe(false)
    expect(guard.info()).toMatchObject({ status: 'paused', conflict: true })
    expect(pauses).toEqual(['浏览页与原页的账号、店铺或直播场次不同'])
    guard.dispose()
  })

  it.each<[string, Id | undefined]>([
    ['变成另一个值', { ...FULL, room: '9999' }],
    ['又读不到了', { account: '1001', shop: '2002' }]
  ])('已经读到的场次%s：不管对方有没有读到都停', (_name, next) => {
    const home = openPair(FULL, undefined)
    home.readHome(next)
    expect(home.guard.allowed()).toBe(false)
    expect(home.pauses).toEqual(['原直播工作页已变化'])
    home.guard.dispose()

    const copy = openPair(undefined, FULL)
    copy.readCopy(next)
    expect(copy.guard.allowed()).toBe(false)
    expect(copy.pauses).toEqual(['浏览页账号或场次变化'])
    copy.guard.dispose()
  })

  it.each<[string, Partial<PageSnapshotEx>]>([
    ['没登录', { page: 'login', loggedIn: false, live: false }],
    ['断网', { offline: true }],
    ['没有只读标记', { browsing: false }],
    ['网址不同', { url: BASE_SNAP.url + '?room=other' }]
  ])('读不到身份时，浏览页%s仍然停', (_name, patch) => {
    const { guard, pauses } = openPair(undefined, undefined, patch)
    expect(guard.allowed()).toBe(false)
    expect(guard.info().status).toBe('paused')
    expect(pauses).toHaveLength(1)
    guard.dispose()
  })

  it('读不到身份时，浏览页还没读到“直播中”继续等；登录会话不同直接停', () => {
    const waiting = openPair(undefined, undefined, { live: false })
    expect(waiting.guard.allowed()).toBe(false)
    expect(waiting.guard.info()).toMatchObject({ status: 'checking', probeStage: 'notLiveYet' })
    waiting.guard.dispose()

    const other = openPair(undefined, undefined, {}, { id: 'sess-other' })
    expect(other.guard.allowed()).toBe(false)
    expect(other.pauses).toEqual(['无法核实浏览页来源'])
    other.guard.dispose()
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
    const engine = createEngine({ logStore, allowAuto: true, backgroundReady: () => !guardBlock })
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
      detail: hiddenHint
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

    // 状态变化：用户点了“后台运行”，拦截原因从“原页在前台”变为“正在核对浏览页” -> 必须清晰可见 1 条新记录
    s.setGuardBlock({ key: 'browse:checking', detail: '正在核对浏览页与原页是否为同一场直播，请稍候' })
    await vi.advanceTimersByTimeAsync(50_000)
    const afterChange = s.logs().filter(l => l.kind === 'explainPop' && l.status === 'blocked')
    expect(afterChange).toHaveLength(2)
    expect(afterChange[1]!.detail).toContain('正在核对浏览页')

    // 核对通过后解除拦截 -> 下一轮立即恢复成功续弹
    s.setGuardBlock(undefined)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(s.engine.getState().keepExplain).toMatchObject({ cartIndex: 5, count: 1 })
    expect(s.inputSentCount()).toBe(1)
  })

  it('5 → 6 → 1 分支 A（首次被拦，页面未变）：只保留 1 号卡，续弹仍锁定 5 号，后台就绪后不误拦新口令', async () => {
    const s = createScenario()
    await vi.advanceTimersByTimeAsync(25_000)
    const r6 = s.say(6)
    await vi.advanceTimersByTimeAsync(0)
    expect(s.engine.getState().pending).toMatchObject([{ id: r6.id, status: 'pendingConfirm' }])
    expect(s.engine.getState().keepExplain?.cartIndex).toBe(5)

    // 间隔超过 minClickIntervalMs（1 秒），再触发 1 号口令
    await vi.advanceTimersByTimeAsync(1500)
    const r1 = s.say(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(s.engine.getState().recent.find(r => r.id === r6.id)?.status).toBe('cancelled')
    expect(s.engine.getState().pending).toMatchObject([{ id: r1.id, status: 'pendingConfirm' }])
    expect(s.engine.getState().currentExplain?.cartIndex).toBe(5)
    expect(s.engine.getState().keepExplain?.cartIndex).toBe(5)
    expect(s.inputSentCount()).toBe(0)

    // 页面未变，后台解除拦截后再次说 1 号：不会被误判“1 号正在讲解中”，可正常执行成功
    s.setGuardBlock(undefined)
    await vi.advanceTimersByTimeAsync(1500)
    expect(s.inputSentCount()).toBe(0)
    const r1Again = s.say(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(s.engine.getState().recent.find(r => r.id === r1.id)?.status).toBe('cancelled')
    expect(s.engine.getState().recent.find(r => r.id === r1Again.id)?.status).toBe('succeeded')
    expect(s.inputSentCount()).toBe(1)
  })

  it('5 → 6 → 1 分支 B/C（人工另处改为 1 或平台迟到回读到 1）：页面核实 1 号后撤卡、切换续弹目标，且新 1 号口令不重复点', async () => {
    const s = createScenario()
    const r1 = s.say(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(s.engine.getState().pending).toMatchObject([{ id: r1.id, status: 'pendingConfirm' }])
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
    s.engine.confirm(r1.id)
    expect(s.engine.getState().recent.find(r => r.id === r1.id)?.status).toBe('cancelled')
    expect(s.inputSentCount()).toBe(0)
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

    // 1 号在等确认，5 号仍保持 unverifiedSince，1 号绝不被标成正在讲解
    const r1 = s.say(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(s.engine.getState().pending).toMatchObject([{ id: r1.id, status: 'pendingConfirm' }])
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

  it('RD-0066：isModalBlockedReason 精确识别四类弹窗遮挡暂停原因，不误触发普通失败原因', () => {
    expect(isModalBlockedReason('百应弹出“检测到您长时间未操作”保护弹窗，挡住了讲解按钮，未点击')).toBe(true)
    expect(isModalBlockedReason('2 号商品的“讲解”按钮被页面上的弹窗或浮层挡住了，等了 5 秒还在')).toBe(true)
    expect(isModalBlockedReason('讲解按钮被页面弹窗挡住，未点击')).toBe(true)
    expect(isModalBlockedReason('没找到 2 号商品：商品列表被遮住了，没法滚动')).toBe(true)
    // RD-0085：没有东西挡着、只是不在屏幕内，不算弹窗遮挡
    expect(isModalBlockedReason('没找到 2 号商品：商品列表不在屏幕内，没法滚动')).toBe(false)
    expect(isModalBlockedReason('讲解按钮或状态已变化，未点击')).toBe(false)
    expect(isModalBlockedReason('直播工作页登录、网络或场次已变化')).toBe(false)
  })
})
