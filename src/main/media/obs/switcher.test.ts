/**
 * OBS 切场景，和调度接在一起测（假 OBS + 假时钟）：切过去、播完切回、到时长切回、循环、一键接管切回、
 * 运营手动切走后不切回、场景不存在、没连上、断线、停止口令。
 */
import { describe, expect, it, vi } from 'vitest'
import { createMediaController, type MediaLogEntry } from '../controller'
import { cue, fakePlayer, fakeTimers, settingsWith } from '../testkit'
import type { MediaCue, MediaCueSettings } from '../types'
import { mockPageSocketFactory } from './connection'
import { FakeObs, flush } from './fakeObs'
import { createObsSecretStore } from './secret'
import { createObsService, sceneNames } from './service'
import type { ObsSwitchLog } from './switcher'

const memSecret = (password?: string) => {
  let pw = password
  return { canStore: () => true, has: () => !!pw, get: () => pw, set: (p: string) => void (pw = p || undefined) } as ReturnType<typeof createObsSecretStore>
}

const away = (patch: Partial<MediaCue> = {}): MediaCue =>
  cue({ id: 'away', name: '离开视频', triggers: ['去趟洗手间'], playMode: 'obs', obs: { scene: '离开画面', mediaInput: '离开视频', durationSec: 30 }, source: { type: 'video', file: '', originalName: '' }, ...patch })

async function setup(opts: { cues?: MediaCue[]; obs?: FakeObs; settings?: Partial<MediaCueSettings>; paused?: boolean; password?: string | null } = {}) {
  const timers = fakeTimers()
  const obs = opts.obs ?? new FakeObs()
  const window = fakePlayer()
  const logs: MediaLogEntry[] = []
  const switchLogs: ObsSwitchLog[] = []
  const alerts: string[] = []
  const settings: MediaCueSettings = { ...settingsWith(opts.cues ?? [away()]), obs: { enabled: true, url: 'ws://127.0.0.1:4455' }, ...opts.settings }
  let paused = opts.paused ?? false
  // eslint-disable-next-line prefer-const
  let controller: ReturnType<typeof createMediaController>
  const service = createObsService({
    getSettings: () => settings.obs,
    secret: memSecret(opts.password === null ? undefined : (opts.password ?? obs.password)),
    socketFactory: obs.factory,
    timers,
    onReport: (r) => controller.onPlayerReport(r),
    onSwitchLog: (e) => switchLogs.push(e),
    onAlert: (m) => alerts.push(m)
  })
  controller = createMediaController({
    getSettings: () => settings,
    isPaused: () => paused,
    player: {
      play: (c) => (c.obs ? service.play(c) : window.play(c)),
      stop: (id) => {
        service.stopPlay(id)
        window.stop(id)
      },
      isOpen: () => true
    },
    resolveFile: () => '/x',
    urlFor: (n) => n,
    log: (e) => logs.push(e),
    alert: (m) => alerts.push(m),
    tts: () => ({ available: true }),
    obsStatus: () => service.view(),
    timers
  })
  controller.onEngineMode(paused ? 'paused' : 'running')
  service.start()
  await flush()
  let n = 0
  const say = async (text: string) => {
    controller.pushAsr({ sentenceId: `s${++n}`, text, isFinal: true, at: timers.now() })
    await flush()
  }
  return { controller, service, obs, timers, window, logs, switchLogs, alerts, settings, say, setPaused: (p: boolean) => (paused = p) }
}

describe('OBS 切场景', () => {
  it('语音触发：记下“直播”→ 切到“离开画面”→ 让媒体来源从头播；不走播放窗口', async () => {
    const t = await setup()
    await t.say('宝宝们我去趟洗手间')
    expect(t.obs.program).toBe('离开画面')
    expect(t.obs.requests.map((r) => r.type)).toEqual(expect.arrayContaining(['GetCurrentProgramScene', 'SetCurrentProgramScene', 'TriggerMediaInputAction']))
    expect(t.obs.requests.find((r) => r.type === 'TriggerMediaInputAction')?.data).toEqual({ inputName: '离开视频', mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART' })
    expect(t.window.plays).toHaveLength(0)
    expect(t.controller.getStatus().playing).toMatchObject({ cueId: 'away', started: true })
    expect(t.switchLogs.map((l) => l.summary)).toEqual(['OBS 切场景“直播” → “离开画面”（播放素材“离开视频”）'])
    expect(t.controller.isEchoWindow()).toBe(true)
  })
  it('不循环、填了媒体来源：OBS 报它播完就切回“直播”，记成播完', async () => {
    const t = await setup()
    await t.say('去趟洗手间')
    t.timers.advance(2000)
    t.obs.event('MediaInputPlaybackEnded', { inputName: '离开视频' })
    await flush()
    expect(t.obs.program).toBe('直播')
    expect(t.logs[0]).toMatchObject({ status: 'succeeded', detail: '媒体来源“离开视频”播完，切回“直播”' })
    expect(t.switchLogs.at(-1)).toMatchObject({ summary: 'OBS 切回场景“直播”（播完）', ok: true })
  })
  it('别的媒体来源播完不算', async () => {
    const t = await setup()
    await t.say('去趟洗手间')
    t.timers.advance(2000)
    t.obs.event('MediaInputPlaybackEnded', { inputName: '别的视频' })
    await flush()
    expect(t.obs.program).toBe('离开画面')
  })
  it('不循环、没填媒体来源：按设定秒数（默认 30）切回', async () => {
    const t = await setup({ cues: [away({ obs: { scene: '离开画面', durationSec: 30 } })] })
    await t.say('去趟洗手间')
    t.timers.advance(29_999)
    await flush()
    expect(t.obs.program).toBe('离开画面')
    t.timers.advance(1)
    await flush()
    expect(t.obs.program).toBe('直播')
    expect(t.logs[0]).toMatchObject({ status: 'succeeded', detail: expect.stringMatching(/30 秒/) })
  })
  it('循环：媒体来源播完（OBS 里没勾循环）就再让它从头播，不切回；到最长时长切回并告警', async () => {
    const t = await setup({ cues: [away({ loop: true })] })
    await t.say('去趟洗手间')
    t.timers.advance(5000)
    t.obs.event('MediaInputPlaybackEnded', { inputName: '离开视频' })
    await flush()
    expect(t.obs.program).toBe('离开画面')
    expect(t.obs.requests.filter((r) => r.type === 'TriggerMediaInputAction')).toHaveLength(2)
    // 最长时长从开始播放算（前面已经过了 5 秒）
    t.timers.advance(15 * 60_000 - 5000)
    await flush()
    expect(t.obs.program).toBe('直播')
    expect(t.alerts).toEqual(['素材“离开视频”循环播放到了最长时长（15 分钟），已停'])
  })
  it('自己刚发了“从头播”，紧跟着的“播完”不算', async () => {
    const t = await setup()
    await t.say('去趟洗手间')
    t.obs.event('MediaInputPlaybackEnded', { inputName: '离开视频' })
    await flush()
    expect(t.obs.program).toBe('离开画面')
  })
  it('一键接管：马上切回“直播”', async () => {
    const t = await setup({ cues: [away({ loop: true })] })
    await t.say('去趟洗手间')
    t.setPaused(true)
    t.controller.onEngineMode('paused')
    await flush()
    expect(t.obs.program).toBe('直播')
    expect(t.logs[0]).toMatchObject({ status: 'cancelled', detail: '一键接管，停止播放' })
  })
  it('停止口令、点停止：切回', async () => {
    const t = await setup({ cues: [away({ loop: true })] })
    await t.say('去趟洗手间')
    t.timers.advance(60_000)
    await t.say('好了我回来了')
    expect(t.obs.program).toBe('直播')
    expect(t.logs[0]?.detail).toMatch(/停止口令“我回来了”/)
    t.timers.advance(25_000)
    await t.say('去趟洗手间')
    expect(t.obs.program).toBe('离开画面')
    t.controller.stop()
    await flush()
    expect(t.obs.program).toBe('直播')
  })
  it('播放中运营自己在 OBS 里切到别的场景：当作已停止，不切回去抢', async () => {
    const t = await setup({ cues: [away({ loop: true })] })
    await t.say('去趟洗手间')
    t.obs.operatorSwitch('直播')
    await flush()
    expect(t.controller.getStatus().playing).toBeUndefined()
    expect(t.logs[0]).toMatchObject({ status: 'cancelled', detail: expect.stringMatching(/运营在 OBS 里切到了“直播”/) })
    // 之后一键接管也不会再切
    const before = t.obs.requests.length
    t.controller.onEngineMode('paused')
    await flush()
    expect(t.obs.requests.slice(before).filter((r) => r.type === 'SetCurrentProgramScene')).toHaveLength(0)
  })
  it('运营切到第三个场景后也不切回', async () => {
    const t = await setup({ cues: [away({ loop: true })] })
    t.obs.scenes.push('商品特写')
    await t.say('去趟洗手间')
    t.obs.operatorSwitch('商品特写')
    await flush()
    t.controller.stop()
    await flush()
    expect(t.obs.program).toBe('商品特写')
  })
  it('场景不存在：不切，告警一句人话，不退回播放窗口', async () => {
    const t = await setup({ cues: [away({ obs: { scene: '没有这个场景', durationSec: 30 } })] })
    await t.say('去趟洗手间')
    expect(t.obs.program).toBe('直播')
    expect(t.window.plays).toHaveLength(0)
    expect(t.alerts).toEqual(['素材“离开视频”播放失败：OBS 里没有场景“没有这个场景”，画面没切'])
    expect(t.logs[0]).toMatchObject({ status: 'failed' })
    expect(t.controller.getStatus().playing).toBeUndefined()
  })
  it('OBS 没连上：不切，告警“OBS 没连上，画面没切”，不退回播放窗口', async () => {
    const obs = new FakeObs()
    obs.down = true
    const t = await setup({ obs })
    await t.say('去趟洗手间')
    expect(t.window.plays).toHaveLength(0)
    expect(t.alerts[0]).toMatch(/OBS 没连上，画面没切/)
    expect(t.controller.getStatus().playing).toBeUndefined()
  })
  it('OBS 现在就在素材场景：不知道切回哪，不切，说清楚', async () => {
    const obs = new FakeObs()
    obs.program = '离开画面'
    const t = await setup({ obs })
    await t.say('去趟洗手间')
    expect(t.alerts[0]).toMatch(/现在就在“离开画面”/)
  })
  it('媒体来源名填错：画面照样切过去，只告警', async () => {
    const t = await setup({ cues: [away({ obs: { scene: '离开画面', mediaInput: '填错了', durationSec: 30 } })] })
    await t.say('去趟洗手间')
    expect(t.obs.program).toBe('离开画面')
    expect(t.alerts[0]).toMatch(/媒体来源没能从头播.*没有叫“填错了”的来源/)
    expect(t.controller.getStatus().playing).toBeDefined()
  })
  it('切的过程中被停止（OBS 还没回）：不切过去', async () => {
    const t = await setup({ cues: [away({ loop: true })] })
    t.obs.hold = true
    t.controller.play('away')
    await flush()
    t.controller.stop()
    t.obs.release()
    await flush()
    expect(t.obs.program).toBe('直播')
  })
  it('播放中和 OBS 断开：记中途停止，告警请运营手动切回', async () => {
    const t = await setup({ cues: [away({ loop: true })] })
    await t.say('去趟洗手间')
    t.obs.sockets.find((s) => s.identified && !s.closed)!.drop(1006)
    await flush()
    expect(t.controller.getStatus().playing).toBeUndefined()
    expect(t.logs[0]).toMatchObject({ status: 'cancelled', detail: '和 OBS 的连接断了' })
    expect(t.alerts.join()).toMatch(/请在 OBS 里手动切回“直播”/)
  })
  it('切回时“直播”场景被删了：告警请手动切回', async () => {
    const t = await setup({ cues: [away({ loop: true })] })
    await t.say('去趟洗手间')
    t.obs.scenes = t.obs.scenes.filter((s) => s !== '直播')
    t.controller.stop()
    await flush()
    expect(t.alerts.join()).toMatch(/OBS 没切回“直播”.*已经没有场景“直播”/)
    expect(t.switchLogs.at(-1)).toMatchObject({ ok: false })
  })
  it('暂停期间语音不触发（OBS 也不切）；手动播放照常切', async () => {
    const t = await setup({ paused: true })
    await t.say('去趟洗手间')
    expect(t.obs.program).toBe('直播')
    t.controller.play('away')
    await flush()
    expect(t.obs.program).toBe('离开画面')
  })
  it('冷却、回声保护照旧：播放中再说触发词不重复切', async () => {
    const t = await setup({ cues: [away({ loop: true })] })
    await t.say('去趟洗手间')
    const sets = () => t.obs.requests.filter((r) => r.type === 'SetCurrentProgramScene').length
    const before = sets()
    await t.say('去趟洗手间')
    expect(sets()).toBe(before)
  })
})

describe('OBS 状态和场景列表', () => {
  it('模拟页不会自动或手动连接本机默认 OBS，其他端口仍能连接假 OBS', async ({ onTestFinished }) => {
    const obs = new FakeObs()
    const ws = vi.fn(function (url: string, protocols: string[]) {
      return obs.factory(url, protocols)
    })
    vi.doMock('ws', () => ({ default: ws }))
    onTestFinished(() => vi.doUnmock('ws'))
    const service = createObsService({
      getSettings: () => ({ enabled: true, url: 'ws://127.0.0.1:4455' }),
      secret: memSecret(),
      socketFactory: mockPageSocketFactory,
      timers: fakeTimers(),
      onReport: vi.fn()
    })
    service.start()
    const result = await service.test('ws://127.0.0.1:4455/')
    await flush()
    expect(ws).not.toHaveBeenCalled()
    expect(service.view()).toMatchObject({ state: 'authFailed', message: expect.stringContaining('模拟') })
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('模拟') })
    expect(await service.test('ws://127.0.0.1:54321')).toMatchObject({ ok: true, currentScene: '直播' })
    expect(ws.mock.calls[0]?.[0]).toBe('ws://127.0.0.1:54321')
    service.stop()
  })
  it('连上后读到场景列表（按 OBS 界面里的顺序）和当前场景；界面看得到连接状态和密码填没填', async () => {
    const t = await setup()
    expect(t.controller.getStatus().obs).toMatchObject({ enabled: true, state: 'connected', scenes: ['直播', '离开画面'], currentScene: '直播', hasPassword: false, obsVersion: '31.0.0' })
    t.obs.scenes.push('新场景')
    t.obs.event('SceneListChanged', { scenes: [] })
    await flush()
    expect(t.controller.getStatus().obs?.scenes).toContain('新场景')
  })
  it('sceneNames 按 sceneIndex 从大到小（OBS 界面从上到下）', () => {
    expect(sceneNames({ scenes: [{ sceneName: 'a', sceneIndex: 0 }, { sceneName: 'b', sceneIndex: 2 }, { sceneName: 'c', sceneIndex: 1 }] })).toEqual(['b', 'c', 'a'])
  })
  it('测试连接：用填的地址另开一个连接，读到版本和场景后断开；密码不对说清楚', async () => {
    const t = await setup()
    const r = await t.service.test('ws://127.0.0.1:4455')
    expect(r).toMatchObject({ ok: true, obsVersion: '31.0.0', scenes: ['直播', '离开画面'], currentScene: '直播' })
    await flush()
    expect(t.obs.sockets.filter((s) => !s.closed)).toHaveLength(1)
    const locked = new FakeObs('pw')
    const t2 = await setup({ obs: locked, password: null, settings: { obs: { enabled: false, url: 'ws://127.0.0.1:4455' } } })
    const r2 = await t2.service.test()
    expect(r2).toMatchObject({ ok: false, message: 'OBS 设了 WebSocket 密码，软件里还没填' })
  })
  it('测试连接：OBS 没开', async () => {
    const obs = new FakeObs()
    obs.down = true
    const t = await setup({ obs, settings: { obs: { enabled: false, url: 'ws://127.0.0.1:4455' } } })
    const r = await t.service.test()
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/连不上 OBS/)
    expect(r.message).not.toMatch(/秒后重连/)
  })
  it('没打开 OBS：状态是 off，不连', async () => {
    const obs = new FakeObs()
    const t = await setup({ obs, settings: { obs: { enabled: false, url: 'ws://127.0.0.1:4455' } } })
    expect(t.controller.getStatus().obs).toMatchObject({ enabled: false, state: 'off' })
    expect(obs.sockets).toHaveLength(0)
  })
})

describe('OBS 方式的倒计时（RD-0037）', () => {
  const endsAt = (t: Awaited<ReturnType<typeof setup>>) => t.controller.getStatus().playing?.endsAt
  const statusReads = (t: Awaited<ReturnType<typeof setup>>) => t.obs.requests.filter((r) => r.type === 'GetMediaInputStatus').length
  it('切过去后马上读还是“播完了”、没有时长（真 OBS 的从头播要到下一帧才生效）：1 秒后再读到，倒计时就有了', async () => {
    const obs = new FakeObs()
    obs.mediaState = 'OBS_MEDIA_STATE_ENDED'
    obs.mediaDuration = null
    const t = await setup({ obs })
    await t.say('去趟洗手间')
    expect(endsAt(t)).toBeUndefined()
    obs.mediaState = 'OBS_MEDIA_STATE_PLAYING'
    obs.mediaDuration = 20_000
    obs.mediaCursor = 1_000
    t.timers.advance(1_000)
    await flush()
    expect(endsAt(t)).toBe(t.timers.now() + 19_000)
    // 读到以后不再每秒读：每 5 秒一次，快结束时再读两次
    const n = statusReads(t)
    t.timers.advance(4_000)
    await flush()
    expect(statusReads(t) - n).toBeLessThanOrEqual(2)
  })
  it('播到一半在 OBS 里暂停：5 秒内收掉“还剩多久”，接着播又回来', async () => {
    const t = await setup()
    t.obs.mediaDuration = 60_000
    await t.say('去趟洗手间')
    t.obs.mediaState = 'OBS_MEDIA_STATE_PAUSED'
    t.timers.advance(20_000)
    await flush()
    expect(endsAt(t)).toBeUndefined()
    t.obs.mediaState = 'OBS_MEDIA_STATE_PLAYING'
    t.obs.mediaCursor = 18_000
    t.timers.advance(5_000)
    await flush()
    expect(endsAt(t)).toBe(t.timers.now() + 42_000)
  })
  it('OBS 里这个媒体源自己勾了循环、素材没勾：从头又播一遍不算没播完，到时长照样切回', async () => {
    const t = await setup()
    t.obs.mediaDuration = 20_000
    await t.say('去趟洗手间')
    let sec = 0
    while (t.controller.getStatus().playing && sec < 120) {
      sec++
      t.obs.mediaCursor = (sec * 1000) % 20_000
      t.timers.advance(1_000)
      await flush()
    }
    expect(sec).toBeLessThanOrEqual(24)
    expect(t.obs.program).toBe('直播')
  })
  it('多久切回设 15 分钟：到 15 分钟才切回，不在 10 分钟被停掉', async () => {
    const t = await setup({ cues: [away({ obs: { scene: '离开画面', durationSec: 900 } })] })
    await t.say('去趟洗手间')
    t.timers.advance(899_000)
    await flush()
    expect(t.obs.program).toBe('离开画面')
    t.timers.advance(1_000)
    await flush()
    expect(t.obs.program).toBe('直播')
    expect(t.logs.at(-1)!.detail).toMatch(/到了设定的 900 秒/)
  })
  it('读到媒体时长：开始时给出结束时间；结束前 5 秒、2.5 秒按 OBS 真实播放位置重算', async () => {
    const t = await setup()
    t.obs.mediaDuration = 20_000
    await t.say('去趟洗手间')
    const start = t.timers.now()
    expect(endsAt(t)).toBe(start + 20_000)
    // OBS 实际晚了 600 毫秒才开始播：15 秒时它只播到 14.4 秒
    t.obs.mediaCursor = 14_400
    t.timers.advance(15_000)
    await flush()
    expect(endsAt(t)).toBe(t.timers.now() + 5_600)
    const polls = t.obs.requests.filter((r) => r.type === 'GetMediaInputStatus').length
    expect(polls).toBeGreaterThanOrEqual(3)
  })
  it('OBS 里媒体没在播（暂停了、卡住）：拿不准，不显示倒计时', async () => {
    const t = await setup()
    t.obs.mediaDuration = 20_000
    await t.say('去趟洗手间')
    t.obs.mediaState = 'OBS_MEDIA_STATE_PAUSED'
    t.timers.advance(15_000)
    await flush()
    expect(endsAt(t)).toBeUndefined()
    expect(t.controller.getStatus().playing).toBeDefined()
  })
  it('读不到媒体时长（不循环）：不显示倒计时', async () => {
    const obs = new FakeObs()
    obs.mediaDuration = null
    const t = await setup({ obs })
    await t.say('去趟洗手间')
    expect(t.controller.getStatus().playing?.started).toBe(true)
    expect(endsAt(t)).toBeUndefined()
  })
  it('没填媒体来源、按设定秒数切回：结束时间就是切回的时间，不用读 OBS', async () => {
    const t = await setup({ cues: [away({ obs: { scene: '离开画面', durationSec: 30 } })] })
    await t.say('去趟洗手间')
    expect(endsAt(t)).toBe(t.timers.now() + 30_000)
    t.timers.advance(26_000)
    await flush()
    expect(t.obs.requests.filter((r) => r.type === 'GetMediaInputStatus')).toHaveLength(0)
  })
  it('循环：结束时间是循环最长时长', async () => {
    const t = await setup({ cues: [away({ loop: true })] })
    await t.say('去趟洗手间')
    expect(endsAt(t)).toBe(t.timers.now() + 15 * 60_000)
  })
  it('一键接管、停止口令打断：马上没有了，之后也不再读 OBS 的播放位置', async () => {
    const t = await setup()
    t.obs.mediaDuration = 20_000
    await t.say('去趟洗手间')
    await t.say('好我回来了')
    expect(t.controller.getStatus().playing).toBeUndefined()
    const before = t.obs.requests.filter((r) => r.type === 'GetMediaInputStatus').length
    t.timers.advance(20_000)
    await flush()
    expect(t.obs.requests.filter((r) => r.type === 'GetMediaInputStatus')).toHaveLength(before)
  })
})

describe('去掉 10 分钟上限以后，什么情况都切得回来（RD-0094）', () => {
  const MIN = 60_000
  type T = Awaited<ReturnType<typeof setup>>
  /** 一秒一秒往前走，media 给出 OBS 那边现在的样子；返回第几秒切回“直播”，到头还没切回是 undefined */
  const run = async (t: T, sec: number, media?: (s: number) => void): Promise<number | undefined> => {
    for (let s = 1; s <= sec; s++) {
      media?.(s)
      t.timers.advance(1000)
      await flush(6)
      if (t.obs.program === '直播') return s
    }
    return undefined
  }
  const start = async (durationMs: number | null, patch: Partial<MediaCue> = {}): Promise<T> => {
    const obs = new FakeObs()
    obs.mediaDuration = durationMs
    const t = await setup({ obs, cues: [away(patch)] })
    await t.say('去趟洗手间')
    expect(obs.program).toBe('离开画面')
    return t
  }

  it('15 分钟的媒体一直在播、OBS 没报“播完”：播完才切回，不在 10 分钟切', async () => {
    const t = await start(15 * MIN)
    const at = await run(t, 1000, (s) => (t.obs.mediaCursor = Math.min(s * 1000, 15 * MIN)))
    expect(at).toBeGreaterThanOrEqual(900)
    expect(at).toBeLessThanOrEqual(905)
  })
  it('说自己在播、位置却不动：不会一直往后拖', async () => {
    const t = await start(MIN)
    expect(await run(t, 200, () => (t.obs.mediaCursor = 20_000))).toBeLessThanOrEqual(63)
  })
  it('播放位置再也读不到了（来源被删、OBS 报错）：10 分钟内切回', async () => {
    const t = await start(50 * MIN)
    expect(await run(t, 700, () => t.obs.inputs.clear())).toBeLessThanOrEqual(603)
  })
  it('时长读成很大的数：不显示还剩多久，10 分钟内切回', async () => {
    const t = await start(9e15)
    expect(t.controller.getStatus().playing?.endsAt).toBeUndefined()
    const at = await run(t, 700)
    expect(at).toBeGreaterThan(500)
    expect(at).toBeLessThanOrEqual(600)
  })
  it('在 OBS 里暂停一会儿再接着播：暂停的时间不算，播完才切回；一开始没读到时长的也一样', async () => {
    for (const first of [MIN, null]) {
      const t = await start(first)
      t.obs.mediaDuration = MIN
      // 播到 50 秒暂停一分钟，再接着播最后 10 秒
      const at = await run(t, 200, (s) => {
        t.obs.mediaState = s > 50 && s <= 110 ? 'OBS_MEDIA_STATE_PAUSED' : 'OBS_MEDIA_STATE_PLAYING'
        t.obs.mediaCursor = s <= 50 ? s * 1000 : s <= 110 ? 50_000 : Math.min((s - 60) * 1000, MIN)
        if (s === 100) expect(t.controller.getStatus().playing?.endsAt).toBeUndefined()
      })
      expect(at).toBeGreaterThanOrEqual(120)
      expect(at).toBeLessThanOrEqual(125)
    }
  })
  it('暂停在 OBS 里一直不动：从暂停起 10 分钟切回，日志写明是暂停', async () => {
    const t = await start(MIN)
    const at = await run(t, 1000, (s) => {
      if (s <= 20) t.obs.mediaCursor = s * 1000
      else t.obs.mediaState = 'OBS_MEDIA_STATE_PAUSED'
    })
    expect(at).toBeGreaterThanOrEqual(620)
    expect(at).toBeLessThanOrEqual(630)
    expect(t.logs.at(-1)).toMatchObject({ status: 'cancelled', detail: expect.stringMatching(/暂停/) })
  })
  it('播到一半在 OBS 里点重新播放：从头播完才切回，还剩多久跟着改', async () => {
    const t = await start(MIN)
    const at = await run(t, 200, (s) => {
      t.obs.mediaCursor = s < 50 ? s * 1000 : Math.min((s - 50) * 1000, MIN)
      if (s === 57) expect(t.controller.getStatus().playing?.endsAt).toBeGreaterThan(t.timers.now() + 45_000)
    })
    expect(at).toBeGreaterThanOrEqual(110)
    expect(at).toBeLessThanOrEqual(115)
  })
  it('断线再连上：不再管原来那条，也不会过一会儿突然去切运营的场景；新的一条照常切过去、切回来', async () => {
    const t = await start(null, { obs: { scene: '离开画面', durationSec: 900 } })
    t.obs.sockets.find((s) => s.identified && !s.closed)!.drop(1006)
    await flush()
    expect(t.controller.getStatus().playing).toBeUndefined()
    expect(t.alerts.join()).toMatch(/请在 OBS 里手动切回“直播”/)
    t.timers.advance(2000)
    await flush()
    expect(t.controller.getStatus().obs).toMatchObject({ state: 'connected' })
    t.obs.operatorSwitch('直播')
    const sets = () => t.obs.requests.filter((r) => r.type === 'SetCurrentProgramScene').length
    const before = sets()
    t.timers.advance(20 * MIN)
    await flush()
    expect(sets()).toBe(before)
    await t.say('去趟洗手间')
    expect(t.obs.program).toBe('离开画面')
    expect(await run(t, 901)).toBe(900)
  })
  it('切场景时 OBS 卡住没回应，缓过来以后才真的切过去：马上又切回来', async () => {
    for (const how of ['wait', 'takeover'] as const) {
      const t = await setup()
      t.obs.hold = true
      t.controller.play('away')
      await flush()
      t.obs.held.shift()!() // 只回“现在是哪个场景”，切场景的请求挂着
      await flush()
      if (how === 'takeover') t.controller.onEngineMode('paused')
      t.timers.advance(5000)
      await flush()
      expect(t.controller.getStatus().playing).toBeUndefined()
      const seen: string[] = []
      const off = t.service.connection.onEvent((type, d) => void (type === 'CurrentProgramSceneChanged' && seen.push(String(d['sceneName']))))
      t.obs.release()
      await flush()
      off()
      expect(seen).toEqual(['离开画面', '直播'])
      expect(t.obs.program).toBe('直播')
    }
  })
  it('播放窗口被关掉、崩了：OBS 照放，一键接管照样切回', async () => {
    const t = await start(8000, { loop: true })
    t.controller.onPlayerClosed()
    await flush()
    expect(t.controller.getStatus().playing).toMatchObject({ cueId: 'away' })
    t.controller.onEngineMode('paused')
    await flush()
    expect(t.obs.program).toBe('直播')
  })
  it('播过 10 分钟以后：一键接管、停止口令、点停止不用等，马上切回；下播 10 秒后切回', async () => {
    for (const how of ['takeover', 'word', 'stop', 'offline'] as const) {
      const t = await start(null, { obs: { scene: '离开画面', durationSec: 3600 } })
      t.controller.onLive(true)
      t.timers.advance(30 * MIN)
      await flush()
      expect(t.obs.program).toBe('离开画面')
      if (how === 'takeover') t.controller.onEngineMode('paused')
      else if (how === 'word') await t.say('好了我回来了')
      else if (how === 'stop') t.controller.stop()
      else {
        t.controller.onLive(false)
        t.timers.advance(10_000)
      }
      await flush()
      expect(t.obs.program).toBe('直播')
    }
  })
  it('系统时间往回调以后：OBS 报播完照样算数，循环的照样重播', async () => {
    const t = await start(null)
    t.timers.advance(5000)
    t.timers.jump(-60 * MIN)
    t.timers.advance(55_000)
    t.obs.event('MediaInputPlaybackEnded', { inputName: '离开视频' })
    await flush()
    expect(t.obs.program).toBe('直播')
    const l = await start(null, { loop: true })
    const restarts = () => l.obs.requests.filter((r) => r.type === 'TriggerMediaInputAction').length
    l.timers.advance(5000)
    l.timers.jump(-60 * MIN)
    for (const n of [2, 3]) {
      l.timers.advance(5000)
      l.obs.event('MediaInputPlaybackEnded', { inputName: '离开视频' })
      await flush()
      expect(restarts()).toBe(n)
    }
  })
})

describe('上一条还没切回就播下一条：切回的是原来直播的场景，不是上一条的素材场景（RD-0094）', () => {
  const rest = cue({ id: 'rest', name: '休息视频', playMode: 'obs', obs: { scene: '休息画面', durationSec: 20 }, source: { type: 'video', file: '', originalName: '' } })
  /** 播“离开视频”，切场景的请求发出去以后 OBS 卡住不回话 */
  const stuck = async () => {
    const obs = new FakeObs()
    obs.scenes.push('休息画面')
    const t = await setup({ obs, cues: [away(), rest] })
    obs.hold = true
    t.controller.play('away')
    await flush()
    obs.held.shift()!()
    await flush()
    return t
  }
  const wait = async (t: Awaited<ReturnType<typeof stuck>>, ms: number) => {
    t.timers.advance(ms)
    await flush()
  }

  // 第二种：第一条卡满 5 秒，已经按没回应处理过了
  it.each([[800, 1000], [3000, 3000]])('OBS 卡住 %i 毫秒时点了另一条，再过 %i 毫秒缓过来', async (gap, then) => {
    for (const how of ['end', 'takeover'] as const) {
      const t = await stuck()
      await wait(t, gap)
      t.controller.play('rest')
      await wait(t, then)
      t.obs.release()
      await flush()
      expect(t.obs.program).toBe('休息画面')
      if (how === 'takeover') t.controller.onEngineMode('paused')
      else await wait(t, 20_000)
      await flush()
      expect(t.obs.program).toBe('直播')
      await wait(t, 20 * 60_000)
      expect(t.obs.program).toBe('直播')
    }
  })
  it.each<[string, (t: Awaited<ReturnType<typeof stuck>>) => Promise<void>]>([
    ['播放中断线，重连后运营切回直播', async (t) => {
      t.obs.live()[0]!.drop(1006)
      await wait(t, 2000)
      t.obs.operatorSwitch('直播')
    }],
    ['播放中断线，没重连运营就切回直播', async (t) => {
      t.obs.live()[0]!.drop(1006)
      await flush()
      t.obs.operatorSwitch('直播')
      await wait(t, 2000)
    }],
    ['播完切回时 OBS 5 秒没回应，后来自己切回了', async (t) => {
      t.timers.advance(2000)
      t.obs.hold = true
      t.obs.event('MediaInputPlaybackEnded', { inputName: '离开视频' })
      await wait(t, 5000)
      t.obs.release()
    }]
  ])('%s：很久以后运营自己停在素材场景上再播，播完停在运营选的那个', async (_name, go) => {
    const obs = new FakeObs()
    obs.scenes.push('休息画面')
    const t = await setup({ obs, cues: [away(), rest] })
    t.controller.play('away')
    await flush()
    await go(t)
    await wait(t, 600_000)
    expect(t.obs.program).toBe('直播')
    t.obs.operatorSwitch('离开画面')
    await wait(t, 60_000)
    t.controller.play('rest')
    await flush()
    expect(t.obs.program).toBe('休息画面')
    await wait(t, 20_000)
    expect(t.obs.program).toBe('离开画面')
  })
  it('又点了一次同一条：照样播，播完切回', async () => {
    const t = await stuck()
    await wait(t, 800)
    t.controller.play('away')
    t.obs.release()
    await flush()
    expect(t.obs.program).toBe('离开画面')
    expect(t.controller.getStatus().playing).toMatchObject({ cueId: 'away', started: true })
    t.controller.stop()
    await flush()
    expect(t.obs.program).toBe('直播')
  })
  it('连着点了三条、中间那条的场景不存在，也一样', async () => {
    const t = await stuck()
    t.settings.cues.push(cue({ ...rest, id: 'gone', obs: { scene: '没有这个场景', durationSec: 20 } }))
    await wait(t, 800)
    t.controller.play('gone')
    await wait(t, 200)
    t.controller.play('rest')
    t.obs.release()
    await flush()
    expect(t.obs.program).toBe('休息画面')
    await wait(t, 20_000)
    expect(t.obs.program).toBe('直播')
  })
  it('播放中断线、画面还停在素材场景，连上后接着播：播完切回原来直播的场景', async () => {
    const obs = new FakeObs()
    obs.scenes.push('休息画面')
    const t = await setup({ obs, cues: [away({ loop: true }), rest] })
    await t.say('去趟洗手间')
    obs.live()[0]!.drop(1006)
    await flush()
    await wait(t, 2000)
    expect(obs.program).toBe('离开画面')
    t.controller.play('rest')
    await flush()
    expect(obs.program).toBe('休息画面')
    await wait(t, 20_000)
    expect(obs.program).toBe('直播')
  })
  it('运营后来自己切到别的场景再播：切回运营那个场景', async () => {
    const t = await setup({ cues: [away({ loop: true })] })
    t.obs.scenes.push('商品特写')
    await t.say('去趟洗手间')
    t.obs.operatorSwitch('商品特写')
    await flush()
    t.controller.play('away')
    await flush()
    expect(t.obs.program).toBe('离开画面')
    t.controller.stop()
    await flush()
    expect(t.obs.program).toBe('商品特写')
    // 自己切到素材场景停着的，再播别的也切回这里
    t.obs.scenes.push('休息画面')
    t.settings.cues.push(rest)
    t.obs.operatorSwitch('离开画面')
    t.controller.play('rest')
    await flush()
    await wait(t, 20_000)
    expect(t.obs.program).toBe('离开画面')
  })
})
