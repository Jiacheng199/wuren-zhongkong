import { describe, expect, it, vi } from 'vitest'
import type { WzkApi } from '@shared/ipc'
import type { SessionConfig, TimelineRule } from '@shared/types'
import { DEFAULT_LIMITS } from '@shared/types'
import { createLiveActions, demoMedia, demoModeConfig } from './source'
import { runningDetail, statusTiles, type ModeConfig, type StatusTile, type TileInput } from './tiles'

type Levels = SessionConfig['levels']
const HINT: Levels = { F1: 'hint', F2: 'hint', F3: 'hint' }
const tiles = (patch: Partial<TileInput> = {}): StatusTile[] => statusTiles({ levels: HINT, config: { levels: HINT }, media: null, ...patch })
const find = (list: StatusTile[], key: StatusTile['key']): StatusTile | undefined => list.find((t) => t.key === key)
const explain = (F2: Levels['F2'], config: ModeConfig = {}, rest: Partial<TileInput> = {}): StatusTile => find(tiles({ levels: { ...HINT, F2 }, config, ...rest }), 'explain')!
const limits = (autoCountdownSec: number): SessionConfig['limits'] => ({ ...DEFAULT_LIMITS, autoCountdownSec })
const rule = (kind: TimelineRule['action']['kind'], enabled = true): TimelineRule => ({ id: kind, name: kind, enabled, trigger: { type: 'atMinute', minute: 5 }, action: { kind } })

describe('讲解这一格：真实的方式', () => {
  it('提示、确认、已关闭', () => {
    expect(explain('hint')).toMatchObject({ value: '提示', tone: 'info', auto: false, section: 'explain' })
    expect(explain('confirm')).toMatchObject({ value: '确认', tone: 'ok', auto: false })
    expect(explain('off')).toMatchObject({ value: '已关闭', tone: 'muted', auto: false })
  })

  it('直接讲只在确认这一档起作用；提示、已关闭时开关开着也不算', () => {
    const on = { voiceDirectExplain: { enabled: true } }
    expect(explain('confirm', on)).toMatchObject({ value: '直接讲', tone: 'warn', auto: true })
    expect(explain('hint', on).value).toBe('提示')
    expect(explain('off', on).value).toBe('已关闭')
  })

  it('直接讲连续没成功、本场退回：写“已改回确认”，不再算自己执行', () => {
    const list = tiles({ levels: { ...HINT, F2: 'confirm' }, config: { voiceDirectExplain: { enabled: true } }, degraded: { directExplain: true } })
    expect(find(list, 'explain')).toMatchObject({ value: '已改回确认', tone: 'warn', auto: false })
    expect(runningDetail(list, false)).toBe('要执行的动作都会先等你确认')
    // 没开直接讲时，这个标记不影响
    expect(explain('confirm', {}, { degraded: { directExplain: true } }).value).toBe('确认')
  })

  it('自动：写出倒数几秒；0 秒写明不倒数；配置取不到按默认 3 秒', () => {
    expect(explain('auto', { limits: limits(2) })).toMatchObject({ value: '倒数 2 秒自动', auto: true })
    expect(explain('auto', { limits: limits(0) }).value).toBe('直接自动执行')
    expect(explain('auto').value).toBe('倒数 3 秒自动')
  })

  it('持续讲解开着看得出；提示、已关闭时它不工作，不写', () => {
    const on = { keepExplain: { enabled: true, intervalSec: 30 } }
    expect(explain('confirm', on).note).toBe('持续讲解')
    expect(explain('auto', on).note).toBe('持续讲解')
    expect(explain('hint', on).note).toBeUndefined()
    expect(explain('off', on).note).toBeUndefined()
    expect(explain('confirm').note).toBeUndefined()
    // 恢复后还在等着接上
    expect(explain('confirm', on, { keepWaiting: { reason: 'rowAway', cartIndex: 3 } })).toMatchObject({ note: '等着续弹', title: expect.stringContaining('还没接上持续讲解') })
    // 配置取不到，但引擎正在持续讲解
    expect(statusTiles({ levels: { ...HINT, F2: 'confirm' }, keepExplain: { cartIndex: 3, since: 0, count: 0 }, config: null, media: null })[0]?.note).toBe('持续讲解')
  })
})

describe('评论回复、播素材：开着才有一格', () => {
  const reply = (enabled: boolean, level: 'confirm' | 'auto'): ModeConfig => ({ levels: HINT, commentReply: { enabled, level, minIntervalSec: 30, maxPerSession: 60 } })
  it('连续没发出去：停用时写“已停用”；恢复后这一场写“已改回确认”', () => {
    const on = reply(true, 'auto')
    expect(find(tiles({ config: on, degraded: { reply: true, replyAuto: true } }), 'comments')).toMatchObject({ value: '已停用', auto: false })
    expect(find(tiles({ config: on, degraded: { replyAuto: true } }), 'comments')).toMatchObject({ value: '已改回确认', auto: false })
    expect(find(tiles({ config: reply(true, 'confirm'), degraded: { replyAuto: true } }), 'comments')!.value).toBe('确认后发')
  })


  it('评论回复', () => {
    expect(find(tiles({ config: reply(false, 'auto') }), 'comments')).toBeUndefined()
    expect(find(tiles({ config: reply(true, 'confirm') }), 'comments')).toMatchObject({ value: '确认后发', auto: false, section: 'comments' })
    expect(find(tiles({ config: reply(true, 'auto') }), 'comments')).toMatchObject({ value: '倒数 3 秒自动发', tone: 'warn', auto: true })
    expect(find(tiles({ config: { ...reply(true, 'auto'), limits: limits(0) } }), 'comments')?.value).toBe('直接自动发')
  })

  it('正在问模型：只换字，别的不变，布局不跳', () => {
    const { settings } = demoMedia('')
    const config = { levels: HINT, voiceIntentModel: { enabled: false, media: true } }
    const before = tiles({ media: settings, config })
    const during = tiles({ media: settings, config, judging: { name: '开场音效' } })
    expect(find(during, 'media')?.value).toBe('正在判断')
    expect(during.map((t) => ({ ...t, value: '' }))).toEqual(before.map((t) => ({ ...t, value: '' })))
  })

  it('播素材：语音触发开着、有启用的素材才显示；模型判断开着写出来', () => {
    const { settings } = demoMedia('')
    expect(find(tiles({ media: settings }), 'media')).toMatchObject({ value: '听到就播', note: '2 条', section: 'media', auto: true })
    expect(find(tiles({ media: { ...settings!, voiceTrigger: false } }), 'media')).toBeUndefined()
    expect(find(tiles({ media: demoMedia('?modes=off').settings }), 'media')).toBeUndefined()
    expect(find(tiles({ media: settings, config: { levels: HINT, voiceIntentModel: { enabled: false, media: true } } }), 'media')?.value).toBe('判断后播')
  })
})

describe('改价、福袋和券：没用到不占位置', () => {
  const keys = (input: Partial<TileInput>): string[] => tiles(input).map((t) => t.key)

  it('只提示、脚本没用到：不显示；停用的规则不算用到', () => {
    expect(keys({})).toEqual(['explain'])
    expect(keys({ config: { levels: HINT, timeline: [rule('flashStart', false), rule('prompterNotice')] } })).toEqual(['explain'])
    expect(keys({ config: null })).toEqual(['explain'])
  })

  it('启用的脚本用到了：显示“提示”', () => {
    expect(keys({ config: { levels: HINT, timeline: [rule('flashEnd')] } })).toEqual(['explain', 'price'])
    expect(keys({ config: { levels: HINT, timeline: [rule('grantLuckyBag')] } })).toEqual(['explain', 'grant'])
    expect(keys({ config: { levels: HINT, timeline: [rule('grantCoupon')] } })).toEqual(['explain', 'grant'])
  })

  it('选了确认或自动：显示；固定倒数 3 秒，不跟讲解的倒数设置', () => {
    const list = tiles({ levels: { F1: 'confirm', F2: 'hint', F3: 'auto' }, config: { limits: limits(0) } })
    expect(find(list, 'price')).toMatchObject({ value: '确认', section: 'script' })
    expect(find(list, 'grant')).toMatchObject({ value: '倒数 3 秒自动', auto: true })
  })

  it('被自检关掉：原来只是提示、没用到的不显示；选过别的、用到了、配置取不到的显示“已关闭”', () => {
    const off: Levels = { F1: 'off', F2: 'off', F3: 'off' }
    expect(keys({ levels: off })).toEqual(['explain'])
    expect(keys({ levels: off, config: { levels: { F1: 'confirm', F2: 'confirm', F3: 'hint' } } })).toEqual(['explain', 'price'])
    expect(keys({ levels: off, config: { levels: HINT, timeline: [rule('grantCoupon')] } })).toEqual(['explain', 'grant'])
    const unknown = tiles({ levels: off, config: null })
    expect(unknown.map((t) => t.value)).toEqual(['已关闭', '已关闭', '已关闭'])
  })
})

describe('运行中那一行小字', () => {
  const full = tiles({ levels: { ...HINT, F2: 'confirm' }, config: demoModeConfig(''), media: demoMedia('').settings })

  it('写出哪些会自己执行', () => {
    expect(runningDetail(full, false)).toBe('会自己执行：讲解、持续讲解、评论回复、播素材')
  })

  it('讲解要确认、但持续讲解开着：持续讲解也写出来', () => {
    expect(runningDetail([explain('confirm', { keepExplain: { enabled: true, intervalSec: 30 } })], false)).toBe('会自己执行：持续讲解')
  })

  it('都要确认、都只提示', () => {
    expect(runningDetail([explain('confirm')], false)).toBe('要执行的动作都会先等你确认')
    expect(runningDetail([explain('hint')], false)).toBe('只提示，不会自己操作')
  })

  it('只读：页面上的都不会执行，不能写成会自己执行；播素材不碰页面，照写', () => {
    expect(runningDetail(full, true)).toBe('会自己执行：播素材')
    expect(runningDetail([explain('auto')], true)).toBe('只读模式，软件不会在百应页面上操作')
  })
})

describe('打开开播配置对应的页', () => {
  it('把页传给 window.wzk.openWindow', () => {
    const api = { openWindow: vi.fn().mockResolvedValue(undefined) } as unknown as WzkApi
    createLiveActions(() => api).openWindow('config', 'media')
    expect(api.openWindow).toHaveBeenCalledWith('config', 'media')
    createLiveActions(() => api).openWindow('config', 'ai', 'intentModel')
    expect(api.openWindow).toHaveBeenLastCalledWith('config', 'ai', 'intentModel')
  })
})
