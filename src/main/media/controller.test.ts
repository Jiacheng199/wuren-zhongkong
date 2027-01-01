import { describe, expect, it } from 'vitest'
import { createMediaController, type MediaLogEntry } from './controller'
import { cue, fakePlayer, fakeTimers, settingsWith } from './testkit'
import type { MediaCueSettings } from './types'

function setup(opts: { settings?: MediaCueSettings; paused?: boolean; missing?: string[]; onPlayingFile?: (token: string | undefined) => void } = {}) {
  const timers = fakeTimers()
  const player = fakePlayer()
  const logs: MediaLogEntry[] = []
  const alerts: string[] = []
  let settings =
    opts.settings ??
    settingsWith([
      cue({ id: 'jiaji', name: '已备注加急', triggers: ['备注加急', '加急'], source: { type: 'tts', text: '已备注加急', voice: 'longanwen_v3', file: 'tts-1.mp3' } }),
      cue({ id: 'xiadan', name: '感谢下单', triggers: ['感谢下单'] }),
      cue({ id: 'video', name: '开箱视频', triggers: ['看开箱'], source: { type: 'video', file: 'video-1.mp4', originalName: '开箱.mp4' } })
    ])
  const state = { paused: opts.paused ?? false }
  const missing = new Set(opts.missing ?? [])
  const c = createMediaController({
    getSettings: () => settings,
    isPaused: () => state.paused,
    player,
    onPlayingFile: opts.onPlayingFile,
    resolveFile: (n) => (missing.has(n) ? null : `/media/${n}`),
    urlFor: (n) => `http://127.0.0.1:1/t/${n}`,
    log: (e) => logs.push(e),
    alert: (m) => alerts.push(m),
    tts: () => ({ available: true }),
    timers
  })
  c.onEngineMode(state.paused ? 'paused' : 'running')
  let sid = 0
  const say = (text: string, isFinal = true) => c.pushAsr({ sentenceId: `s${isFinal ? ++sid : sid + 1}`, text, isFinal, at: timers.now() })
  const startLast = (durationMs?: number) => {
    const p = player.plays.at(-1)!
    c.onPlayerReport({ type: 'started', playId: p.playId, ...(durationMs !== undefined ? { durationMs } : {}) })
    return p
  }
  const endLast = () => c.onPlayerReport({ type: 'ended', playId: player.plays.at(-1)!.playId })
  return { c, timers, player, logs, alerts, state, missing, say, startLast, endLast, setSettings: (s: MediaCueSettings) => (settings = s) }
}

describe('播放文件保留', () => {
  it.each(['window', 'obs'])('%s 先保留令牌再交给播放器，结束、抛错和退出都释放', (mode) => {
    const token = 'pm-test.mp4'
    const video = cue({ id: 'product', source: { type: 'video', file: token, originalName: '上脚.mp4' } })
    if (mode === 'obs') {
      video.playMode = 'obs'
      video.obs = { scene: '素材', mediaInput: '视频', durationSec: 30, localFile: `/media/${token}` }
    }
    const held: Array<string | undefined> = []
    const t = setup({ settings: settingsWith([video]), onPlayingFile: (file) => held.push(file) })
    const play = t.player.play
    t.player.play = (cmd) => {
      expect(held.at(-1)).toBe(token)
      play(cmd)
    }
    expect(t.c.play('product').ok).toBe(true)
    t.endLast()
    t.player.failNext = new Error('播放失败')
    expect(t.c.play('product').ok).toBe(false)
    expect(t.c.play('product').ok).toBe(true)
    t.c.dispose()
    expect(held).toEqual([token, undefined, token, undefined, token, undefined])
  })

  it('不保留校验未通过的文件，旧播放器迟到的结束消息不影响下一条', () => {
    const held: Array<string | undefined> = []
    const t = setup({ missing: ['video-1.mp4'], onPlayingFile: (file) => held.push(file) })
    expect(t.c.play('video').ok).toBe(false)
    expect(held).toEqual([])
    t.c.play('jiaji')
    const old = t.startLast()
    t.c.play('xiadan')
    t.c.onPlayerReport({ type: 'ended', playId: old.playId })
    expect(held).toEqual(['tts-1.mp3', undefined, 'audio-xiadan.mp3'])
    t.c.onEngineMode('paused')
    expect(held.at(-1)).toBeUndefined()
  })
})

describe('语音触发播放', () => {
  it('听到触发词直接播，不走确认；指令里带地址、音量、种类', () => {
    const t = setup()
    t.say('帮她备注加急')
    expect(t.player.plays).toHaveLength(1)
    expect(t.player.plays[0]).toMatchObject({ cueId: 'jiaji', kind: 'audio', url: 'http://127.0.0.1:1/t/tts-1.mp3', volume: 1 })
    expect(t.c.getStatus().playing).toMatchObject({ cueId: 'jiaji', origin: { type: 'voice', trigger: '备注加急' } })
  })
  it('视频素材按视频播', () => {
    const t = setup()
    t.say('带大家看开箱')
    expect(t.player.plays[0]).toMatchObject({ kind: 'video', cueId: 'video' })
  })
  it('播完记一条成功的日志，带触发的那句话', () => {
    const t = setup()
    t.say('帮她加急')
    t.startLast(1500)
    t.endLast()
    expect(t.logs).toEqual([expect.objectContaining({ cueId: 'jiaji', status: 'succeeded', origin: { type: 'voice', text: '帮她加急', trigger: '加急' } })])
    expect(t.c.getStatus().playing).toBeUndefined()
  })
  it('中间结果连续两次命中就提前播，最终结果不再播第二次', () => {
    const t = setup()
    t.c.pushAsr({ sentenceId: 'x', text: '帮她加急', isFinal: false, at: 0 })
    expect(t.player.plays).toHaveLength(0)
    t.c.pushAsr({ sentenceId: 'x', text: '帮她加急一下', isFinal: false, at: 0 })
    expect(t.player.plays).toHaveLength(1)
  })
})

describe('冷却', () => {
  it('同一条冷却时间内不重复，过了冷却再播', () => {
    const t = setup()
    t.say('加急')
    t.startLast(1000)
    t.endLast()
    t.timers.advance(5000)
    t.say('加急')
    expect(t.player.plays).toHaveLength(1)
    expect(t.logs.at(-1)).toMatchObject({ status: 'blocked', detail: expect.stringMatching(/冷却中/) })
    t.timers.advance(16_000)
    t.say('加急')
    expect(t.player.plays).toHaveLength(2)
  })
  it('冷却只管同一条，别的条目照常', () => {
    const t = setup()
    t.say('加急')
    t.startLast(1000)
    t.endLast()
    t.timers.advance(3000)
    t.say('感谢下单')
    expect(t.player.plays.map((p) => p.cueId)).toEqual(['jiaji', 'xiadan'])
  })
  it('手动播放也刷新冷却', () => {
    const t = setup()
    t.c.play('jiaji')
    t.startLast(1000)
    t.endLast()
    t.timers.advance(3000)
    t.say('加急')
    expect(t.player.plays).toHaveLength(1)
  })
})

describe('回声防护', () => {
  it('正在播的时候听到的话不触发（丢弃，不排队）', () => {
    const t = setup()
    t.say('加急')
    t.startLast(5000)
    t.say('感谢下单')
    expect(t.player.plays).toHaveLength(1)
    t.endLast()
    t.timers.advance(10_000)
    expect(t.player.plays).toHaveLength(1)
  })
  it('播完后 2 秒内不触发，过了就可以', () => {
    const t = setup()
    t.say('加急')
    t.startLast(1000)
    t.endLast()
    t.timers.advance(1500)
    t.say('感谢下单')
    expect(t.player.plays).toHaveLength(1)
    t.timers.advance(600)
    t.say('感谢下单')
    expect(t.player.plays).toHaveLength(2)
  })
  it('一句话开头在保护期里，后面的结果到了保护期外也不触发', () => {
    const t = setup()
    t.say('加急')
    t.startLast(1000)
    t.endLast()
    t.timers.advance(1000)
    t.c.pushAsr({ sentenceId: 'echo', text: '感谢', isFinal: false, at: 0 })
    t.timers.advance(3000)
    t.c.pushAsr({ sentenceId: 'echo', text: '感谢下单', isFinal: true, at: 0 })
    expect(t.player.plays).toHaveLength(1)
  })
  it('素材自己的文字被识别出来不触发（过了保护期也一样）', () => {
    const t = setup()
    t.say('已备注加急')
    expect(t.player.plays).toHaveLength(0)
  })
  it('保护期可以设成 0', () => {
    const t = setup()
    t.setSettings({ ...settingsWith([cue({ id: 'a', triggers: ['加急'], cooldownSec: 3 }), cue({ id: 'b', triggers: ['下单'] })]), echoGuardMs: 0 })
    t.say('加急')
    t.startLast(1000)
    t.endLast()
    t.say('下单')
    expect(t.player.plays).toHaveLength(2)
  })
})

describe('同时触发', () => {
  it('手动播放打断正在播的，记一条“被打断”', () => {
    const t = setup()
    t.say('加急')
    const first = t.startLast(5000)
    t.c.play('video')
    expect(t.player.stops).toContain(first.playId)
    expect(t.player.plays.at(-1)?.cueId).toBe('video')
    expect(t.logs[0]).toMatchObject({ cueId: 'jiaji', status: 'cancelled', detail: expect.stringMatching(/打断/) })
  })
  it('被打断的那条晚到的“播完”不影响新的这条', () => {
    const t = setup()
    t.say('加急')
    const first = t.startLast(5000)
    t.c.play('video')
    t.c.onPlayerReport({ type: 'ended', playId: first.playId })
    expect(t.c.getStatus().playing?.cueId).toBe('video')
  })
})

describe('暂停和接管', () => {
  it('暂停时语音不触发，记一条没播', () => {
    const t = setup({ paused: true })
    t.say('加急')
    expect(t.player.plays).toHaveLength(0)
    expect(t.logs[0]).toMatchObject({ status: 'blocked', detail: expect.stringMatching(/暂停/) })
  })
  it('暂停时手动播放照常', () => {
    const t = setup({ paused: true })
    expect(t.c.play('jiaji').ok).toBe(true)
    expect(t.player.plays).toHaveLength(1)
  })
  it('一键接管（运行→暂停）立刻停掉正在播的', () => {
    const t = setup()
    t.say('加急')
    const p = t.startLast(10_000)
    t.state.paused = true
    t.c.onEngineMode('paused')
    expect(t.player.stops).toEqual([p.playId])
    expect(t.c.getStatus().playing).toBeUndefined()
    expect(t.logs[0]).toMatchObject({ status: 'cancelled', detail: expect.stringMatching(/一键接管/) })
  })
  it('暂停中再收到暂停状态不会停掉手动播放的', () => {
    const t = setup({ paused: true })
    t.c.play('jiaji')
    t.c.onEngineMode('paused')
    expect(t.player.stops).toHaveLength(0)
  })
  it('恢复后语音照常触发', () => {
    const t = setup({ paused: true })
    t.state.paused = false
    t.c.onEngineMode('running')
    t.say('加急')
    expect(t.player.plays).toHaveLength(1)
  })
  it('语音触发总开关关掉时不触发', () => {
    const t = setup()
    t.setSettings({ ...settingsWith([cue({ id: 'a', triggers: ['加急'] })]), voiceTrigger: false })
    t.say('加急')
    expect(t.player.plays).toHaveLength(0)
    expect(t.logs).toHaveLength(0)
  })
})

describe('播放失败不卡后面的', () => {
  it('文件被删：告警、记失败、不播；下一条照常', () => {
    const t = setup({ missing: ['tts-1.mp3'] })
    t.say('加急')
    expect(t.player.plays).toHaveLength(0)
    expect(t.alerts[0]).toMatch(/找不到/)
    expect(t.logs[0]).toMatchObject({ status: 'failed' })
    t.say('感谢下单')
    expect(t.player.plays).toHaveLength(1)
  })
  it('文字还没合成：手动播放返回原因', () => {
    const t = setup({ settings: settingsWith([cue({ id: 'a', source: { type: 'tts', text: '好', voice: 'longanwen_v3' } })]) })
    expect(t.c.play('a')).toMatchObject({ ok: false, message: expect.stringMatching(/还没合成/) })
  })
  it('播放窗口报错（格式不支持）：告警、释放', () => {
    const t = setup()
    t.say('加急')
    t.c.onPlayerReport({ type: 'error', playId: t.player.plays[0]!.playId, message: '不支持这个文件的格式' })
    expect(t.alerts[0]).toMatch(/不支持/)
    expect(t.c.getStatus().playing).toBeUndefined()
    t.timers.advance(2500)
    t.say('感谢下单')
    expect(t.player.plays).toHaveLength(2)
  })
  it('播放窗口 5 秒没开始：算失败并释放', () => {
    const t = setup()
    t.say('加急')
    t.timers.advance(5000)
    expect(t.c.getStatus().playing).toBeUndefined()
    expect(t.logs[0]).toMatchObject({ status: 'failed', detail: expect.stringMatching(/5 秒/) })
    expect(t.alerts).toHaveLength(1)
  })
  it('开始了但一直没收到“播完”：按时长 + 3 秒算播完', () => {
    const t = setup()
    t.say('加急')
    t.startLast(2000)
    t.timers.advance(4999)
    expect(t.c.getStatus().playing).toBeDefined()
    t.timers.advance(1)
    expect(t.c.getStatus().playing).toBeUndefined()
    expect(t.logs[0]).toMatchObject({ status: 'succeeded' })
  })
  it('发指令时出错（窗口开不了）：记失败，不卡住', () => {
    const t = setup()
    t.player.failNext = new Error('坏了')
    t.say('加急')
    expect(t.c.getStatus().playing).toBeUndefined()
    expect(t.logs[0]).toMatchObject({ status: 'failed' })
  })
  it('播放窗口被关掉：记中途停止', () => {
    const t = setup()
    t.say('加急')
    t.startLast(5000)
    t.c.onPlayerClosed()
    expect(t.logs[0]).toMatchObject({ status: 'cancelled', detail: expect.stringMatching(/关掉/) })
  })
  it('输出设备找不到：告警，但不打断播放', () => {
    const t = setup()
    t.say('加急')
    t.c.onPlayerReport({ type: 'outputFallback', playId: t.player.plays[0]!.playId, message: '找不到设备' })
    expect(t.alerts).toEqual(['找不到设备'])
    expect(t.c.getStatus().playing).toBeDefined()
  })
  it('日志回调出错不会抛出去', () => {
    const t = setup()
    const c = createMediaController({
      getSettings: () => settingsWith([cue({ id: 'a', triggers: ['加急'] })]),
      isPaused: () => false,
      player: fakePlayer(),
      resolveFile: () => null,
      urlFor: () => '',
      log: () => {
        throw new Error('x')
      },
      alert: () => {
        throw new Error('y')
      },
      tts: () => ({ available: false }),
      timers: t.timers
    })
    expect(() => c.pushAsr({ sentenceId: '1', text: '加急', isFinal: true, at: 0 })).not.toThrow()
  })
})

describe('停止', () => {
  it('运营点停止：停掉并记中途停止', () => {
    const t = setup()
    t.c.play('video')
    t.c.stop()
    expect(t.player.stops).toHaveLength(1)
    expect(t.logs[0]).toMatchObject({ status: 'cancelled', origin: { type: 'manual' } })
  })
  it('找不到的条目', () => {
    expect(setup().c.play('nope').ok).toBe(false)
  })
})

describe('回声保护期（给语音口令用）', () => {
  it('没播过：不是；发出指令到播完后 2 秒：是；之后：不是', () => {
    const t = setup()
    expect(t.c.isEchoWindow()).toBe(false)
    t.c.play('video')
    expect(t.c.isEchoWindow()).toBe(true)
    t.startLast(3000)
    t.timers.advance(2000)
    expect(t.c.isEchoWindow()).toBe(true)
    t.endLast()
    t.timers.advance(1999)
    expect(t.c.isEchoWindow()).toBe(true)
    t.timers.advance(1)
    expect(t.c.isEchoWindow()).toBe(false)
  })
  it('一键接管停掉以后也有保护期（声音可能还在尾巴上）', () => {
    const t = setup()
    t.say('加急')
    t.startLast(5000)
    t.c.onEngineMode('paused')
    expect(t.c.isEchoWindow()).toBe(true)
    t.timers.advance(2000)
    expect(t.c.isEchoWindow()).toBe(false)
  })
  it('保护期设成 0：只在播放中为 true', () => {
    const t = setup({ settings: { ...settingsWith([cue({ id: 'a', triggers: ['加急'] })]), echoGuardMs: 0 } })
    t.c.play('a')
    expect(t.c.isEchoWindow()).toBe(true)
    t.startLast(1000)
    t.endLast()
    expect(t.c.isEchoWindow()).toBe(false)
  })
})

const awaySettings = (patch: Partial<MediaCueSettings> = {}) =>
  settingsWith(
    [
      cue({ id: 'away', name: '离开视频', triggers: ['去趟洗手间'], loop: true, source: { type: 'video', file: 'video-away.mp4', originalName: '离开.mp4' } }),
      cue({ id: 'jiaji', name: '已备注加急', triggers: ['加急'], source: { type: 'tts', text: '已备注加急', voice: 'longanwen_v3', file: 'tts-1.mp3' } })
    ],
    patch
  )

describe('循环播放', () => {
  it('勾了循环：指令里带 loop，播放窗口无缝重播；一直算正在播', () => {
    const t = setup({ settings: awaySettings() })
    t.say('我去趟洗手间马上回来')
    expect(t.player.plays[0]).toMatchObject({ cueId: 'away', loop: true, kind: 'video' })
    t.startLast(30_000)
    t.timers.advance(10 * 60_000)
    expect(t.c.getStatus().playing).toMatchObject({ cueId: 'away', loop: true })
    expect(t.c.isEchoWindow()).toBe(true)
  })
  it('没勾循环：指令里 loop 为 false', () => {
    const t = setup({ settings: awaySettings() })
    t.say('帮她加急')
    expect(t.player.plays[0]?.loop).toBe(false)
  })
  it('到最长时长（默认 15 分钟）就停，并告警', () => {
    const t = setup({ settings: awaySettings() })
    t.say('去趟洗手间')
    const p = t.startLast(30_000)
    t.timers.advance(15 * 60_000 - 1)
    expect(t.c.getStatus().playing).toBeDefined()
    t.timers.advance(1)
    expect(t.c.getStatus().playing).toBeUndefined()
    expect(t.player.stops).toEqual([p.playId])
    expect(t.alerts).toEqual(['素材“离开视频”循环播放到了最长时长（15 分钟），已停'])
    expect(t.logs[0]).toMatchObject({ status: 'cancelled', detail: expect.stringMatching(/最长时长/) })
  })
  it('最长时长可以改', () => {
    const t = setup({ settings: awaySettings({ maxLoopMinutes: 1 }) })
    t.c.play('away')
    t.startLast(5000)
    t.timers.advance(60_000)
    expect(t.c.getStatus().playing).toBeUndefined()
  })
  it('一键接管立刻停循环', () => {
    const t = setup({ settings: awaySettings() })
    t.say('去趟洗手间')
    t.startLast(5000)
    t.c.onEngineMode('paused')
    expect(t.c.getStatus().playing).toBeUndefined()
    expect(t.player.stops).toHaveLength(1)
  })
  it('运营点停止播放就停', () => {
    const t = setup({ settings: awaySettings() })
    t.c.play('away')
    t.startLast(5000)
    t.c.stop()
    expect(t.c.getStatus().playing).toBeUndefined()
  })
})

describe('停止口令', () => {
  it('正在播放时说“我回来了”就停：回声保护期不挡它，中间结果就停，日志写明口令', () => {
    const t = setup({ settings: awaySettings() })
    t.say('去趟洗手间')
    const p = t.startLast(5000)
    t.timers.advance(60_000)
    t.c.pushAsr({ sentenceId: 'back', text: '好了我回来了', isFinal: false, at: 0 })
    expect(t.c.getStatus().playing).toBeUndefined()
    expect(t.player.stops).toEqual([p.playId])
    expect(t.logs[0]).toMatchObject({ cueId: 'away', status: 'cancelled', detail: '听到停止口令“我回来了”（主播说：“好了我回来了”）' })
    // 同一句话后面的结果不再触发别的
    t.timers.advance(5000)
    t.c.pushAsr({ sentenceId: 'back', text: '好了我回来了，帮她加急', isFinal: true, at: 0 })
    expect(t.player.plays).toHaveLength(1)
  })
  it('一键接管暂停期间手动播的，停止口令也管用', () => {
    const t = setup({ settings: awaySettings(), paused: true })
    t.c.play('away')
    t.startLast(5000)
    t.say('我回来了')
    expect(t.c.getStatus().playing).toBeUndefined()
  })
  it('语音触发总开关关了，停止口令照样管用', () => {
    const t = setup({ settings: awaySettings({ voiceTrigger: false }) })
    t.c.play('away')
    t.say('我回来了')
    expect(t.c.getStatus().playing).toBeUndefined()
  })
  it('素材自己说的话里有停止口令：不会把自己停掉', () => {
    const s = awaySettings()
    s.cues[0]!.echoText = '主播马上回来，我回来了再讲'
    const t = setup({ settings: s })
    t.c.play('away')
    t.startLast(5000)
    t.say('主播马上回来，我回来了再讲')
    expect(t.c.getStatus().playing).toBeDefined()
  })
  it('没在播时说停止口令：什么都不做，也不记日志', () => {
    const t = setup({ settings: awaySettings() })
    t.say('我回来了')
    expect(t.logs).toHaveLength(0)
    expect(t.player.stops).toHaveLength(0)
  })
  it('停止口令清空了：不认', () => {
    const t = setup({ settings: awaySettings({ stopWords: [] }) })
    t.c.play('away')
    t.say('我回来了')
    expect(t.c.getStatus().playing).toBeDefined()
  })
  it('不循环的素材播放中也能用停止口令停', () => {
    const t = setup({ settings: awaySettings() })
    t.c.play('jiaji')
    t.say('我回来了')
    expect(t.c.getStatus().playing).toBeUndefined()
  })
})

describe('下播', () => {
  it('从直播变成没直播并持续 10 秒：停止播放', () => {
    const t = setup({ settings: awaySettings() })
    t.c.onLive(true)
    t.c.play('away')
    t.startLast(5000)
    t.c.onLive(false)
    t.timers.advance(9999)
    expect(t.c.getStatus().playing).toBeDefined()
    t.timers.advance(1)
    expect(t.c.getStatus().playing).toBeUndefined()
    expect(t.logs[0]).toMatchObject({ status: 'cancelled', detail: '下播，停止播放' })
  })
  it('页面刷新短暂读不到“直播中”（10 秒内恢复）：不停', () => {
    const t = setup({ settings: awaySettings() })
    t.c.onLive(true)
    t.c.play('away')
    t.startLast(5000)
    t.c.onLive(false)
    t.timers.advance(3000)
    t.c.onLive(true)
    t.timers.advance(60_000)
    expect(t.c.getStatus().playing).toBeDefined()
  })
  it('一开始就没开播（运营在开播前试播）：不停', () => {
    const t = setup({ settings: awaySettings() })
    t.c.onLive(false)
    t.c.play('away')
    t.startLast(5000)
    t.c.onLive(false)
    t.timers.advance(60_000)
    expect(t.c.getStatus().playing).toBeDefined()
  })
})

describe('给界面看的“上一条”', () => {
  it('被停掉的记成“已停”，不是出错', () => {
    const t = setup({ settings: awaySettings() })
    t.c.play('away')
    t.say('我回来了')
    expect(t.c.getStatus().last).toMatchObject({ name: '离开视频', ok: false, stopped: true })
  })
  it('出错的没有 stopped', () => {
    const t = setup({ missing: ['tts-1.mp3'] })
    t.c.play('jiaji')
    expect(t.c.getStatus().last?.stopped).toBeUndefined()
  })
})

describe('模型判断是不是真要播（第 28 条）', () => {
  type Pending = { input: import('./intentJudge').MediaJudgeInput; signal?: AbortSignal; resolve: (r: import('./intentJudge').MediaJudgeOutcome) => void }
  function judgeSetup(opts: { enabled?: boolean; configured?: boolean; live?: boolean; paused?: boolean } = {}) {
    const calls: Pending[] = []
    const state = { enabled: opts.enabled ?? true, configured: opts.configured ?? true }
    const timers = fakeTimers()
    const player = fakePlayer()
    const logs: MediaLogEntry[] = []
    const paused = { v: opts.paused ?? false }
    const settings = settingsWith([
      cue({ id: 'jiaji', name: '已备注加急', triggers: ['备注加急'], source: { type: 'tts', text: '已备注加急', voice: 'longanwen_v3', file: 'tts-1.mp3' } }),
      cue({ id: 'xiadan', name: '感谢下单', triggers: ['感谢下单'] })
    ])
    const c = createMediaController({
      getSettings: () => settings,
      isPaused: () => paused.v,
      player,
      resolveFile: (n) => `/media/${n}`,
      urlFor: (n) => n,
      log: (e) => logs.push(e),
      alert: () => undefined,
      tts: () => ({ available: true }),
      timers,
      judge: {
        enabled: () => state.enabled,
        configured: () => state.configured,
        judge: (input, signal) => new Promise((resolve) => calls.push({ input, ...(signal ? { signal } : {}), resolve }))
      }
    })
    c.onEngineMode(paused.v ? 'paused' : 'running')
    c.onLive(opts.live ?? true)
    let n = 0
    const say = (text: string, isFinal = true, id?: string) => c.pushAsr({ sentenceId: id ?? `s${++n}`, text, isFinal, at: timers.now() })
    const flushJudge = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve()
    }
    return { c, calls, state, timers, player, logs, paused, say, flushJudge }
  }

  it('命中触发词才问；模型说播就播，记一条判断日志（模型怎么判、用时、按谁走）', async () => {
    const t = judgeSetup()
    t.say('欢迎宝宝们')
    expect(t.calls).toHaveLength(0)
    t.say('帮这位宝宝备注加急')
    expect(t.calls).toHaveLength(1)
    expect(t.player.plays).toHaveLength(0)
    expect(t.c.getStatus().judging).toEqual({ cueId: 'jiaji', name: '已备注加急' })
    expect(t.calls[0]!.input).toEqual({ text: '帮这位宝宝备注加急', partial: false, context: ['欢迎宝宝们'], cueName: '已备注加急', trigger: '备注加急' })
    t.calls[0]!.resolve({ ok: true, play: true, why: '在吩咐备注', ms: 320 })
    await t.flushJudge()
    expect(t.player.plays).toHaveLength(1)
    expect(t.logs[0]).toMatchObject({ status: 'succeeded', judge: { play: true, by: 'model', ms: 320, why: '在吩咐备注' } })
  })
  it('模型说不播：不播，记“不播”；也不算冷却', async () => {
    const t = judgeSetup()
    t.say('有宝宝问能不能备注加急')
    t.calls[0]!.resolve({ ok: true, play: false, why: '在复述观众问题', ms: 400 })
    await t.flushJudge()
    expect(t.player.plays).toHaveLength(0)
    expect(t.logs[0]).toMatchObject({ status: 'blocked', judge: { play: false, by: 'model' } })
    t.say('好，帮她备注加急')
    t.calls[1]!.resolve({ ok: true, play: true, why: '', ms: 300 })
    await t.flushJudge()
    expect(t.player.plays).toHaveLength(1)
  })
  it('超时、出错：按规则直接播，判断日志写“按规则”', async () => {
    const t = judgeSetup()
    t.say('帮她备注加急')
    t.calls[0]!.resolve({ ok: false, kind: 'timeout', error: '超过 1500 毫秒没答', ms: 1500 })
    await t.flushJudge()
    expect(t.player.plays).toHaveLength(1)
    expect(t.logs[0]).toMatchObject({ judge: { play: true, by: 'rule', error: '超过 1500 毫秒没答' } })
  })
  it('开关关着、没填接口、没开播：不问，直接播', () => {
    for (const o of [{ enabled: false }, { configured: false }, { live: false }]) {
      const t = judgeSetup(o)
      t.say('帮她备注加急')
      expect(t.calls).toHaveLength(0)
      expect(t.player.plays).toHaveLength(1)
    }
  })
  it('暂停中：语音不触发，也不问模型；手动播放不问模型', () => {
    const t = judgeSetup({ paused: true })
    t.say('帮她备注加急')
    expect(t.calls).toHaveLength(0)
    t.c.play('jiaji')
    expect(t.calls).toHaveLength(0)
    expect(t.player.plays).toHaveLength(1)
  })
  it('停止口令不问模型', () => {
    const t = judgeSetup({ enabled: false })
    t.c.play('xiadan')
    t.state.enabled = true
    t.say('我回来了')
    expect(t.calls).toHaveLength(0)
    expect(t.c.getStatus().playing).toBeUndefined()
  })
  it('等模型时被一键接管：模型说播也不再播，记“等模型判断时一键接管”', async () => {
    const t = judgeSetup()
    t.say('帮她备注加急')
    t.paused.v = true
    t.c.onEngineMode('paused')
    expect(t.calls[0]!.signal?.aborted).toBe(true)
    t.calls[0]!.resolve({ ok: true, play: true, why: '', ms: 300 })
    await t.flushJudge()
    expect(t.player.plays).toHaveLength(0)
    expect(t.logs[0]).toMatchObject({ status: 'cancelled', detail: expect.stringMatching(/等模型判断时一键接管/) })
  })
  it('等模型时点停止、说停止口令、手动播了别的：这一条不再播', async () => {
    for (const act of ['stop', 'word', 'manual'] as const) {
      const t = judgeSetup()
      t.say('帮她备注加急')
      if (act === 'stop') t.c.stop()
      else if (act === 'word') t.say('我回来了')
      else t.c.play('xiadan')
      t.calls[0]!.resolve({ ok: true, play: true, why: '', ms: 300 })
      await t.flushJudge()
      expect(t.player.plays.filter((p) => p.cueId === 'jiaji')).toHaveLength(0)
    }
  })
  it('等模型时别的触发词不排队', () => {
    const t = judgeSetup()
    t.say('帮她备注加急')
    t.say('感谢下单')
    expect(t.calls).toHaveLength(1)
    expect(t.logs[0]).toMatchObject({ cueId: 'xiadan', status: 'blocked', detail: expect.stringMatching(/正在等模型判断“已备注加急”/) })
  })
  it('说到触发词就播（中间结果提前触发）：拿半句去问，标明还没说完', () => {
    const t = judgeSetup()
    t.say('帮她备注加急', false, 'x')
    t.say('帮她备注加急一下', false, 'x')
    expect(t.calls).toHaveLength(1)
    expect(t.calls[0]!.input).toMatchObject({ partial: true, text: '帮她备注加急一下' })
  })
  it('上下文：30 秒内最多 5 句，不含这句话自己', () => {
    const t = judgeSetup()
    t.say('第一句')
    t.timers.advance(31_000)
    for (const s of ['二', '三', '四', '五', '六', '七']) t.say(s)
    t.say('帮她备注加急')
    expect(t.calls[0]!.input.context).toEqual(['三', '四', '五', '六', '七'])
  })
})

describe('快播完时的倒计时（RD-0037）', () => {
  const vid = () =>
    settingsWith([
      cue({ id: 'v', name: '开箱视频', triggers: ['看开箱'], source: { type: 'video', file: 'video-1.mp4', originalName: '开箱.mp4' } }),
      cue({ id: 'loopv', name: '离开视频', triggers: ['去趟洗手间'], loop: true, source: { type: 'video', file: 'video-2.mp4', originalName: '离开.mp4' } }),
      cue({ id: 'a', name: '感谢下单', triggers: ['感谢下单'] }),
      cue({ id: 'pv', name: '货号素材', source: { type: 'video', file: 'p.mp4', originalName: 'p' }, unknownDurationSec: 60 })
    ])
  it('视频：开始后按时长给出预计播完的时间', () => {
    const t = setup({ settings: vid() })
    t.c.play('v')
    expect(t.c.getStatus().playing?.endsAt).toBeUndefined()
    t.startLast(8000)
    expect(t.c.getStatus().playing?.endsAt).toBe(t.timers.now() + 8000)
  })
  it('播放中报了进度：按“时长 − 位置”重算（卡了一下，结束时间往后挪）', () => {
    const t = setup({ settings: vid() })
    t.c.play('v')
    const p = t.startLast(8000)
    t.timers.advance(5000)
    t.c.onPlayerReport({ type: 'progress', playId: p.playId, positionMs: 4000, durationMs: 8000 })
    expect(t.c.getStatus().playing?.endsAt).toBe(t.timers.now() + 4000)
  })
  it('卡住（报了“拿不准”）：不给结束时间，倒计时不显示；再报进度就回来', () => {
    const t = setup({ settings: vid() })
    t.c.play('v')
    const p = t.startLast(8000)
    t.c.onPlayerReport({ type: 'progress', playId: p.playId })
    expect(t.c.getStatus().playing?.endsAt).toBeUndefined()
    t.c.onPlayerReport({ type: 'progress', playId: p.playId, positionMs: 1000, durationMs: 8000 })
    expect(t.c.getStatus().playing?.endsAt).toBe(t.timers.now() + 7000)
  })
  it('读不到时长：不显示；货号素材设了“最多播多久”：按那个时间（到时调度会停）', () => {
    const t = setup({ settings: vid() })
    t.c.play('v')
    t.startLast()
    expect(t.c.getStatus().playing?.endsAt).toBeUndefined()
    t.c.play('pv')
    t.startLast()
    expect(t.c.getStatus().playing?.endsAt).toBe(t.timers.now() + 60_000)
  })
  it('循环：结束时间是循环最长时长；视频位置的进度不影响它', () => {
    const t = setup({ settings: vid() })
    t.c.play('loopv')
    const p = t.startLast(5000)
    const end = t.timers.now() + 15 * 60_000
    expect(t.c.getStatus().playing?.endsAt).toBe(end)
    t.c.onPlayerReport({ type: 'progress', playId: p.playId, positionMs: 4000, durationMs: 5000 })
    expect(t.c.getStatus().playing?.endsAt).toBe(end)
  })
  it('音频默认不倒计时；设置里把音频打开就有；把视频关掉就没有', () => {
    const s = vid()
    const t = setup({ settings: s })
    t.c.play('a')
    t.startLast(3000)
    expect(t.c.getStatus().playing?.endsAt).toBeUndefined()
    t.setSettings({ ...s, countdown: { video: true, audio: true } })
    expect(t.c.getStatus().playing?.endsAt).toBe(t.timers.now() + 3000)
    t.setSettings({ ...s, countdown: { video: false, audio: true } })
    t.c.play('v')
    t.startLast(8000)
    expect(t.c.getStatus().playing?.endsAt).toBeUndefined()
  })
  it('被停止口令、点停止、一键接管、下播、到最长时长打断：马上没有了', () => {
    for (const how of ['word', 'stop', 'takeover', 'offline', 'limit'] as const) {
      const t = setup({ settings: { ...vid(), maxLoopMinutes: 1 } })
      t.c.onLive(true)
      t.c.play(how === 'limit' ? 'loopv' : 'v')
      t.startLast(8000)
      expect(t.c.getStatus().playing?.endsAt).toBeDefined()
      if (how === 'word') t.say('我回来了')
      else if (how === 'stop') t.c.stop()
      else if (how === 'takeover') t.c.onEngineMode('paused')
      else if (how === 'offline') {
        t.c.onLive(false)
        t.timers.advance(10_000)
      } else t.timers.advance(60_000)
      expect(t.c.getStatus().playing).toBeUndefined()
    }
  })
  it('别的播放的进度、开始前的进度不算', () => {
    const t = setup({ settings: vid() })
    t.c.play('v')
    t.c.onPlayerReport({ type: 'progress', playId: t.player.plays[0]!.playId, positionMs: 0, durationMs: 8000 })
    expect(t.c.getStatus().playing?.endsAt).toBeUndefined()
    t.startLast(8000)
    const end = t.c.getStatus().playing?.endsAt
    t.c.onPlayerReport({ type: 'progress', playId: 'play-old', positionMs: 0, durationMs: 1000 })
    expect(t.c.getStatus().playing?.endsAt).toBe(end)
  })
  it('状态里带上最后几秒：统一设置、单条另设；开了但拿不准还剩多久时只有它、没有 endsAt', () => {
    const s = vid()
    s.countdown = { video: true, audio: false, lastSec: 10 }
    s.cues[1]!.countdownSec = 0
    s.cues[2]!.countdownSec = 5
    const t = setup({ settings: s })
    t.c.play('v')
    const p = t.startLast(8000)
    expect(t.c.getStatus().playing).toMatchObject({ countdownSec: 10, endsAt: t.timers.now() + 8000 })
    t.c.onPlayerReport({ type: 'progress', playId: p.playId })
    expect(t.c.getStatus().playing?.countdownSec).toBe(10)
    expect(t.c.getStatus().playing?.endsAt).toBeUndefined()
    t.c.play('loopv')
    t.startLast(5000)
    expect(t.c.getStatus().playing?.countdownSec).toBeUndefined()
    expect(t.c.getStatus().playing?.endsAt).toBeUndefined()
    t.c.play('a')
    t.startLast(3000)
    expect(t.c.getStatus().playing).toMatchObject({ countdownSec: 5, endsAt: t.timers.now() + 3000 })
  })
  it('只是显示：有没有倒计时，播完、冷却、回声保护都和原来一样 ', () => {
    const t = setup({ settings: vid() })
    t.say('带大家看开箱')
    const p = t.startLast(8000)
    t.c.onPlayerReport({ type: 'progress', playId: p.playId, positionMs: 7000, durationMs: 8000 })
    t.endLast()
    expect(t.logs[0]).toMatchObject({ status: 'succeeded' })
    t.timers.advance(1000)
    t.say('看开箱')
    expect(t.player.plays).toHaveLength(1)
  })
})

describe('去掉 10 分钟上限以后，什么情况都停得下来（RD-0094）', () => {
  const MIN = 60_000
  const settings = () =>
    settingsWith([
      cue({ id: 'v', name: '休息视频', triggers: ['休息一下'], source: { type: 'video', file: 'v.mp4', originalName: '休息.mp4' } }),
      cue({ id: 'obs', name: '离开画面', playMode: 'obs', obs: { scene: '离开画面', durationSec: 900 }, source: { type: 'video', file: '', originalName: '' } })
    ])
  const play = (durationMs?: number) => {
    const t = setup({ settings: settings() })
    t.c.play('v')
    const { playId } = t.startLast(durationMs)
    /** 每秒报一次进度，position 给出播到哪、时长多少；返回停下时过了几毫秒（没停是 undefined） */
    const run = (ms: number, position: (elapsed: number) => { positionMs?: number; durationMs?: number; paused?: true } | undefined): number | undefined => {
      for (let at = 1000; at <= ms; at += 1000) {
        t.timers.advance(1000)
        if (!t.c.getStatus().playing) return at
        const p = position(at)
        if (p) t.c.onPlayerReport({ type: 'progress', playId, ...p })
      }
      return undefined
    }
    return { ...t, playId, run }
  }

  it.each([['开始就读到时长', 15 * MIN], ['播起来才读到时长', undefined]])('15 分钟的视频一直在往前播：不在 10 分钟停；%s', (_name, first) => {
    const t = play(first)
    expect(t.run(15 * MIN - 1000, (at) => ({ positionMs: at, durationMs: 15 * MIN }))).toBeUndefined()
    expect(t.c.getStatus().playing).toBeDefined()
    // 没报“播完”也会停
    expect(t.run(MIN, () => undefined)).toBeLessThanOrEqual(5000)
    expect(t.player.stops).toEqual([t.playId])
  })
  it('按设定秒数切回的（多久切回 15 分钟）：没有进度也等到点', () => {
    const t = setup({ settings: settings() })
    t.c.play('obs')
    t.c.onPlayerReport({ type: 'started', playId: t.player.plays[0]!.playId, durationMs: 15 * MIN, timed: true })
    t.timers.advance(15 * MIN)
    expect(t.c.getStatus().playing).toBeDefined()
    t.timers.advance(3000)
    expect(t.c.getStatus().playing).toBeUndefined()
  })
  it('进度再也不报了：10 分钟内停', () => {
    expect(play(50 * MIN).run(60 * MIN, () => undefined)).toBeLessThanOrEqual(10 * MIN + 3000)
    expect(play(50 * MIN).run(60 * MIN, (at) => (at <= 5 * MIN ? { positionMs: at, durationMs: 50 * MIN } : undefined))).toBeLessThanOrEqual(15 * MIN + 3000)
  })
  it('一直报“拿不准”（暂停、卡住、读不到）：到时间照样停', () => {
    expect(play(MIN).run(60 * MIN, () => ({}))).toBeLessThanOrEqual(MIN + 3000)
    expect(play().run(60 * MIN, () => ({}))).toBeLessThanOrEqual(10 * MIN + 1000)
  })
  it('位置卡住不动、还说自己在播：不会一直往后拖', () => {
    expect(play(MIN).run(60 * MIN, () => ({ positionMs: 20_000, durationMs: MIN }))).toBeLessThanOrEqual(MIN + 3000)
    expect(play(50 * MIN).run(60 * MIN, () => ({ positionMs: 0, durationMs: 50 * MIN }))).toBeLessThanOrEqual(10 * MIN + 4000)
  })
  it('播完又从头来（OBS 里的媒体源自己勾了循环）：播一遍就停，包括正好在接头处读到的', () => {
    for (const lag of [0, 700, 1500]) expect(play(20_000).run(60 * MIN, (at) => ({ positionMs: Math.max(0, at - lag) % 20_000, durationMs: 20_000 }))).toBeLessThanOrEqual(25_000)
    // 接头前刚好“拿不准”过一次，从头来的那一遍也不算
    expect(play(20_000).run(60 * MIN, (at) => (at === 19_000 ? {} : { positionMs: at % 20_000, durationMs: 20_000 }))).toBeLessThanOrEqual(25_000)
  })
  it('位置超过了时长还在涨：停', () => {
    expect(play(20_000).run(60 * MIN, (at) => ({ positionMs: at, durationMs: 20_000 }))).toBeLessThanOrEqual(24_000)
  })
  it.each([9e15, 30 * 86_400_000, Infinity, NaN, -1, 0])('时长读成 %s：当没读到，不显示还剩多久，既不会马上停、也不会停不下来', (bad) => {
    const t = play(bad)
    expect(t.c.getStatus().playing?.endsAt).toBeUndefined()
    const at = t.run(60 * MIN, () => ({ positionMs: 0, durationMs: bad }))
    expect(at).toBeGreaterThan(9 * MIN)
    expect(at).toBeLessThanOrEqual(10 * MIN + 1000)
  })
  it('时长先读错（上一个文件的），后来读对了：按后来的停，长了短了都一样', () => {
    expect(play(50 * MIN).run(60 * MIN, (at) => (at <= 8000 ? { positionMs: at, durationMs: 8000 } : undefined))).toBeLessThanOrEqual(12_000)
    const t = play(4000)
    expect(t.run(MIN - 1000, (at) => ({ positionMs: at, durationMs: MIN }))).toBeUndefined()
  })
  it('播放中系统时间往前、往后跳了几个小时：该停的时候停，倒计时跟着改过来', () => {
    for (const jump of [3 * 60 * MIN, -3 * 60 * MIN]) {
      const t = play(MIN)
      t.run(20_000, (at) => ({ positionMs: at, durationMs: MIN }))
      t.timers.jump(jump)
      t.c.onPlayerReport({ type: 'progress', playId: t.playId, positionMs: 20_500, durationMs: MIN })
      expect(t.c.getStatus().playing?.endsAt).toBe(t.timers.now() + 39_500)
      const rest = t.run(60 * MIN, () => undefined)
      expect(rest).toBeGreaterThan(39_000)
      expect(rest).toBeLessThanOrEqual(43_000)
    }
  })
  it('播放窗口崩了：马上放开；OBS 在切场景的不受影响，接管时还切得回去', () => {
    const t = play(15 * MIN)
    t.c.onPlayerClosed()
    expect(t.c.getStatus().playing).toBeUndefined()
    t.c.play('obs')
    const id = t.player.plays.at(-1)!.playId
    t.startLast(15 * MIN)
    t.c.onPlayerClosed()
    expect(t.c.getStatus().playing).toMatchObject({ cueId: 'obs' })
    t.c.onEngineMode('paused')
    expect(t.player.stops).toContain(id)
  })
  it('播过 10 分钟以后，一键接管、停止口令、点停止马上停，下播 10 秒后停；停了以后不会再停到下一条', () => {
    for (const how of ['takeover', 'word', 'stop', 'offline'] as const) {
      const t = play(15 * MIN)
      t.c.onLive(true)
      t.run(12 * MIN, (at) => ({ positionMs: at, durationMs: 15 * MIN }))
      expect(t.c.getStatus().playing).toBeDefined()
      if (how === 'takeover') t.c.onEngineMode('paused')
      else if (how === 'word') t.say('我回来了')
      else if (how === 'stop') t.c.stop()
      else {
        t.c.onLive(false)
        t.timers.advance(10_000)
      }
      expect(t.c.getStatus().playing).toBeUndefined()
      expect(t.player.stops).toEqual([t.playId])
      t.c.play('v')
      t.startLast(5 * MIN)
      t.timers.advance(4 * MIN)
      expect(t.c.getStatus().playing).toBeDefined()
    }
  })
  it('离播完还远就往回跳了一截（在 OBS 里点重新播放、往回拖）：按新位置重新算，不在原来的时间停', () => {
    // 60 秒的播到 50 秒重新播：开始就读到时长、播起来才读到
    for (const first of [MIN, undefined]) {
      const t = play(first)
      expect(t.run(109_000, (at) => ({ positionMs: at < 50_000 ? at : at - 50_000, durationMs: MIN }))).toBeUndefined()
      expect(t.c.getStatus().playing?.endsAt).toBe(t.timers.now() + 1000)
      expect(t.run(MIN, () => undefined)).toBeLessThanOrEqual(5000)
    }
    // 50 分钟的在第 25 分钟拖回开头
    const long = play(50 * MIN)
    expect(long.run(74 * MIN, (at) => ({ positionMs: at < 25 * MIN ? at : at - 25 * MIN, durationMs: 50 * MIN }))).toBeUndefined()
  })
  it('时长读长了、又在循环：重来十次以后不再跟，停得下来', () => {
    // 实际 20 秒一遍，时长却读成 60 秒：从来到不了“快播完”
    expect(play(MIN).run(60 * MIN, (at) => ({ positionMs: at % 20_000, durationMs: MIN }))).toBeLessThanOrEqual(5 * MIN)
  })
  it('位置来回乱跳：停得下来', () => {
    expect(play(MIN).run(60 * MIN, (at) => ({ positionMs: at % 2000 ? 30_000 : 10_000, durationMs: MIN }))).toBeLessThanOrEqual(2 * MIN)
  })
  it('明确报“暂停了”：暂停的时间不算；接着播完才停；一直不动 10 分钟停，写明是暂停', () => {
    const paused = { paused: true as const }
    const t = play(MIN)
    expect(t.run(119_000, (at) => (at <= 50_000 ? { positionMs: at, durationMs: MIN } : at <= 110_000 ? paused : { positionMs: at - 60_000, durationMs: MIN }))).toBeUndefined()
    expect(t.c.getStatus().playing?.endsAt).toBe(t.timers.now() + 1000)
    const stuck = play(MIN)
    const at = stuck.run(60 * MIN, (x) => (x <= 50_000 ? { positionMs: x, durationMs: MIN } : paused))
    expect(at).toBeGreaterThan(10 * MIN)
    expect(at).toBeLessThanOrEqual(11 * MIN)
    expect(stuck.logs.at(-1)).toMatchObject({ status: 'cancelled', detail: expect.stringMatching(/暂停/) })
    // 一会儿说暂停、一会儿说在播，位置却不动
    expect(play(MIN).run(60 * MIN, (x) => (x % 2000 ? paused : { positionMs: 20_000, durationMs: MIN }))).toBeLessThanOrEqual(11 * MIN)
  })
  it('系统时间往回调以后：回声保护、冷却都算过了，不会一直不认口令', () => {
    const t = setup({ settings: settings() })
    t.say('休息一下')
    t.startLast(5000)
    t.timers.advance(5000)
    t.endLast()
    expect(t.c.isEchoWindow()).toBe(true)
    t.timers.jump(-10 * MIN)
    t.timers.advance(3000)
    expect(t.c.isEchoWindow()).toBe(false)
    t.say('我们休息一下')
    expect(t.player.plays).toHaveLength(2)
  })
})

describe('控制台上的还剩多久不跟着提词屏的开关走（RD-0094）', () => {
  it('统一关掉、单条选“不显示”、声音素材默认不显示：提词屏没有，控制台还有', () => {
    const video = { type: 'video' as const, file: 'v.mp4', originalName: 'v' }
    const s = settingsWith([cue({ id: 'v', source: video }), cue({ id: 'off', source: video, countdownSec: 0 }), cue({ id: 'a' })])
    const t = setup({ settings: s })
    for (const [id, countdown] of [['v', { video: false, audio: false }], ['off', undefined], ['a', undefined]] as const) {
      t.setSettings({ ...s, ...(countdown ? { countdown } : {}) })
      t.c.play(id)
      const p = t.startLast(8000)
      const playing = t.c.getStatus().playing!
      expect(playing.endsAt).toBeUndefined()
      expect(playing.countdownSec).toBeUndefined()
      expect(playing.consoleEndsAt).toBe(t.timers.now() + 8000)
      t.c.onPlayerReport({ type: 'progress', playId: p.playId })
      expect(t.c.getStatus().playing!.consoleEndsAt).toBeUndefined()
    }
  })
})
