/**
 * 告警：不是一回事的，不互相顶掉、不互相清掉（RD-0100）。都用真引擎，看控制台上最后剩下哪几条。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import * as fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecResult } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type Alert, type SessionConfig } from '@shared/types'
import { createLimitedModel } from './comments/model'
import { createCommentRecorder } from './comments/recorder'
import { createEngine } from './engine'
import { connectPageToEngine } from './executor/wire'
import { createMediaController } from './media/controller'
import { FakeObs, flush } from './media/obs/fakeObs'
import { createObsService } from './media/obs/service'
import { cue, fakePlayer, fakeTimers, settingsWith } from './media/testkit'
import { createSelfCheck } from './selfcheck'
import { checkAlerts } from './selfcheck/checks'
import { fakeConfig, fakeSnapshot } from './selfcheck/testkit'
import { installStabilityCore } from './stability/install'
import { createFakePlatform, fakeMainWindow, fakePage } from './stability/testkit'
import { createMemoryLogStore } from './store'
import { createTimeline } from './timeline'
import { createVoice } from './voice'
import type { MicSource } from './voice/channels'
import { micErrorMessage } from './voice/devices'
import { createTranscriptRecorder } from './voice/transcript'

vi.mock('electron', () => ({ app: { isPackaged: true, on: () => undefined, getPath: () => '/tmp' }, WebContentsView: class {} }))

type TestEngine = ReturnType<typeof createEngine>
const messages = (engine: TestEngine, code?: Alert['code']): string[] =>
  engine
    .getState()
    .alerts.filter((a) => !code || a.code === code)
    .map((a) => a.message)
const adv = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-29T20:00:00+08:00'))
})
afterEach(() => vi.useRealTimers())

describe('引擎：同一种告警里的几件事', () => {
  const engine = (): TestEngine => createEngine({ logStore: createMemoryLogStore() })

  it('key 不同的各挂各的；同一个 key 的新文字换掉旧的', () => {
    const e = engine()
    e.raiseAlert({ code: 'other', feature: 'F4', key: 'a', message: '甲' })
    e.raiseAlert({ code: 'other', feature: 'F4', message: '乙' })
    e.raiseAlert({ code: 'other', feature: 'F4', key: 'a', message: '甲又变了' })
    expect(messages(e)).toEqual(['甲又变了', '乙'])
  })

  it('清告警不带 key 只清没有 key 的；带 key 只清那一条', () => {
    const e = engine()
    e.raiseAlert({ code: 'other', key: 'a', message: '甲' })
    e.raiseAlert({ code: 'other', key: 'b', message: '乙' })
    e.raiseAlert({ code: 'other', message: '丙' })
    e.clearAlert('other')
    expect(messages(e)).toEqual(['乙', '甲'])
    e.clearAlert('other', 'a')
    expect(messages(e)).toEqual(['乙'])
  })
})

describe('麦克风', () => {
  const NO_PERMISSION = micErrorMessage('NotAllowedError', '', 'win32')
  const FELL_BACK = '找不到选中的麦克风“主播麦”，已改用系统默认麦克风，请确认是不是主播用的那个'
  const timers = { now: () => Date.now(), setTimeout: (f: () => void, ms: number) => setTimeout(f, ms), clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) }
  const pcm = (amp: number): Int16Array => Int16Array.from({ length: 1600 }, (_, i) => Math.round(amp * Math.sin(i / 3)))

  async function setup(live: boolean, onStart: () => { message: string; kind?: 'fallback' } | undefined) {
    const engine = createEngine({})
    if (live) {
      engine.reportPage({ liveStartedAt: Date.now(), liveStartSource: 'seen' })
      engine.resume()
    }
    const frames = new Set<(p: Int16Array) => void>()
    const errors = new Set<(message: string, kind?: 'fallback') => void>()
    const mic: MicSource = {
      listDevices: async () => [],
      start: async () => {
        const e = onStart()
        if (e) errors.forEach((f) => f(e.message, e.kind))
      },
      stop: async () => undefined,
      onFrame: (f) => {
        frames.add(f)
        return () => frames.delete(f)
      },
      onError: (f) => {
        errors.add(f)
        return () => errors.delete(f)
      }
    }
    const provider = { name: '假的', needsAudio: true, start: async (l: { onState(s: 'open'): void }) => l.onState('open'), sendAudio: () => undefined, stop: async () => undefined }
    const voice = createVoice({ engine, getConfig: () => fakeConfig(), provider, mic, timers, isLive: () => live })
    await voice.start()
    /** 一秒 10 帧：有声或者全零 */
    const hear = async (seconds: number, amp: number): Promise<void> => {
      for (let i = 0; i < seconds * 10; i++) {
        frames.forEach((f) => f(pcm(amp)))
        await adv(100)
      }
    }
    return { engine, voice, hear, shown: () => messages(engine, 'micSilent') }
  }

  it('没开播、没有麦克风权限：过多久都写没有权限，不换成“没有声音信号”', async () => {
    const t = await setup(false, () => ({ message: NO_PERMISSION }))
    await adv(60_000)
    expect(t.shown()).toEqual([NO_PERMISSION])
  })

  it('直播中没有权限：重试时一直写没有权限；试到不再试了，补上怎么让软件再试，不说成没插好', async () => {
    const t = await setup(true, () => ({ message: NO_PERMISSION }))
    for (let i = 0; i < 60; i++) {
      await adv(1000)
      expect(t.shown()).toEqual([NO_PERMISSION])
    }
    await adv(20 * 60_000)
    expect(t.shown()).toHaveLength(1)
    expect(t.shown()[0]).toContain(NO_PERMISSION)
    expect(t.shown()[0]).toContain('不再自己试')
    expect(t.shown()[0]).not.toContain('有没有插好')
  })

  it('运营关掉了“没有权限”：重试还是没有权限时不再弹；重新选了麦克风还是没有，照常告警', async () => {
    const t = await setup(true, () => ({ message: NO_PERMISSION }))
    t.engine.dismissAlert(t.engine.getState().alerts[0]!.id)
    await adv(60_000)
    expect(t.shown()).toEqual([])
    await t.voice.setDevice({ deviceId: 'b' })
    expect(t.shown()).toEqual([NO_PERMISSION])
  })

  it('打开了权限、重试接上了：不再说没有权限；还是没声音才说没声音', async () => {
    let denied = true
    const t = await setup(true, () => (denied ? { message: NO_PERMISSION } : undefined))
    denied = false
    await adv(10_000)
    await t.hear(1, 0)
    expect(t.shown()).toEqual([])
    await t.hear(11, 0)
    expect(t.shown()).toHaveLength(1)
    expect(t.shown()[0]).toContain('没有声音信号')
  })

  it('重试到不再试了，弄好权限后点一键接管、半秒就点恢复：软件也会再试，接上后收掉', async () => {
    let denied = true
    let starts = 0
    const t = await setup(true, () => {
      starts++
      return denied ? { message: NO_PERMISSION } : undefined
    })
    await adv(21 * 60_000)
    expect(t.shown()[0]).toContain('不再自己试')
    const before = starts
    denied = false
    t.engine.takeover('button')
    await adv(500)
    t.engine.resume()
    await adv(60_000)
    expect(starts).toBeGreaterThan(before)
    await t.hear(3, 8000)
    expect(t.shown()).toEqual([])
  })

  it('打不开，10 秒内换了能用的麦克风：旧告警收掉', async () => {
    let bad = true
    const t = await setup(false, () => (bad ? { message: micErrorMessage('NotReadableError', '', 'win32') } : undefined))
    await adv(3000)
    expect(t.shown()[0]).toContain('独占')
    bad = false
    await t.voice.setDevice({ deviceId: 'b' })
    await t.hear(5, 8000)
    expect(t.engine.getState().mic.ok).toBe(true)
    expect(t.shown()).toEqual([])
  })

  it('已改用系统默认麦克风：安静一阵、又有声，这条都还在；重新选到能用的才收掉；开播自检也提它', async () => {
    let found = false
    const t = await setup(false, () => (found ? undefined : { message: FELL_BACK, kind: 'fallback' }))
    await t.hear(5, 8000)
    expect(t.shown()).toEqual([FELL_BACK])
    await t.hear(11, 0)
    expect(t.shown()).toHaveLength(2)
    await t.hear(5, 8000)
    expect(t.shown()).toEqual([FELL_BACK])
    expect(t.engine.getState().mic.ok).toBe(true)
    expect(checkAlerts(t.engine.getState().alerts)).toMatchObject({ status: 'warn', details: [FELL_BACK] })
    found = true
    await t.voice.setDevice({ deviceId: 'b' })
    expect(t.shown()).toEqual([])
  })
})

describe('页面元素找不到：开播自检和页面读取各提各的', () => {
  function setup() {
    const engine = createEngine({})
    engine.setConfig(fakeConfig())
    const listeners = new Set<(s: ReturnType<typeof fakeSnapshot>) => void>()
    let snap = fakeSnapshot()
    const connection = connectPageToEngine(
      {
        onSnapshot: (f: (s: never) => void) => {
          listeners.add(f as never)
          return () => listeners.delete(f as never)
        },
        onManualAction: () => () => undefined
      } as never,
      engine
    )
    const selfCheck = createSelfCheck({ engine, getConfig: () => fakeConfig(), getSnapshot: async () => snap, getAsrStatus: () => ({ configured: true }), getHotkeyStatus: () => ({ key: 'F12', registered: true }) })
    const show = (patch: Parameters<typeof fakeSnapshot>[0]): void => {
      snap = fakeSnapshot({ ...patch, at: Date.now() })
      listeners.forEach((f) => f(snap))
    }
    return { engine, connection, selfCheck, show, shown: () => messages(engine, 'elementMissing') }
  }

  it('自检关掉了讲解，页面又读到列表：讲解还关着，这条告警就还在；再自检通过才收掉', async () => {
    const t = setup()
    t.show({ missing: ['cart'], cart: [] })
    await adv(16_000)
    await t.selfCheck.run()
    expect(t.shown()).toHaveLength(2)
    t.show({ missing: [] })
    expect(t.engine.getState().levels.F2).toBe('off')
    expect(t.shown()).toHaveLength(1)
    expect(t.shown()[0]).toMatch(/已关闭.*讲解/)
    expect(t.shown()[0]).toContain('再点一次“开播自检”')
    await t.selfCheck.run()
    expect(t.engine.getState().levels.F2).toBe('confirm')
    expect(t.shown()).toEqual([])
    t.connection.dispose()
  })

  it('自检又通过时，页面上还找不到评论列表：这条告警还在', async () => {
    const t = setup()
    t.show({ missing: ['cart', 'comments'], cart: [] })
    await adv(16_000)
    await t.selfCheck.run()
    t.show({ missing: ['comments'] })
    await adv(16_000)
    await t.selfCheck.run()
    expect(t.engine.getState().levels.F2).toBe('confirm')
    expect(t.shown()).toHaveLength(1)
    expect(t.shown()[0]).toContain('找不到：评论')
    t.connection.dispose()
  })
})

describe('播素材', () => {
  // 假 OBS 用 setImmediate 回话，时间用自己的假时钟
  beforeEach(() => void vi.useRealTimers())

  const obsCue = (id: string, name: string, trigger: string, scene: string) =>
    cue({ id, name, triggers: [trigger], playMode: 'obs', obs: { scene, mediaInput: name, durationSec: 30 }, source: { type: 'video', file: '', originalName: '' } })

  async function setup() {
    const engine = createEngine({})
    const obs = new FakeObs()
    const timers = fakeTimers()
    const settings = { ...settingsWith([obsCue('a', '离开视频', '去趟洗手间', '离开画面'), obsCue('b', '尺码视频', '看下尺码', '尺码画面')]), obs: { enabled: true, url: 'ws://127.0.0.1:4455' } }
    // eslint-disable-next-line prefer-const
    let controller: ReturnType<typeof createMediaController>
    // 和 app.ts 里接的一样：画面还停在素材场景的单独一条，播放失败的另一条
    const service = createObsService({
      getSettings: () => settings.obs,
      secret: { canStore: () => true, has: () => true, get: () => obs.password, set: () => undefined } as never,
      socketFactory: obs.factory,
      timers,
      onReport: (r) => controller.onPlayerReport(r),
      onAlert: (message) => engine.raiseAlert({ code: 'mediaPlayFailed', feature: 'F5', key: 'obsScene', message }),
      onAlertSettled: () => engine.clearAlert('mediaPlayFailed', 'obsScene')
    })
    controller = createMediaController({
      getSettings: () => settings,
      isPaused: () => false,
      player: { play: (c) => service.play(c), stop: (id) => service.stopPlay(id), isOpen: () => true },
      resolveFile: () => '/x',
      urlFor: (n) => n,
      log: () => undefined,
      alert: (message) => engine.raiseAlert({ code: 'mediaPlayFailed', feature: 'F5', message }),
      tts: () => ({ available: true }),
      obsStatus: () => service.view(),
      timers
    })
    controller.onEngineMode('running')
    service.start()
    await flush()
    let n = 0
    const say = async (text: string): Promise<void> => {
      controller.pushAsr({ sentenceId: `s${++n}`, text, isFinal: true, at: timers.now() })
      await flush()
    }
    return { engine, obs, timers, say, shown: () => messages(engine, 'mediaPlayFailed') }
  }

  /** 播着“离开视频”时 OBS 断开，还没连上又触发“尺码视频” */
  async function stuckThenAnother() {
    const t = await setup()
    t.obs.scenes.push('尺码画面')
    t.obs.inputs.add('尺码视频')
    await t.say('去趟洗手间')
    t.timers.advance(3000)
    await flush()
    t.obs.down = true
    t.obs.sockets.at(-1)!.drop(1006)
    await flush()
    t.timers.advance(3000)
    await flush()
    await t.say('大家看下尺码')
    expect(t.obs.program).toBe('离开画面')
    expect(t.shown()).toHaveLength(2)
    expect(t.shown()[0]).toContain('素材“尺码视频”播放失败')
    expect(t.shown()[1]).toContain('画面可能还停在“离开画面”')
    // 连回来了，画面还停在那里：告警还在
    t.obs.down = false
    t.timers.advance(60_000)
    await flush()
    expect(t.obs.live()).toHaveLength(1)
    const stuck = (): boolean => t.shown().some((m) => m.includes('画面可能还停在“离开画面”'))
    expect(stuck()).toBe(true)
    return { ...t, stuck }
  }

  it('播着和 OBS 断开，没连上时又触发另一条：还看得到“画面停在离开画面，请手动切回”；运营切回去了才收掉', async () => {
    const t = await stuckThenAnother()
    t.obs.operatorSwitch('直播')
    await flush()
    expect(t.stuck()).toBe(false)
  })

  it('同上，但软件播下一条后自己切回了直播场景：也收掉', async () => {
    const t = await stuckThenAnother()
    await t.say('大家再看下尺码')
    expect(t.obs.program).toBe('尺码画面')
    expect(t.stuck()).toBe(true)
    t.obs.event('MediaInputPlaybackEnded', { inputName: '尺码视频' })
    t.timers.advance(2000)
    t.obs.event('MediaInputPlaybackEnded', { inputName: '尺码视频' })
    await flush()
    expect(t.obs.program).toBe('直播')
    expect(t.stuck()).toBe(false)
  })

  it('素材播放服务没起来：触发素材时照实说，不说成播放窗口打不开', () => {
    const alerts: string[] = []
    const c = createMediaController({
      getSettings: () => settingsWith([cue({ id: 'a', name: '尺码音频' })]),
      isPaused: () => false,
      player: fakePlayer(),
      resolveFile: () => '/x',
      urlFor: () => {
        throw new Error('素材播放服务没启动起来（端口被占用），重开软件再试')
      },
      log: () => undefined,
      alert: (m) => alerts.push(m),
      tts: () => ({ available: true }),
      timers: fakeTimers()
    })
    c.onEngineMode('running')
    expect(c.play('a').ok).toBe(false)
    expect(alerts).toEqual(['素材“尺码音频”播放失败：素材播放服务没启动起来（端口被占用），重开软件再试'])
  })
})

describe('页面崩溃', () => {
  function setup() {
    const logStore = createMemoryLogStore()
    const engine = createEngine({ logStore })
    const fake = createFakePlatform()
    const handle = installStabilityCore({ engine, logStore, marker: { crashed: false, recordCrash: () => 1, end: () => undefined }, platform: fake.platform, getMainWindow: fakeMainWindow })
    engine.resume()
    return { engine, fake, handle, shown: () => messages(engine, 'renderGone') }
  }

  it('百应页不再重新加载了，别的窗口又崩一次：两条都在；点恢复只收掉已经重新加载的，百应页那条留着', async () => {
    const t = setup()
    const work = { ...fakePage(1), dead: true, isCrashed: () => work.dead }
    for (let i = 0; i < 4; i++) {
      t.fake.emitRenderGone(work, { reason: 'oom' })
      await adv(5000)
    }
    const prompter = fakePage(9)
    t.fake.emitRenderGone(prompter, { reason: 'oom' })
    await adv(5000)
    expect(prompter.reloads).toBe(1)
    expect(t.shown()).toHaveLength(2)

    t.engine.resume()
    expect(t.engine.getState().mode).toBe('running')
    expect(t.shown()).toHaveLength(1)
    expect(t.shown()[0]).toMatch(/中控台页面反复崩溃.*已停止自动重新加载/)
    // 已经点了恢复，不能还写“保持暂停”
    expect(t.shown()[0]).not.toContain('保持暂停')

    // 页面活过来了（比如运营重新打开了它），下次点恢复就收掉
    work.dead = false
    t.engine.takeover('button')
    t.engine.resume()
    expect(t.shown()).toEqual([])
    t.handle.dispose()
  })

  it('提词屏和播放窗口一起崩：两条告警写得出是哪个窗口', () => {
    const t = setup()
    const ui = (id: number, name: string) => ({ ...fakePage(id), getURL: () => `file:///C:/app/out/renderer/${name}/index.html` })
    t.fake.emitRenderGone(ui(8, 'prompter'), { reason: 'oom' })
    t.fake.emitRenderGone(ui(9, 'player'), { reason: 'oom' })
    expect(t.shown().map((m) => m.split('崩溃了')[0])).toEqual(['播放窗口', '提词屏'])
    t.handle.dispose()
  })

  it('崩溃时网址读不出来（窗口已经销毁）：照样暂停、告警', () => {
    const t = setup()
    const page = {
      ...fakePage(9),
      getURL: () => {
        throw new Error('Object has been destroyed')
      }
    }
    t.fake.emitRenderGone(page, { reason: 'oom' })
    expect(t.engine.getState().mode).toBe('paused')
    expect(t.shown()[0]).toContain('界面窗口崩溃了')
    t.handle.dispose()
  })

  it('运营关掉了“反复崩溃”：点恢复不会又弹出来', async () => {
    const t = setup()
    const work = { ...fakePage(1), isCrashed: () => true }
    for (let i = 0; i < 4; i++) {
      t.fake.emitRenderGone(work, { reason: 'oom' })
      await adv(5000)
    }
    t.engine.dismissAlert(t.engine.getState().alerts[0]!.id)
    t.engine.resume()
    await adv(5000)
    expect(t.shown()).toEqual([])
    t.handle.dispose()
  })
})

describe('引擎自己的告警', () => {
  function setup(patch: Partial<SessionConfig> = {}) {
    const results: ExecResult[] = []
    const engine = createEngine({ logStore: createMemoryLogStore(), allowAuto: true })
    engine.setExecutor({ execute: async () => results.shift() ?? { ok: true, verified: true } })
    const config: SessionConfig = {
      products: [2, 3, 5].map((n) => ({ id: `p${n}`, cartIndex: n, title: `${n} 号商品`, aliases: [] })),
      voice: DEFAULT_VOICE,
      timeline: [],
      levels: { F1: 'hint', F2: 'auto', F3: 'hint' },
      limits: { ...DEFAULT_LIMITS, explainDedupeSec: 0 },
      ...patch
    }
    engine.setConfig(config)
    engine.reportPage({ liveStartedAt: Date.now(), liveStartSource: 'seen' })
    engine.resume()
    const explain = async (n: number, result?: ExecResult): Promise<void> => {
      if (result) results.push(result)
      engine.submit({ kind: 'explain', feature: 'F2', level: 'auto', cartIndex: n, summary: `讲解 ${n} 号`, reason: { type: 'voice', text: '', verb: '讲解', cartIndex: n } })
      await adv(5000)
    }
    return { engine, results, config, explain, shown: () => messages(engine) }
  }
  const FAIL: ExecResult = { ok: false, verified: false, detail: '找不到讲解按钮' }
  const BUSY: ExecResult = { ok: false, verified: false, pageBusy: true, detail: '列表这会儿没读全，没有点' }

  it('3 号、5 号停了自动执行，2 号又没点成：三条都看得到；点恢复解除停用，一起收掉', async () => {
    const t = setup()
    await t.explain(3, FAIL)
    await t.explain(5, FAIL)
    await t.explain(2, BUSY)
    expect(t.shown()).toHaveLength(3)
    expect(t.shown().filter((m) => m.includes('已停止这个商品后续的自动执行')).map((m) => m.slice(0, 6))).toEqual(['讲解 5 号', '讲解 3 号'])
    t.engine.takeover('button')
    t.engine.resume()
    expect(t.shown()).toEqual([])
  })

  it('持续讲解停了，2 号又没点成：还看得到持续讲解已停；重新讲解成功接上了才收掉', async () => {
    const t = setup({ keepExplain: { enabled: true, intervalSec: 10 } })
    await t.explain(3)
    expect(t.engine.getState().keepExplain?.cartIndex).toBe(3)
    t.results.push(FAIL, FAIL)
    await adv(25_000)
    expect(t.engine.getState().keepExplain).toBeUndefined()
    await t.explain(2, BUSY)
    expect(t.shown().some((m) => m.startsWith('持续讲解已停'))).toBe(true)
    await t.explain(3)
    expect(t.engine.getState().keepExplain?.cartIndex).toBe(3)
    expect(t.shown().some((m) => m.startsWith('持续讲解已停'))).toBe(false)
  })

  it('直接讲解停掉了，又有一条没点成：还看得到已停掉；重新打开直接讲解就收掉', async () => {
    const t = setup({ levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, voiceDirectExplain: { enabled: true } })
    await t.explain(3, FAIL)
    await t.explain(5, FAIL)
    expect(t.engine.getState().degraded?.directExplain).toBe(true)
    t.results.push(BUSY)
    expect(t.engine.explainByOperator(2).ok).toBe(true)
    await adv(3000)
    expect(t.shown().some((m) => m.includes('本场已停掉“听到口令直接讲解”'))).toBe(true)
    t.engine.setConfig({ ...t.config, voiceDirectExplain: { enabled: false } })
    t.engine.setConfig({ ...t.config, voiceDirectExplain: { enabled: true } })
    expect(t.engine.getState().degraded?.directExplain).toBeUndefined()
    expect(t.shown().some((m) => m.includes('本场已停掉'))).toBe(false)
  })

  it('直接讲解停掉后，接管再恢复：直接讲解还停着，这条告警就还在；换一场才收掉', async () => {
    const t = setup({ levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, voiceDirectExplain: { enabled: true } })
    await t.explain(3, FAIL)
    await t.explain(5, FAIL)
    t.results.push(FAIL)
    expect(t.engine.explainByOperator(2).ok).toBe(true)
    await adv(3000)
    expect(t.shown()).toHaveLength(3)
    t.engine.takeover('button')
    t.engine.resume()
    // 没点成的、按商品停的，恢复时收掉；直接讲解恢复了也还停着
    expect(t.engine.getState().degraded?.directExplain).toBe(true)
    expect(t.shown()).toHaveLength(1)
    expect(t.shown()[0]).toContain('本场已停掉“听到口令直接讲解”')
    t.engine.reportPage({ liveStartedAt: undefined })
    t.engine.reportPage({ liveStartedAt: Date.now(), liveStartSource: 'seen' })
    expect(t.engine.getState().degraded?.directExplain).toBeUndefined()
    expect(t.shown()).toEqual([])
  })

  it('回复被弹窗挡住提过一次、点恢复收掉了：恢复后还被挡住，要再提', async () => {
    const t = setup({ commentReply: { enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 60 } })
    const reply = async (n: number): Promise<void> => {
      t.results.push({ ok: false, verified: false, pageBusy: true, detail: '评论回复框被弹窗挡住了，没有发' })
      t.engine.submit({ kind: 'replyComment', feature: 'F4', level: 'auto', replyText: `回复 ${n}`, summary: `回复评论 ${n}`, reason: { type: 'comment', text: '问' } })
      await adv(20_000)
    }
    await reply(1)
    expect(t.shown()).toHaveLength(1)
    t.engine.takeover('button')
    t.engine.resume()
    expect(t.shown()).toEqual([])
    await reply(2)
    expect(t.shown()).toHaveLength(1)
  })

  it('操作日志写不进去，又有别的提醒：两条都在；日志又写得进去了，只收掉日志那条；再写不进去照常告警', () => {
    let full = true
    const engine = createEngine({
      logStore: {
        append: () => {
          if (full) throw new Error('磁盘满了')
        }
      } as never
    })
    const failing = (): boolean => messages(engine).some((m) => m.startsWith('操作日志写入失败'))
    engine.resume()
    engine.raiseAlert({ code: 'other', feature: 'F5', message: '前端热更新加载异常' })
    expect(failing()).toBe(true)
    full = false
    engine.takeover('button')
    expect(messages(engine)).toEqual(['前端热更新加载异常'])
    full = true
    engine.resume()
    expect(failing()).toBe(true)
  })
})

describe('评论、直播脚本', () => {
  it('评论记录写不进去，回复模型又连续没回应：两条都在；写进去了只收掉写不进去那条', async () => {
    vi.useRealTimers()
    const dir = mkdtempSync(join(tmpdir(), 'wzk-alert-'))
    const engine = createEngine({})
    let full = true
    // 和 index.ts 里接的一样
    const recorder = createCommentRecorder({
      dir,
      flushMs: 5,
      retryMs: 5,
      heartbeatMs: 0,
      fs: {
        ...fsp,
        appendFile: (async (...args: Parameters<typeof fsp.appendFile>) => {
          if (full) throw Object.assign(new Error('满了'), { code: 'ENOSPC' })
          return fsp.appendFile(...args)
        }) as typeof fsp.appendFile
      } as never,
      onAlert: (message, key) => engine.raiseAlert({ code: 'other', feature: 'F4', key, message }),
      onRecovered: () => engine.clearAlert('other', 'commentRecord')
    })
    const model = createLimitedModel(
      { configured: true, draft: async () => { throw new Error('接口报错') } },
      { alertAfterFailures: 1, onAlert: (message) => engine.raiseAlert({ code: 'other', feature: 'F4', key: 'replyModel', message }) }
    )
    try {
      recorder.setLive(Date.now(), 'seen')
      recorder.record({ at: Date.now(), user: '甲', text: '多少钱', category: 'other', reasons: [] })
      await vi.waitFor(() => expect(messages(engine)).toHaveLength(1))
      await model.draft({} as never)
      expect(messages(engine)).toHaveLength(2)
      full = false
      await vi.waitFor(() => expect(messages(engine)).toHaveLength(1))
      expect(messages(engine)[0]).toContain('回复模型连续')
    } finally {
      await recorder.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('话术记录写不进去，中间又换了新文件：还看得到写不进去；写进去了才收掉', async () => {
    vi.useRealTimers()
    const dir = mkdtempSync(join(tmpdir(), 'wzk-alert-'))
    const engine = createEngine({})
    let full = false
    // 和 index.ts 里接的一样
    const recorder = createTranscriptRecorder({
      dir,
      flushMs: 5,
      retryMs: 5,
      heartbeatMs: 0,
      maxFileBytes: 600,
      fs: {
        ...fsp,
        appendFile: (async (...args: Parameters<typeof fsp.appendFile>) => {
          if (full) throw Object.assign(new Error('满了'), { code: 'ENOSPC' })
          return fsp.appendFile(...args)
        }) as typeof fsp.appendFile
      } as never,
      onAlert: (message, key) => engine.raiseAlert({ code: 'other', feature: 'F2', key, message }),
      onRecovered: () => engine.clearAlert('other', 'transcriptRecord')
    })
    const failing = (): boolean => messages(engine).some((m) => m.startsWith('话术记录写不进去'))
    try {
      recorder.setLive(Date.now(), 'seen')
      recorder.push({ at: Date.now(), text: '大家好', sentenceId: 'a' })
      await vi.waitFor(() => expect(recorder.getInfo()?.count).toBe(1))
      full = true
      recorder.push({ at: Date.now(), text: '短的', sentenceId: 'b' })
      await vi.waitFor(() => expect(failing()).toBe(true))
      recorder.push({ at: Date.now(), text: '很长的一句'.repeat(60), sentenceId: 'c' })
      await vi.waitFor(() => expect(messages(engine).some((m) => m.includes('写到新文件'))).toBe(true))
      expect(failing()).toBe(true)
      full = false
      await vi.waitFor(() => expect(failing()).toBe(false))
      expect(messages(engine)).toHaveLength(1)
    } finally {
      await recorder.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('两条直播脚本都没执行：两条都看得到', async () => {
    const engine = createEngine({})
    const rule = (id: string, name: string) => ({ id, name, enabled: true, trigger: { type: 'atMinute' as const, minute: 1 }, action: { kind: 'flashStart' as const, cartIndex: 99, toPrice: 1 } })
    const config: SessionConfig = { ...fakeConfig(), timeline: [rule('a', '第一场秒杀'), rule('b', '第二场秒杀')] as never }
    engine.setConfig(config)
    engine.reportPage({ liveStartedAt: Date.now(), liveStartSource: 'seen' })
    engine.resume()
    const timeline = createTimeline({ engine, getConfig: () => config })
    timeline.start()
    await adv(90_000)
    timeline.stop()
    for (const name of ['第一场秒杀', '第二场秒杀']) expect(messages(engine).filter((m) => m.startsWith(`直播脚本「${name}」没执行`))).toHaveLength(1)
  })
})
