/** 货号素材接进播放调度（假时钟、假播放窗口）：播、轮播、没素材时的提示和自动消失、冷却、暂停、防回声、停止口令、一键接管、兜底查询 */
import { describe, expect, it } from 'vitest'
import { createMediaController, type MediaLogEntry, type ProductCuePort } from '../controller'
import { toLogInput } from '../log'
import { cue, fakePlayer, fakeTimers, settingsWith } from '../testkit'
import type { MediaCueSettings } from '../types'
import type { ProductMediaFile, ProductMediaIndex } from './mediaIndex'
import { resolveProductMedia, type ExplainInfo, type ProductResolution } from './resolver'
import { defaultProductMediaSettings, type ProductInfoEntry, type ProductMediaSettings } from './types'

const file = (rel: string): ProductMediaFile => ({ path: `/素材/${rel}`, rel, kind: rel.endsWith('.mp3') ? 'audio' : 'video', token: `pm-${encodeURIComponent(rel)}` })
const index = (tops: Record<string, string[]>): ProductMediaIndex => {
  const entries = Object.entries(tops).map(([norm, rels]) => ({ norm: norm.toLowerCase(), files: rels.map(file) }))
  return { root: '/素材', at: 1, entries, files: 0, codes: 0, truncated: false, byToken: new Map() }
}

function setup(opts: { pm?: Partial<ProductMediaSettings>; settings?: Partial<MediaCueSettings>; asyncResolve?: () => Promise<ProductResolution> } = {}) {
  const timers = fakeTimers()
  const player = fakePlayer()
  const logs: MediaLogEntry[] = []
  const alerts: string[] = []
  const pm: ProductMediaSettings = { ...defaultProductMediaSettings(), enabled: true, folder: '/素材', ...opts.pm }
  const settings: MediaCueSettings = { ...settingsWith([cue({ id: 'jiaji', name: '已备注加急', triggers: ['备注加急'] })]), productMedia: pm, ...opts.settings }
  const state = { paused: false, explain: { cartIndex: 3, productId: '1001' } as ExplainInfo | undefined }
  const table = new Map<string, ProductInfoEntry>([['1001', { productId: '1001', spu: 'ABC123', skus: ['ABC123-BLK'] }]])
  let idx = index({ ABC123: ['ABC123/上脚1.mp4', 'ABC123/上脚2.mp4', 'ABC123/细节.mp4'] })
  const port: ProductCuePort = {
    resolve: (type) => (opts.asyncResolve ? opts.asyncResolve() : resolveProductMedia({ explain: state.explain, table, index: idx, settings: pm }, type)),
    urlFor: (f) => `http://127.0.0.1:1/t/${f.token}`
  }
  const c = createMediaController({
    getSettings: () => settings,
    isPaused: () => state.paused,
    player,
    resolveFile: (n) => `/media/${n}`,
    urlFor: (n) => `http://127.0.0.1:1/t/${n}`,
    log: (e) => logs.push(e),
    alert: (m) => alerts.push(m),
    tts: () => ({ available: true }),
    timers,
    product: port
  })
  c.onEngineMode('running')
  let sid = 0
  const say = (text: string, isFinal = true) => c.pushAsr({ sentenceId: `s${isFinal ? ++sid : sid + 1}`, text, isFinal, at: timers.now() })
  const startLast = (durationMs?: number) => c.onPlayerReport({ type: 'started', playId: player.plays.at(-1)!.playId, ...(durationMs !== undefined ? { durationMs } : {}) })
  const endLast = () => c.onPlayerReport({ type: 'ended', playId: player.plays.at(-1)!.playId })
  return { c, timers, player, logs, alerts, state, pm, settings, say, startLast, endLast, setIndex: (i: ProductMediaIndex) => (idx = i) }
}

describe('货号素材：播', () => {
  it('“给大家看一下上脚效果”播现在讲解商品的上脚效果，地址走本机素材服务；日志写明哪号链接、商品 ID、货号、文件、哪句话', () => {
    const t = setup()
    t.say('给大家看一下这双鞋的上脚效果')
    expect(t.player.plays).toHaveLength(1)
    expect(t.player.plays[0]).toMatchObject({ kind: 'video', url: `http://127.0.0.1:1/t/pm-${encodeURIComponent('ABC123/上脚1.mp4')}`, name: '3 号链接 · 上脚效果', volume: 1 })
    t.startLast(5000)
    t.endLast()
    expect(t.logs).toHaveLength(1)
    expect(t.logs[0]).toMatchObject({ status: 'succeeded', product: { cartIndex: 3, productId: '1001', code: 'ABC123', file: 'ABC123/上脚1.mp4', type: '上脚效果' } })
    const entry = toLogInput(t.logs[0]!)
    expect(entry.summary).toContain('播放货号素材“3 号链接 · 上脚效果”')
    expect(entry.summary).toContain('给大家看一下这双鞋的上脚效果')
    expect(entry.detail).toContain('商品 ID 1001')
    expect(entry.detail).toContain('货号 ABC123')
    expect(entry.detail).toContain('文件 ABC123/上脚1.mp4')
    expect(entry).toMatchObject({ productId: '1001', cartIndex: 3 })
    expect(t.alerts).toEqual([])
  })
  it('同一类有多个文件按文件名顺序轮着播（过了冷却）', () => {
    const t = setup({ pm: { cooldownSec: 3 } })
    const order: string[] = []
    for (let i = 0; i < 3; i++) {
      t.say('看一下上脚')
      t.startLast(1000)
      t.endLast()
      order.push(t.logs.at(-1)!.product!.file!)
      t.timers.advance(5000)
    }
    expect(order).toEqual(['ABC123/上脚1.mp4', 'ABC123/上脚2.mp4', 'ABC123/上脚1.mp4'])
  })
  it('只说动作词：播文件名排第一的', () => {
    const t = setup()
    t.say('给大家看一下这双鞋')
    expect(t.logs).toHaveLength(0)
    expect(t.player.plays[0]!.name).toBe('3 号链接')
    t.startLast(1)
    t.endLast()
    expect(t.logs[0]!.product!.file).toBe('ABC123/上脚1.mp4')
  })
  it('普通素材的触发词优先，同一句话不再播货号素材', () => {
    const t = setup({ pm: { actionWords: ['备注'] } })
    t.say('看一下上脚，帮她备注加急')
    expect(t.player.plays).toHaveLength(1)
    expect(t.player.plays[0]!.cueId).toBe('jiaji')
  })
  it('说了类型的中间结果连续两次就提前播', () => {
    const t = setup()
    t.say('给大家看一下上脚', false)
    t.say('给大家看一下上脚效果', false)
    expect(t.player.plays).toHaveLength(1)
  })
  it('拿不到时长时按设置的最长秒数算播完', () => {
    const t = setup({ pm: { maxPlaySec: 30 } })
    t.say('看一下上脚')
    t.startLast()
    t.timers.advance(29_000)
    expect(t.c.getStatus().playing).toBeDefined()
    t.timers.advance(1_000)
    expect(t.c.getStatus().playing).toBeUndefined()
    expect(t.logs.at(-1)!.status).toBe('succeeded')
  })
  it('总开关关着、语音触发总开关关着：不认', () => {
    const t = setup({ pm: { enabled: false } })
    t.say('看一下上脚')
    expect(t.player.plays).toHaveLength(0)
    const t2 = setup({ settings: { voiceTrigger: false } })
    t2.say('看一下上脚')
    expect(t2.player.plays).toHaveLength(0)
    expect(t2.c.getStatus().productHint).toBeUndefined()
  })
})

describe('货号素材：没有素材时', () => {
  it('不播；状态里放一条提示，默认 5 秒后自动消失；记一条日志；不告警', () => {
    const t = setup()
    t.say('给大家看一下整体的效果')
    expect(t.player.plays).toHaveLength(0)
    const h = t.c.getStatus().productHint!
    expect(h).toMatchObject({ text: '3 号链接（ABC123）没有整体的素材', reason: 'noMedia' })
    expect(h.until - h.at).toBe(5000)
    expect(t.logs).toHaveLength(1)
    expect(t.logs[0]).toMatchObject({ status: 'blocked', product: { cartIndex: 3, productId: '1001', code: 'ABC123', type: '整体' } })
    expect(t.alerts).toEqual([])
    t.timers.advance(4999)
    expect(t.c.getStatus().productHint).toBeDefined()
    t.timers.advance(1)
    expect(t.c.getStatus().productHint).toBeUndefined()
  })
  it('提示时长可以改；新的提示顶掉旧的、重新计时；提示变化时推状态', () => {
    const t = setup({ pm: { hintSec: 2 } })
    const pushed: Array<string | undefined> = []
    t.state.explain = undefined
    // 换一个带 onStatus 的调度看推送
    const c = createMediaController({
      getSettings: () => t.settings,
      isPaused: () => false,
      player: t.player,
      resolveFile: () => null,
      urlFor: (n) => n,
      log: () => undefined,
      alert: () => undefined,
      tts: () => ({ available: true }),
      timers: t.timers,
      product: { resolve: (type) => resolveProductMedia({ explain: undefined, table: undefined, index: undefined, settings: t.pm }, type), urlFor: () => '' },
      onStatus: (s) => pushed.push(s.productHint?.text)
    })
    c.onEngineMode('running')
    c.pushAsr({ sentenceId: 'a', text: '看一下上脚', isFinal: true, at: 0 })
    expect(pushed.at(-1)).toBe('现在没在讲解商品，没有可播的素材')
    const first = c.getStatus().productHint!.id
    t.timers.advance(1500)
    c.pushAsr({ sentenceId: 'b', text: '看一下细节', isFinal: true, at: 0 })
    expect(c.getStatus().productHint!.id).not.toBe(first)
    t.timers.advance(1500)
    expect(c.getStatus().productHint).toBeDefined()
    t.timers.advance(500)
    expect(c.getStatus().productHint).toBeUndefined()
    expect(pushed.at(-1)).toBeUndefined()
  })
  it('没在讲解、读不到商品 ID、表里没有：各有一句人话', () => {
    const t = setup()
    t.state.explain = undefined
    t.say('看一下上脚')
    expect(t.c.getStatus().productHint!.text).toBe('现在没在讲解商品，没有可播的素材')
    t.state.explain = { cartIndex: 5 }
    t.say('看一下上脚')
    expect(t.c.getStatus().productHint!.text).toBe('5 号链接读不到商品 ID，找不到素材')
    t.state.explain = { cartIndex: 5, productId: '999' }
    t.say('看一下上脚')
    expect(t.c.getStatus().productHint!.text).toBe('5 号链接在产品信息表里查不到，没有素材')
  })
})

describe('货号素材：护栏', () => {
  it('冷却：同一货号同一类 20 秒内不重复；换一类不受影响', () => {
    const t = setup()
    t.say('看一下上脚')
    t.startLast(1000)
    t.endLast()
    t.timers.advance(5000)
    t.say('看一下上脚')
    expect(t.player.plays).toHaveLength(1)
    expect(t.logs.at(-1)).toMatchObject({ status: 'blocked' })
    expect(t.logs.at(-1)!.detail).toContain('冷却中')
    t.say('看一下细节')
    expect(t.player.plays).toHaveLength(2)
    t.startLast(1000)
    t.endLast()
    t.timers.advance(15_000)
    t.say('看一下上脚')
    expect(t.player.plays).toHaveLength(3)
  })
  it('暂停（一键接管中）语音不触发，只记日志、不提示', () => {
    const t = setup()
    t.state.paused = true
    t.c.onEngineMode('paused')
    t.say('看一下上脚')
    expect(t.player.plays).toHaveLength(0)
    expect(t.logs[0]!.detail).toContain('已暂停')
    expect(t.c.getStatus().productHint).toBeUndefined()
  })
  it('防回声：正在播、以及播完 2 秒内说的不触发', () => {
    const t = setup()
    t.say('看一下上脚')
    t.startLast(3000)
    t.say('看一下细节')
    expect(t.player.plays).toHaveLength(1)
    t.endLast()
    t.timers.advance(1000)
    t.say('看一下细节')
    expect(t.player.plays).toHaveLength(1)
    t.timers.advance(1500)
    t.say('看一下细节')
    expect(t.player.plays).toHaveLength(2)
  })
  it('正在播货号素材时说停止口令就停，记“中途停止”', () => {
    const t = setup()
    t.say('看一下上脚')
    t.startLast(10_000)
    t.say('好了我回来了')
    expect(t.player.stops).toHaveLength(1)
    expect(t.c.getStatus().playing).toBeUndefined()
    expect(t.logs.at(-1)).toMatchObject({ status: 'cancelled', product: { code: 'ABC123' } })
  })
  it('一键接管马上停', () => {
    const t = setup()
    t.say('看一下上脚')
    t.startLast(10_000)
    t.state.paused = true
    t.c.onEngineMode('paused')
    expect(t.player.stops).toHaveLength(1)
    expect(t.logs.at(-1)!.detail).toContain('一键接管')
  })
  it('同一时间只播一条：正在播普通素材时货号口令不触发', () => {
    const t = setup()
    t.say('帮她备注加急')
    t.startLast(5000)
    t.say('看一下上脚')
    expect(t.player.plays).toHaveLength(1)
  })
  it('OBS 方式：指令里带场景、媒体源、要换的文件和最长秒数，不带播放地址', () => {
    const t = setup({ pm: { playMode: 'obs', obs: { scene: '货号素材', mediaInput: '货号视频' }, maxPlaySec: 40 } })
    t.say('看一下上脚')
    expect(t.player.plays[0]).toMatchObject({ url: '', obs: { scene: '货号素材', mediaInput: '货号视频', durationSec: 40, localFile: '/素材/ABC123/上脚1.mp4' } })
  })
})

describe('货号素材：兜底查询（异步）', () => {
  it('查回来再播；查的期间暂停了或者开始播别的就作废', async () => {
    let resolveNow: (r: ProductResolution) => void = () => undefined
    const ok: ProductResolution = { ok: true, cartIndex: 3, productId: '9', code: 'ZZ', codeKind: 'spu', files: [file('ZZ/上脚.mp4')], entry: { productId: '9', spu: 'ZZ', skus: [] } }
    const t = setup({ asyncResolve: () => new Promise((r) => (resolveNow = r)) })
    t.say('看一下上脚')
    expect(t.player.plays).toHaveLength(0)
    resolveNow(ok)
    await Promise.resolve()
    expect(t.player.plays).toHaveLength(1)
    t.startLast(1000)
    t.endLast()
    t.timers.advance(30_000)
    t.say('看一下细节')
    t.state.paused = true
    resolveNow(ok)
    await Promise.resolve()
    expect(t.player.plays).toHaveLength(1)
    expect(t.logs.at(-1)!.detail).toContain('暂停')
  })
})
