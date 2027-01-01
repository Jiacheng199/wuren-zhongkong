/**
 * 货号素材接进播放调度（假时钟、假播放窗口、假产品信息表），和 app.ts 的接法一样：
 * 走素材触发词同一条路（暂停、模型判断、冷却、开始播放）；没素材时的提示和自动消失；轮播；防回声；停止口令；一键接管。
 */
import { describe, expect, it } from 'vitest'
import { createMediaController, type ControllerJudge, type MediaLogEntry } from '../controller'
import type { MediaJudgeOutcome } from '../intentJudge'
import { toLogInput } from '../log'
import { cue, fakePlayer, fakeTimers, settingsWith } from '../testkit'
import type { MediaCueSettings } from '../types'
import { catalogItem, fakeCatalog } from './fakeCatalog'
import type { ProductMediaFile, ProductMediaIndex } from './mediaIndex'
import { resolveProductMedia, type ExplainInfo } from './resolver'
import { defaultProductMediaSettings, type ProductLogInfo, type ProductMediaSettings } from './types'
import { createProductVoice } from './voice'

const file = (rel: string): ProductMediaFile => ({ path: `/素材/${rel}`, rel, kind: rel.endsWith('.mp3') ? 'audio' : 'video', token: `pm-${encodeURIComponent(rel)}` })
const index = (tops: Record<string, string[]>): ProductMediaIndex => {
  const entries = Object.entries(tops).map(([norm, rels]) => ({ norm: norm.toLowerCase(), files: rels.map(file) }))
  return { root: '/素材', at: 1, entries, files: 0, codes: 0, truncated: false, byToken: new Map() }
}

type Logged = MediaLogEntry & { product?: ProductLogInfo }

function setup(opts: { pm?: Partial<ProductMediaSettings>; settings?: Partial<MediaCueSettings>; judge?: (n: number) => Promise<MediaJudgeOutcome> } = {}) {
  const timers = fakeTimers()
  const player = fakePlayer()
  const logs: Logged[] = []
  const alerts: string[] = []
  const pushed: Array<string | undefined> = []
  const pm: ProductMediaSettings = { ...defaultProductMediaSettings(), enabled: true, playMode: 'window', folder: '/素材', ...opts.pm }
  const settings: MediaCueSettings = { ...settingsWith([cue({ id: 'jiaji', name: '已备注加急', triggers: ['备注加急'] })]), ...opts.settings }
  const state = { paused: false, explain: { cartIndex: 3, title: '男款跑鞋' } as ExplainInfo | undefined }
  const catalog = fakeCatalog([catalogItem('ABC123', ['ABC123-BLK'], { title: '男款跑鞋' })])
  const idx = index({ ABC123: ['ABC123/上脚1.mp4', 'ABC123/上脚2.mp4', 'ABC123/细节.mp4'] })
  let asked = 0
  // eslint-disable-next-line prefer-const
  let c: ReturnType<typeof createMediaController>
  const voice = createProductVoice({
    getSettings: () => pm,
    getCueSettings: () => settings,
    isPaused: () => state.paused,
    resolve: (type) => resolveProductMedia({ explain: state.explain, catalog, index: idx, settings: pm }, type),
    log: (e) => logs.push(e),
    onChange: () => c?.notify(),
    timers
  })
  const judge: ControllerJudge | undefined = opts.judge ? { enabled: () => true, configured: () => true, judge: () => opts.judge!(++asked) } : undefined
  c = createMediaController({
    getSettings: () => settings,
    isPaused: () => state.paused,
    player,
    // 和 app.ts 一样：货号素材的文件名是扫描时起的名字
    resolveFile: (n) => (n.startsWith('pm-') ? `/素材/${decodeURIComponent(n.slice(3))}` : `/media/${n}`),
    urlFor: (n) => `http://127.0.0.1:1/t/${n}`,
    log: (e) => {
      const info = voice.infoFor(e.cueId)
      voice.onLog(e)
      logs.push(info ? { ...e, product: info } : e)
    },
    alert: (m) => alerts.push(m),
    tts: () => ({ available: true }),
    timers,
    voiceExtra: (r, i) => voice.match(r, i),
    onStatus: (s) => pushed.push(voice.hint()?.text),
    ...(judge ? { judge } : {})
  })
  c.onEngineMode('running')
  c.onLive(true)
  let sid = 0
  const say = (text: string, isFinal = true) => c.pushAsr({ sentenceId: `s${isFinal ? ++sid : sid + 1}`, text, isFinal, at: timers.now() })
  const startLast = (durationMs?: number) => c.onPlayerReport({ type: 'started', playId: player.plays.at(-1)!.playId, ...(durationMs !== undefined ? { durationMs } : {}) })
  const endLast = () => c.onPlayerReport({ type: 'ended', playId: player.plays.at(-1)!.playId })
  const played = () => logs.filter((l) => !l.judge && l.status === 'succeeded')
  return { c, voice, timers, player, logs, alerts, state, pm, settings, catalog, pushed, say, startLast, endLast, played, asked: () => asked }
}

describe('货号素材：播', () => {
  it('展示实物不触发货号素材，也不查表或弹缺素材提示', () => {
    const t = setup()
    t.say('首先给大家看鞋面。')
    t.say('给大家看一下细节，视频先不用放')
    expect(t.player.plays).toHaveLength(0)
    t.state.explain = undefined
    t.say('看一下这双鞋的做工')
    expect(t.voice.hint()).toBeUndefined()
    expect(t.logs).toEqual([])
    expect(t.catalog.queries).toEqual([])
  })
  it('旧配置开着只说动作词也播，展示实物也不会交给模型判断', async () => {
    const t = setup({
      pm: { actionWords: ['看一下', '给大家看', '展示一下', '播一下'], playWithoutType: true },
      judge: async () => ({ ok: true, play: true, ms: 1, why: '要播' })
    })
    t.say('首先给大家看鞋面。')
    t.say('看一下这双鞋的细节', false)
    t.say('看一下这双鞋的细节和做工', false)
    t.say('看一下这双鞋的细节和做工')
    t.say('给大家看一下细节视频', false)
    t.say('给大家看一下细节视频先', false)
    t.say('给大家看一下细节，视频先不用放')
    t.say('先别播一下上脚效果视频')
    expect(t.asked()).toBe(0)
    expect(t.player.plays).toHaveLength(0)
    t.say('播一下上脚效果视频')
    await Promise.resolve()
    await Promise.resolve()
    expect(t.asked()).toBe(1)
    expect(t.player.plays[0]?.name).toBe('3 号链接 · 上脚效果')
  })
  it('“播一下上脚效果视频”播现在讲解商品的上脚效果；日志写明哪号链接、货号、文件、哪句话', () => {
    const t = setup()
    t.say('播一下这双鞋的上脚效果视频')
    expect(t.player.plays).toHaveLength(1)
    expect(t.player.plays[0]).toMatchObject({ kind: 'video', url: `http://127.0.0.1:1/t/pm-${encodeURIComponent('ABC123/上脚1.mp4')}`, name: '3 号链接 · 上脚效果', volume: 1, cueId: 'product:abc123|shangjiao' })
    expect(t.catalog.queries.at(-1)).toEqual({ cartIndex: 3, title: '男款跑鞋' })
    t.startLast(5000)
    t.endLast()
    expect(t.logs).toHaveLength(1)
    expect(t.logs[0]).toMatchObject({ status: 'succeeded', product: { cartIndex: 3, code: 'ABC123', file: 'ABC123/上脚1.mp4', type: '上脚效果' } })
    const entry = toLogInput(t.logs[0]!)
    expect(entry.summary).toBe('播放货号素材“3 号链接 · 上脚效果”（语音“播一下这双鞋的上脚效果视频”命中“播一下+上脚效果”）：播完')
    expect(entry.detail).toContain('货号 ABC123')
    expect(entry.detail).toContain('文件 ABC123/上脚1.mp4')
    expect(entry.cartIndex).toBe(3)
    expect(entry.mediaJudge).toBeUndefined()
    expect(t.alerts).toEqual([])
  })
  it('同一类有多个文件按文件名顺序轮着播（过了冷却；真播了才换下一个）', () => {
    const t = setup({ pm: { cooldownSec: 3 } })
    const order: string[] = []
    for (let i = 0; i < 3; i++) {
      t.say('播一下上脚')
      t.startLast(1000)
      t.endLast()
      order.push(t.logs.at(-1)!.product!.file!)
      t.timers.advance(5000)
    }
    expect(order).toEqual(['ABC123/上脚1.mp4', 'ABC123/上脚2.mp4', 'ABC123/上脚1.mp4'])
  })
  it('只说动作词：这句话说完才播，播文件名排第一的', () => {
    const t = setup()
    t.say('播一下视频', false)
    t.say('播一下视频呀', false)
    expect(t.player.plays).toHaveLength(0)
    t.say('播一下视频')
    expect(t.player.plays[0]!.name).toBe('3 号链接')
    t.startLast(1)
    t.endLast()
    expect(t.logs[0]!.product!.file).toBe('ABC123/上脚1.mp4')
  })
  it('素材的触发词优先，同一句话不再播货号素材', () => {
    const t = setup({ pm: { actionWords: ['播一下'] } })
    t.say('播一下上脚，帮她备注加急')
    expect(t.player.plays).toHaveLength(1)
    expect(t.player.plays[0]!.cueId).toBe('jiaji')
  })
  it('说了类型的中间结果连续两次就提前播', () => {
    const t = setup()
    t.say('播一下上脚', false)
    t.say('播一下上脚效果视频', false)
    expect(t.player.plays).toHaveLength(1)
  })
  it('泛词等到最后补上标点再判断，明确说了细节视频就播', () => {
    const t = setup()
    t.say('看一下细节视频', false)
    t.say('看一下细节视频吧', false)
    expect(t.player.plays).toHaveLength(0)
    t.say('看一下细节视频吧。')
    expect(t.player.plays[0]?.name).toBe('3 号链接 · 细节')
  })
  it('总开关关着、语音触发总开关关着：不认', () => {
    const t = setup({ pm: { enabled: false } })
    t.say('播一下上脚')
    expect(t.player.plays).toHaveLength(0)
    const t2 = setup({ settings: { voiceTrigger: false } })
    t2.say('播一下上脚')
    expect(t2.player.plays).toHaveLength(0)
    expect(t2.voice.hint()).toBeUndefined()
  })
  it('OBS 方式：指令里带场景、媒体源、要换的文件和最长秒数', () => {
    const t = setup({ pm: { playMode: 'obs', obs: { scene: '货号素材', mediaInput: '货号视频' }, maxPlaySec: 40 } })
    t.say('播一下上脚')
    expect(t.player.plays[0]).toMatchObject({ url: '', obs: { scene: '货号素材', mediaInput: '货号视频', durationSec: 40, localFile: '/素材/ABC123/上脚1.mp4' } })
  })
  it.each([undefined, 0, NaN])('播放窗口读不到时长（%s）时按货号设置到点停', (duration) => {
    const t = setup({ pm: { maxPlaySec: 7 } })
    t.say('播一下上脚')
    t.startLast(duration)
    t.timers.advance(6999)
    expect(t.player.stops).toEqual([])
    t.timers.advance(1)
    expect(t.player.stops).toEqual([t.player.plays[0]!.playId])
    expect(t.c.getStatus().playing).toBeUndefined()
  })
  it('货号素材读得到时长时正常播完；普通素材仍用原有兜底时间', () => {
    const t = setup({ pm: { maxPlaySec: 7 } })
    t.say('播一下上脚')
    t.startLast(9000)
    t.timers.advance(9000)
    expect(t.player.stops).toEqual([])
    t.endLast()
    t.c.play('jiaji')
    t.startLast()
    t.timers.advance(599999)
    expect(t.player.stops).toEqual([])
    t.timers.advance(1)
    expect(t.player.stops).toEqual([t.player.plays[1]!.playId])
  })
})

describe('货号素材：没有相关素材时', () => {
  it('不播；放一条提示，默认 5 秒后自动消失，变化时推状态；记一条日志；不告警', () => {
    const t = setup()
    t.say('播一下整体的效果')
    expect(t.player.plays).toHaveLength(0)
    const h = t.voice.hint()!
    expect(h).toMatchObject({ text: '3 号链接（ABC123）没有整体的素材', reason: 'noMedia' })
    expect(h.until - h.at).toBe(5000)
    expect(t.pushed.at(-1)).toBe('3 号链接（ABC123）没有整体的素材')
    expect(t.logs).toHaveLength(1)
    expect(t.logs[0]).toMatchObject({ status: 'blocked', product: { cartIndex: 3, code: 'ABC123', type: '整体' } })
    expect(toLogInput(t.logs[0]!).mediaJudge).toBeUndefined()
    expect(t.alerts).toEqual([])
    t.timers.advance(4999)
    expect(t.voice.hint()).toBeDefined()
    t.timers.advance(1)
    expect(t.voice.hint()).toBeUndefined()
    expect(t.pushed.at(-1)).toBeUndefined()
  })
  it('提示时长可以改；新的提示顶掉旧的、重新计时', () => {
    const t = setup({ pm: { hintSec: 2 } })
    t.state.explain = undefined
    t.say('播一下上脚')
    expect(t.voice.hint()!.text).toBe('现在没在讲解商品，没有上脚效果的素材')
    const first = t.voice.hint()!.id
    t.timers.advance(1500)
    t.say('播一下细节')
    expect(t.voice.hint()!.id).not.toBe(first)
    t.timers.advance(1500)
    expect(t.voice.hint()).toBeDefined()
    t.timers.advance(500)
    expect(t.voice.hint()).toBeUndefined()
  })
  it('产品信息表里对不上：“没有相关素材”', () => {
    const t = setup()
    t.state.explain = { cartIndex: 5, title: '别的商品' }
    t.say('播一下上脚')
    expect(t.voice.hint()!.text).toBe('5 号链接没有上脚效果的素材')
    expect(t.logs[0]!.detail).toContain('产品信息表里没有这个商品')
  })
  it('暂停中：只记日志、不提示', () => {
    const t = setup()
    t.state.paused = true
    t.c.onEngineMode('paused')
    t.say('播一下整体')
    expect(t.voice.hint()).toBeUndefined()
    expect(t.logs[0]!.detail).toContain('已暂停')
  })
})

describe('货号素材：护栏（和素材共用）', () => {
  it('冷却：同一货号同一类 20 秒内不重复；换一类不受影响', () => {
    const t = setup()
    t.say('播一下上脚')
    t.startLast(1000)
    t.endLast()
    t.timers.advance(5000)
    t.say('播一下上脚')
    expect(t.player.plays).toHaveLength(1)
    expect(t.logs.at(-1)!.detail).toContain('冷却中')
    t.say('播一下细节')
    expect(t.player.plays).toHaveLength(2)
    t.startLast(1000)
    t.endLast()
    t.timers.advance(15_000)
    t.say('播一下上脚')
    expect(t.player.plays).toHaveLength(3)
  })
  it('暂停（一键接管中）语音不触发', () => {
    const t = setup()
    t.state.paused = true
    t.c.onEngineMode('paused')
    t.say('播一下上脚')
    expect(t.player.plays).toHaveLength(0)
    expect(t.logs[0]!.detail).toContain('已暂停')
  })
  it('防回声：正在播、以及播完 2 秒内说的不触发', () => {
    const t = setup()
    t.say('播一下上脚')
    t.startLast(3000)
    t.say('播一下细节')
    expect(t.player.plays).toHaveLength(1)
    t.endLast()
    t.timers.advance(1000)
    t.say('播一下细节')
    expect(t.player.plays).toHaveLength(1)
    t.timers.advance(1500)
    t.say('播一下细节')
    expect(t.player.plays).toHaveLength(2)
  })
  it('停止口令马上停，记“中途停止”', () => {
    const t = setup()
    t.say('播一下上脚')
    t.startLast(10_000)
    t.say('好了我回来了')
    expect(t.player.stops).toHaveLength(1)
    expect(t.logs.at(-1)).toMatchObject({ status: 'cancelled', product: { code: 'ABC123' } })
  })
  it('一键接管马上停', () => {
    const t = setup()
    t.say('播一下上脚')
    t.startLast(10_000)
    t.state.paused = true
    t.c.onEngineMode('paused')
    expect(t.player.stops).toHaveLength(1)
    expect(t.logs.at(-1)!.detail).toContain('一键接管')
  })
  it('同一时间只播一条：正在播素材时货号口令不触发', () => {
    const t = setup()
    t.say('帮她备注加急')
    t.startLast(5000)
    t.say('播一下上脚')
    expect(t.player.plays).toHaveLength(1)
  })
})

describe('货号素材：经过模型判断（CLAUDE.md 第 28 条）', () => {
  const allow = async (): Promise<MediaJudgeOutcome> => ({ ok: true, play: true, why: '要播', ms: 100 })

  it.each([
    { cartIndex: 4, title: '男款跑鞋' },
    { cartIndex: 3, title: '男款跑鞋', productId: '换了链接' },
    { cartIndex: 3, title: '另一双鞋' },
    undefined
  ])('等判断时换了商品或结束讲解（%j），不播放原文件也不轮播', async (explain) => {
    const t = setup({ judge: allow })
    t.say('播一下上脚')
    t.state.explain = explain
    await Promise.resolve()
    expect(t.player.plays).toEqual([])
    expect(t.logs.at(-1)).toMatchObject({ status: 'cancelled', judgeCancelled: true })
    t.state.explain = { cartIndex: 3, title: '男款跑鞋' }
    t.say('播一下上脚')
    await Promise.resolve()
    expect(t.player.plays[0]!.url).toContain(encodeURIComponent('ABC123/上脚1.mp4'))
  })
  it.each(['超时', '异常'])('复核%s按规则回退也要重新核对商品，OBS 同样不能切错', async (reason) => {
    const t = setup({
      pm: { playMode: 'obs', obs: { scene: '货号素材', mediaInput: '素材' } },
      judge: async () => {
        if (reason === '异常') throw new Error('模拟异常')
        return { ok: false, kind: 'timeout', error: '超时', ms: 1500 }
      }
    })
    t.say('播一下上脚')
    t.state.explain = undefined
    await Promise.resolve()
    expect(t.player.plays).toEqual([])
    expect(t.logs.at(-1)?.judgeCancelled).toBe(true)
  })
  it('等模型时说停止，整句最终转写里还有货号口令也不会重新触发', async () => {
    const t = setup({ judge: allow })
    t.say('播一下上脚')
    t.say('我回来了', false)
    t.say('我回来了播一下上脚')
    await Promise.resolve()
    expect(t.asked()).toBe(1)
    expect(t.player.plays).toEqual([])
    expect(t.logs.at(-1)?.judgeCancelled).toBe(true)
  })
  it('等模型时关闭货号素材，判断通过也不播', async () => {
    const t = setup({ judge: allow })
    t.say('播一下上脚')
    t.pm.enabled = false
    await Promise.resolve()
    expect(t.player.plays).toEqual([])
    expect(t.logs.at(-1)?.judgeCancelled).toBe(true)
  })
  it('开着判断时先问模型：说要播才播，判断日志带 mediaJudge；模型说不播就不播、也不换下一个文件', async () => {
    let answer = true
    const t = setup({ judge: async () => ({ ok: true, play: answer, ms: 120, why: '主播要展示' }) })
    t.say('播一下上脚效果视频')
    expect(t.player.plays).toHaveLength(0)
    expect(t.c.getStatus().judging).toMatchObject({ name: '3 号链接 · 上脚效果' })
    await Promise.resolve()
    await Promise.resolve()
    expect(t.asked()).toBe(1)
    expect(t.player.plays).toHaveLength(1)
    const judgeLog = t.logs.find((l) => l.judge)!
    expect(toLogInput(judgeLog).mediaJudge).toBe('play')
    t.startLast(1000)
    t.endLast()
    t.timers.advance(30_000)
    answer = false
    t.say('播一下上脚效果视频')
    await Promise.resolve()
    await Promise.resolve()
    expect(t.player.plays).toHaveLength(1)
    expect(toLogInput(t.logs.at(-1)!).mediaJudge).toBe('skip')
    // 下一次说要播时，播的是第 2 个文件（不播的那次没换）
    answer = true
    t.timers.advance(30_000)
    t.say('播一下上脚效果视频')
    await Promise.resolve()
    await Promise.resolve()
    expect(t.player.plays.at(-1)!.url).toContain(encodeURIComponent('ABC123/上脚2.mp4'))
  })
  it('等模型时一键接管：不播，记成 cancelled 判断', async () => {
    let resolve: (o: MediaJudgeOutcome) => void = () => undefined
    const t = setup({ judge: () => new Promise((r) => (resolve = r)) })
    t.say('播一下上脚效果视频')
    t.state.paused = true
    t.c.onEngineMode('paused')
    resolve({ ok: true, play: true, why: '要播', ms: 10 })
    await Promise.resolve()
    expect(t.player.plays).toHaveLength(0)
    expect(toLogInput(t.logs.at(-1)!).mediaJudge).toBe('cancelled')
  })
})
