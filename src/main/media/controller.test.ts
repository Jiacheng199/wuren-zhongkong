import { describe, expect, it } from 'vitest'
import { createMediaController, type MediaLogEntry } from './controller'
import { cue, fakePlayer, fakeTimers, settingsWith } from './testkit'
import type { MediaCueSettings } from './types'

function setup(opts: { settings?: MediaCueSettings; paused?: boolean; missing?: string[] } = {}) {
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
