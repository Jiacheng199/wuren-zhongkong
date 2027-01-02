import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PRODUCT_COLLECT_FIELDS, DEFAULT_PROMPTER_PRODUCT_RANK } from '@shared/productMetrics'
import { DEFAULT_PROMPTER_PRESETS, PROMPTER_MESSAGE_MAX, PROMPTER_PRESETS_MAX } from '@shared/prompterMessage'
import { DEFAULT_PROMPTER_SCREEN, OBS_PICTURE_FPS, OBS_SOURCE_NAME_MAX } from '@shared/prompterScreen'
import type { SessionConfig } from '@shared/types'
import { defaultConfig, sanitizeConfig } from './sanitize'
import { createFileConfigStore, type ImportReport } from './store'

const fixtures = join(__dirname, 'fixtures')
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wzk-config-'))
})

describe('sanitizeConfig', () => {
  it('点击间隔不得低于 1000 毫秒，改价确认比例不得高于 0.5', () => {
    const { config, problems } = sanitizeConfig({ limits: { minClickIntervalMs: 200, priceChangeConfirmRatio: 0.9, manualPrioritySec: 3 } })
    expect(config.limits.minClickIntervalMs).toBe(1000)
    expect(config.limits.priceChangeConfirmRatio).toBe(0.5)
    expect(config.limits.manualPrioritySec).toBe(10)
    expect(problems).toHaveLength(3)
  })

  it('自动档默认降成确认档，允许时保留', () => {
    expect(sanitizeConfig({ levels: { F1: 'auto', F2: 'confirm', F3: 'bogus' } }).config.levels).toEqual({ F1: 'confirm', F2: 'confirm', F3: 'hint' })
    expect(sanitizeConfig({ levels: { F1: 'auto' } }, { allowAuto: true }).config.levels.F1).toBe('auto')
  })

  it('停止口令不能清空', () => {
    const { config } = sanitizeConfig({ voice: { explainVerbs: ['讲解', '讲解', ' '], stopWords: [] } })
    expect(config.voice).toEqual({ explainVerbs: ['讲解'], stopWords: ['停一下'] })
  })

  it('丢掉格式不对的商品和规则，保留好的', () => {
    const { config, problems } = sanitizeConfig({
      products: [{ id: 'a', cartIndex: 1, title: '鞋', aliases: ['白鞋', 3] }, { id: '', cartIndex: 2, title: 'x' }, 'junk'],
      timeline: [
        { id: 'r1', name: '整点福袋', enabled: true, trigger: { type: 'everyMinutes', minutes: 10 }, action: { kind: 'grantLuckyBag', targetName: '福袋A' } },
        { id: 'r2', trigger: { type: 'everyMinutes', minutes: 0 }, action: { kind: 'grantLuckyBag' } },
        { id: 'r3', trigger: { type: 'atMinute', minute: 5 }, action: { kind: 'deleteProduct' } },
        { id: 'r1', trigger: { type: 'atMinute', minute: 5 }, action: { kind: 'prompterNotice' } }
      ]
    })
    expect(config.products).toEqual([{ id: 'a', cartIndex: 1, title: '鞋', aliases: ['白鞋'] }])
    expect(config.timeline.map((r) => r.id)).toEqual(['r1'])
    expect(problems).toHaveLength(5)
  })

  it('不是对象时用默认配置', () => {
    expect(sanitizeConfig(null).config).toEqual(defaultConfig())
    expect(sanitizeConfig([1, 2]).problems).toHaveLength(1)
  })
})

describe('sanitizeConfig：RD-0081 接管中覆盖手动操作', () => {
  it('缺省为 true，旧配置文件不报错；仅显式 false 时为 false', () => {
    expect(defaultConfig().overrideManualWhileRunning).toBe(true)
    expect(sanitizeConfig({})).toEqual({ config: defaultConfig(), problems: [] })
    expect(sanitizeConfig({ overrideManualWhileRunning: true })).toMatchObject({ config: { overrideManualWhileRunning: true }, problems: [] })
    expect(sanitizeConfig({ overrideManualWhileRunning: false })).toMatchObject({ config: { overrideManualWhileRunning: false }, problems: [] })
  })

  it('非布尔值回退为 true 并给出提示', () => {
    for (const bad of ['false', 0, null, {}]) {
      const r = sanitizeConfig({ overrideManualWhileRunning: bad })
      expect(r.config.overrideManualWhileRunning).toBe(true)
      expect(r.problems).toEqual(['「接管中允许覆盖手动操作」开关格式不对，已改成开启'])
    }
  })
})

describe('sanitizeConfig：RD-0082 提词屏与直播大屏后台采集', () => {
  it('默认补全全部 RD-0082 字段，且不共享 collectFields 对象引用', () => {
    const a = defaultConfig()
    const b = defaultConfig()
    expect(a.prompterProductRank).toEqual(DEFAULT_PROMPTER_PRODUCT_RANK)
    a.prompterProductRank!.collectFields!.gmv = true
    expect(b.prompterProductRank!.collectFields!.gmv).toBe(false)
    expect(DEFAULT_PRODUCT_COLLECT_FIELDS.gmv).toBe(false)
  })

  it('旧版 3 字段配置无损补全默认值且不报无谓错误', () => {
    const res = sanitizeConfig({ prompterProductRank: { enabled: true, topN: 4, highlightSignals: false } })
    expect(res.problems).toEqual([])
    expect(res.config.prompterProductRank).toEqual({
      enabled: true,
      topN: 4,
      highlightSignals: false,
      autoConnect: true,
      sourceVariant: 'talent',
      sortBy: 'clicks5m',
      collectFields: { ...DEFAULT_PRODUCT_COLLECT_FIELDS }
    })
  })

  it('合法 RD-0082 全量字段原样保留', () => {
    const custom = {
      enabled: true,
      topN: 8,
      highlightSignals: false,
      autoConnect: false,
      sourceVariant: 'shop' as const,
      sortBy: 'conversionRate' as const,
      collectFields: {
        clicks5m: true,
        clickRate: false,
        conversionRate: true,
        gmv: true,
        stock: true,
        overview: false
      }
    }
    const res = sanitizeConfig({ prompterProductRank: custom })
    expect(res.problems).toEqual([])
    expect(res.config.prompterProductRank).toEqual(custom)
  })

  it('非法枚举、越界 topN、错误类型都会修正并记录提示', () => {
    const res = sanitizeConfig({
      prompterProductRank: {
        enabled: 'yes',
        topN: 15,
        highlightSignals: 1,
        autoConnect: 'no',
        sourceVariant: 'unknown',
        sortBy: 'profit',
        collectFields: { clicks5m: 'yes', gmv: true }
      }
    })
    expect(res.config.prompterProductRank).toEqual({
      enabled: true,
      topN: 10,
      highlightSignals: true,
      autoConnect: true,
      sourceVariant: 'talent',
      sortBy: 'clicks5m',
      collectFields: { ...DEFAULT_PRODUCT_COLLECT_FIELDS, gmv: true }
    })
    expect(res.problems).toHaveLength(7)
  })

  it('collectFields 全部 6 项均为 false 时修正回默认勾选并温和提示', () => {
    const res = sanitizeConfig({
      prompterProductRank: {
        enabled: true,
        topN: 5,
        highlightSignals: true,
        collectFields: {
          clicks5m: false,
          clickRate: false,
          conversionRate: false,
          gmv: false,
          stock: false,
          overview: false
        }
      }
    })
    expect(res.config.prompterProductRank?.collectFields).toEqual(DEFAULT_PRODUCT_COLLECT_FIELDS)
    expect(res.problems).toEqual(['「大屏采集与展示内容」不能全部关闭，已恢复成默认勾选'])
  })

  it('topN 低于 3 或非整数时夹在 3..10；collectFields 非对象时回退默认', () => {
    const res = sanitizeConfig({
      prompterProductRank: { topN: 2, collectFields: 'all' }
    })
    expect(res.config.prompterProductRank?.topN).toBe(3)
    expect(res.config.prompterProductRank?.collectFields).toEqual(DEFAULT_PRODUCT_COLLECT_FIELDS)
    expect(res.problems).toHaveLength(2)
  })
})

describe('sanitizeConfig：提词屏的下单提示、OBS 画面', () => {
  const ps = (v: unknown) => sanitizeConfig({ prompterScreen: v })
  it('旧配置文件没有这个字段：用默认值，不报问题，也不共用默认值那个对象', () => {
    const r = sanitizeConfig({})
    expect(r.config.prompterScreen).toEqual(DEFAULT_PROMPTER_SCREEN)
    expect(r.problems).toEqual([])
    r.config.prompterScreen!.obs.source = '改过'
    expect(DEFAULT_PROMPTER_SCREEN.obs.source).toBe('')
    expect(ps({ obs: { enabled: true } })).toMatchObject({ config: { prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, obs: { ...DEFAULT_PROMPTER_SCREEN.obs, enabled: true } } }, problems: [] })
  })
  it('旧版关了评论和昵称，升级不报错，保留其他设置', () => {
    const settings = { ...DEFAULT_PROMPTER_SCREEN, productCard: { autoOnSwitch: true, seconds: 9 } }
    const r = ps({ ...settings, liveComments: { enabled: false, showUser: false } })
    expect(r.problems).toEqual([])
    expect(r.config.prompterScreen).toEqual(settings)
  })
  it('正常值原样保留；来源名去掉首尾空白', () => {
    const good = { orderAlert: { enabled: false }, obs: { enabled: true, mode: 'source', source: '动画 A', fps: 8 } }
    expect(ps(good)).toMatchObject({ config: { prompterScreen: good }, problems: [] })
    const r = ps({ ...good, obs: { ...good.obs, source: '  动画 A ' } })
    expect(r.config.prompterScreen!.obs.source).toBe('动画 A')
    expect(r.problems).toEqual([])
  })
  it('格式不对的恢复默认，每一处说一句', () => {
    for (const bad of [null, 'x', 1, []]) {
      const r = ps(bad)
      expect(r.config.prompterScreen).toEqual(DEFAULT_PROMPTER_SCREEN)
      expect(r.problems).toEqual(['「提词屏」的设置格式不对，已恢复成默认'])
    }
    const parts = ps({ orderAlert: true, obs: 'x' })
    expect(parts.config.prompterScreen).toEqual(DEFAULT_PROMPTER_SCREEN)
    expect(parts.problems).toHaveLength(2)
    const inner = ps({ orderAlert: { enabled: 'no' }, obs: { enabled: 'yes', mode: 'window', source: 3, fps: '快' } })
    expect(inner.config.prompterScreen).toEqual(DEFAULT_PROMPTER_SCREEN)
    expect(inner.problems).toHaveLength(5)
    expect(inner.problems).toContain('「提词屏下单提示」开关格式不对，已改成开启')
    expect(inner.problems).toContain('「提词屏 OBS 画面」开关格式不对，已改成关闭')
  })
  it('帧数取整并夹在范围里，改了就说明', () => {
    const { min, max } = OBS_PICTURE_FPS
    for (const [fps, fixed] of [[0, min], [99, max], [7.6, 8], [NaN, OBS_PICTURE_FPS.default]] as const) {
      const r = ps({ obs: { fps } })
      expect(r.config.prompterScreen!.obs.fps).toBe(fixed)
      expect(r.problems).toEqual([`「OBS 画面每秒几帧」${fps} 超出允许范围（${min}–${max} 的整数），已改成 ${fixed}`])
    }
  })
  it('来源名太长就截断并说明', () => {
    const r = ps({ obs: { source: '长'.repeat(OBS_SOURCE_NAME_MAX + 5) } })
    expect(r.config.prompterScreen!.obs.source).toBe('长'.repeat(OBS_SOURCE_NAME_MAX))
    expect(r.problems).toEqual([`「OBS 画面看哪个来源」超过 ${OBS_SOURCE_NAME_MAX} 字，已截掉后面的部分`])
  })
  it('存盘再读回来还是同样的设置', () => {
    const prompterScreen = { orderAlert: { enabled: false }, obs: { enabled: true, mode: 'source' as const, source: '动画', fps: 15 } }
    createFileConfigStore({ dir }).set({ ...defaultConfig(), prompterScreen })
    expect(createFileConfigStore({ dir }).get().prompterScreen).toEqual(prompterScreen)
  })
})

describe('sanitizeConfig：弹商品信息（RD-0103）', () => {
  const card = (productCard: unknown) => {
    const r = sanitizeConfig({ prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, productCard } })
    return { card: r.config.prompterScreen!.productCard, problems: r.problems }
  }
  it('旧配置没有这一项：不报问题也不补；正常的原样留着，存盘再读回来一样', () => {
    expect(card(undefined)).toEqual({ card: undefined, problems: [] })
    const productCard = { seconds: 12, autoOnSwitch: true }
    expect(card(productCard)).toEqual({ card: productCard, problems: [] })
    createFileConfigStore({ dir }).set({ ...defaultConfig(), prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, productCard } })
    expect(createFileConfigStore({ dir }).get().prompterScreen!.productCard).toEqual(productCard)
  })
  it('秒数取整并夹在 3–30 里，格式不对用默认的，都说一句', () => {
    for (const [seconds, fixed] of [[1, 3], [99, 30], [7.6, 8], ['快', 5]] as const) {
      expect(card({ seconds, autoOnSwitch: false })).toEqual({ card: { seconds: fixed, autoOnSwitch: false }, problems: [`「商品信息显示几秒」${seconds} 超出允许范围（3–30 的整数），已改成 ${fixed}`] })
    }
    expect(card('x')).toEqual({ card: { seconds: 5, autoOnSwitch: false }, problems: ['「弹商品信息」格式不对，已恢复成默认'] })
    expect(card({ seconds: 5, autoOnSwitch: 1 })).toEqual({ card: { seconds: 5, autoOnSwitch: false }, problems: ['「换商品时自动弹一次」开关格式不对，已改成关闭'] })
  })
})

describe('sanitizeConfig：中控发给主播的话（RD-0095）', () => {
  const presets = (messages: unknown) => {
    const r = sanitizeConfig({ prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, messages } })
    return { list: r.config.prompterScreen!.messages?.presets, problems: r.problems }
  }
  it('没写过和运营自己删光了是两回事，存盘再读回来都不变', () => {
    const round = (messages?: { presets: [] }) => {
      createFileConfigStore({ dir }).set({ ...defaultConfig(), prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, messages } })
      return createFileConfigStore({ dir }).get().prompterScreen!
    }
    expect(round()).not.toHaveProperty('messages')
    expect(round({ presets: [] }).messages).toEqual({ presets: [] })
    expect(sanitizeConfig({ prompterScreen: { messages: { presets: [] } } })).toMatchObject({ config: { prompterScreen: { messages: { presets: [] } } }, problems: [] })
  })
  it('正常的原样留着：顺序、编号、级别；存盘再读回来一样', () => {
    const messages = { presets: [DEFAULT_PROMPTER_PRESETS[6]!, { id: 'msg-1', text: '😀'.repeat(PROMPTER_MESSAGE_MAX), level: 'normal' as const }] }
    expect(presets(messages)).toEqual({ list: messages.presets, problems: [] })
    createFileConfigStore({ dir }).set({ ...defaultConfig(), prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, messages } })
    expect(createFileConfigStore({ dir }).get().prompterScreen!.messages).toEqual(messages)
  })
  it('格式不对：恢复成自带的，说一句；别的设置不受影响', () => {
    for (const bad of [null, [], 'x', {}, { presets: '语速慢点' }]) {
      expect(presets(bad)).toEqual({ list: undefined, problems: ['「中控发给主播的话」格式不对，已恢复成自带的几条'] })
    }
  })
  it('空的和不成样子的丢掉；不认识的级别当普通；打乱排版的字符去掉', () => {
    const { list, problems } = presets({ presets: [null, 3, { id: 'a', text: ' \n ' }, { id: 'b', text: 5 }, { id: 'c', text: ' 慢一点\n再说\u202e ', level: 'loud' }, { id: 'd', text: '先别讲', level: 'urgent' }] })
    expect(list).toEqual([{ id: 'c', text: '慢一点 再说', level: 'normal' }, { id: 'd', text: '先别讲', level: 'urgent' }])
    expect(problems).toEqual([])
  })
  it('编号没有或重复：换成不重复的', () => {
    const { list } = presets({ presets: [{ text: '一' }, { id: 'a', text: '二' }, { id: 'a', text: '三' }, { id: 'preset-1', text: '四' }, { id: 7, text: '五' }] })
    expect(list!.map((p) => p.text)).toEqual(['一', '二', '三', '四', '五'])
    expect(new Set(list!.map((p) => p.id)).size).toBe(5)
    expect(list![1]!.id).toBe('a')
    expect(presets({ presets: list }).list).toEqual(list)
  })
  it('太长、太多：截掉并说明，按字数算，不把表情切成两半', () => {
    const long = '😀'.repeat(PROMPTER_MESSAGE_MAX + 2)
    const many = presets({ presets: Array.from({ length: PROMPTER_PRESETS_MAX + 2 }, (_, i) => ({ id: `m${i}`, text: i === 0 ? long : `第${i}条` })) })
    expect(many.list).toHaveLength(PROMPTER_PRESETS_MAX)
    expect(many.list![0]!.text).toBe('😀'.repeat(PROMPTER_MESSAGE_MAX))
    expect(many.problems).toEqual([`「中控发给主播的话」有 1 条超过 ${PROMPTER_MESSAGE_MAX} 字，已截掉后面的部分`, `「中控发给主播的话」最多 ${PROMPTER_PRESETS_MAX} 条，多出来的没留`])
  })
})

describe('sanitizeConfig：持续讲解', () => {
  const ke = (v: unknown) => sanitizeConfig(v === 'missing' ? {} : { keepExplain: v })
  it('旧配置文件没有这个字段：默认关闭、60 秒，不报问题', () => {
    expect(ke('missing')).toEqual({ config: defaultConfig(), problems: [] })
    expect(defaultConfig().keepExplain).toEqual({ enabled: false, intervalSec: 60 })
  })
  it('正常值原样保留', () => {
    expect(ke({ enabled: true, intervalSec: 30 })).toMatchObject({ config: { keepExplain: { enabled: true, intervalSec: 30 } }, problems: [] })
    expect(ke({ enabled: true, intervalSec: 10 }).config.keepExplain).toEqual({ enabled: true, intervalSec: 10 })
    expect(ke({ enabled: false, intervalSec: 600 }).config.keepExplain).toEqual({ enabled: false, intervalSec: 600 })
  })
  it('间隔低于 10 秒、高于 600 秒、带小数：夹住并说明', () => {
    for (const [given, fixed] of [
      [3, 10],
      [0, 10],
      [-5, 10],
      [9.4, 10],
      [601, 600],
      [99999, 600],
      [30.6, 31]
    ] as const) {
      const r = ke({ enabled: true, intervalSec: given })
      expect(r.config.keepExplain).toEqual({ enabled: true, intervalSec: fixed })
      expect(r.problems).toEqual([`「持续讲解间隔」${given} 超出允许范围（10–600 秒的整数），已改成 ${fixed}`])
    }
  })
  it('间隔不是数字：用 60 并说明；只填开关时间隔用默认', () => {
    for (const bad of ['30', null, NaN, Infinity, {}]) {
      const r = ke({ enabled: true, intervalSec: bad })
      expect(r.config.keepExplain).toEqual({ enabled: true, intervalSec: 60 })
      expect(r.problems).toHaveLength(1)
    }
    expect(ke({ enabled: true })).toMatchObject({ config: { keepExplain: { enabled: true, intervalSec: 60 } }, problems: [] })
  })
  it('开关格式不对按关闭；整个字段格式不对恢复默认', () => {
    expect(ke({ enabled: 'yes', intervalSec: 20 })).toMatchObject({ config: { keepExplain: { enabled: false, intervalSec: 20 } }, problems: ['「持续讲解」开关格式不对，已改成关闭'] })
    for (const bad of [true, 30, 'on', null, []]) {
      const r = ke(bad)
      expect(r.config.keepExplain).toEqual({ enabled: false, intervalSec: 60 })
      expect(r.problems).toEqual(['「持续讲解」格式不对，已恢复成默认（关闭，间隔 60 秒）'])
    }
  })
  it('存盘再读回来：间隔被夹住后存的是夹住后的值', () => {
    const dir2 = mkdtempSync(join(tmpdir(), 'wzk-ke-'))
    const s = createFileConfigStore({ dir: dir2 })
    s.set({ ...defaultConfig(), keepExplain: { enabled: true, intervalSec: 2 } })
    expect(createFileConfigStore({ dir: dir2 }).get().keepExplain).toEqual({ enabled: true, intervalSec: 10 })
  })
  it('直播脚本里不能有“续弹讲解卡”', () => {
    const r = sanitizeConfig({ timeline: [{ id: 'r', name: '续弹', trigger: { type: 'atMinute', minute: 1 }, action: { kind: 'explainPop' } }] })
    expect(r.config.timeline).toEqual([])
    expect(r.problems).toHaveLength(1)
  })
})

describe('sanitizeConfig：回复评论和标准答案', () => {
  it('旧配置文件没有这个字段：默认关闭、确认档、30 秒、60 条，不报问题', () => {
    expect(sanitizeConfig({})).toEqual({ config: defaultConfig(), problems: [] })
    expect(defaultConfig().commentReply).toEqual({ enabled: false, level: 'confirm', minIntervalSec: 30, maxPerSession: 60, mentionAuthor: false, source: 'answers' })
  })
  it('正常值原样保留', () => {
    const v = { enabled: true, level: 'confirm', minIntervalSec: 45, maxPerSession: 100 }
    expect(sanitizeConfig({ commentReply: v })).toMatchObject({ config: { commentReply: v }, problems: [] })
  })
  it('自动发送：选了就认，不看 allowAuto（第 14 条）；F1–F3 的自动档照旧锁着', () => {
    expect(sanitizeConfig({ commentReply: { enabled: true, level: 'auto' } })).toMatchObject({ config: { commentReply: { enabled: true, level: 'auto' } }, problems: [] })
    expect(sanitizeConfig({ commentReply: { level: 'auto' } }, { allowAuto: false }).config.commentReply!.level).toBe('auto')
    expect(sanitizeConfig({ commentReply: { level: 'fast' } }).problems).toEqual(['「回复评论」怎么发出去填得不对，已改成先确认'])
    expect(sanitizeConfig({ commentReply: { level: 'auto' }, levels: { F1: 'auto', F2: 'auto', F3: 'auto' } }).config.levels).toEqual({ F1: 'confirm', F2: 'confirm', F3: 'confirm' })
  })
  it('听到口令直接讲解：默认关、旧文件没有照常读；只认 true；格式不对按关闭并说明', () => {
    expect(defaultConfig().voiceDirectExplain).toEqual({ enabled: false })
    expect(sanitizeConfig({})).toEqual({ config: defaultConfig(), problems: [] })
    expect(sanitizeConfig({ voiceDirectExplain: { enabled: true } })).toMatchObject({ config: { voiceDirectExplain: { enabled: true } }, problems: [] })
    expect(sanitizeConfig({ voiceDirectExplain: { enabled: false } }).config.voiceDirectExplain).toEqual({ enabled: false })
    expect(sanitizeConfig({ voiceDirectExplain: { enabled: 'yes' } })).toMatchObject({ config: { voiceDirectExplain: { enabled: false } }, problems: ['「听到口令直接讲解」开关格式不对，已改成关闭'] })
    for (const bad of [true, 'on', null, []]) {
      const r = sanitizeConfig({ voiceDirectExplain: bad })
      expect(r.config.voiceDirectExplain).toEqual({ enabled: false })
      expect(r.problems).toEqual(['「听到口令直接讲解」格式不对，已改成关闭'])
    }
  })
  it('口令用模型复核：默认关、旧文件没有照常读；只认 true；格式不对按关闭并说明', () => {
    expect(defaultConfig().voiceIntentModel).toEqual({ enabled: false })
    expect(sanitizeConfig({ voiceIntentModel: { enabled: true } })).toMatchObject({ config: { voiceIntentModel: { enabled: true } }, problems: [] })
    expect(sanitizeConfig({ voiceIntentModel: { enabled: 'yes' } })).toMatchObject({ config: { voiceIntentModel: { enabled: false } }, problems: ['「口令用模型复核」开关格式不对，已改成关闭'] })
    for (const bad of [true, 'on', null, []]) {
      const r = sanitizeConfig({ voiceIntentModel: bad })
      expect(r.config.voiceIntentModel).toEqual({ enabled: false })
      expect(r.problems).toEqual(['「口令用模型复核」格式不对，已改成关闭'])
    }
  })
  it('间隔夹在 10–600 秒、单场上限夹在 1–500 条', () => {
    for (const [given, fixed] of [
      [{ minIntervalSec: 3 }, { minIntervalSec: 10 }],
      [{ minIntervalSec: 9999 }, { minIntervalSec: 600 }],
      [{ minIntervalSec: 12.6 }, { minIntervalSec: 13 }],
      [{ maxPerSession: 0 }, { maxPerSession: 1 }],
      [{ maxPerSession: 1000 }, { maxPerSession: 500 }],
      [{ maxPerSession: '20' }, { maxPerSession: 60 }]
    ] as const) {
      const r = sanitizeConfig({ commentReply: given })
      expect(r.config.commentReply).toMatchObject(fixed)
      expect(r.problems).toHaveLength(1)
    }
  })
  it('整个字段格式不对恢复默认；开关不是布尔按关闭', () => {
    expect(sanitizeConfig({ commentReply: 'on' })).toMatchObject({ config: { commentReply: { enabled: false } }, problems: ['「回复评论」格式不对，已恢复成默认（关闭）'] })
    expect(sanitizeConfig({ commentReply: { enabled: 1 } }).problems).toEqual(['「回复评论」开关格式不对，已改成关闭'])
  })
  it('回复时 @ 对方：保留布尔值；不填按不 @；不是布尔值按 false 并说明', () => {
    expect(sanitizeConfig({ commentReply: { enabled: true, mentionAuthor: true } })).toMatchObject({ config: { commentReply: { mentionAuthor: true } }, problems: [] })
    expect(sanitizeConfig({ commentReply: { enabled: true, mentionAuthor: false } })).toMatchObject({ config: { commentReply: { mentionAuthor: false } }, problems: [] })
    expect(sanitizeConfig({ commentReply: { enabled: true } })).toMatchObject({ config: { commentReply: { mentionAuthor: false } }, problems: [] })
    for (const bad of ['true', 1, null, {}]) {
      const r = sanitizeConfig({ commentReply: { enabled: true, mentionAuthor: bad } })
      expect(r.config.commentReply!.mentionAuthor).toBe(false)
      expect(r.problems).toEqual(['「回复时 @ 对方」格式不对，已改成不 @'])
    }
  })
  it('回复内容从哪来：只认 answers 和 model，其他按 answers 并说明', () => {
    expect(sanitizeConfig({ commentReply: { source: 'model' } })).toMatchObject({ config: { commentReply: { source: 'model' } }, problems: [] })
    expect(sanitizeConfig({ commentReply: { source: 'answers' } })).toMatchObject({ config: { commentReply: { source: 'answers' } }, problems: [] })
    expect(sanitizeConfig({ commentReply: { enabled: true } })).toMatchObject({ config: { commentReply: { source: 'answers' } }, problems: [] })
    for (const bad of ['llm', 1, null]) {
      const r = sanitizeConfig({ commentReply: { source: bad } })
      expect(r.config.commentReply!.source).toBe('answers')
      expect(r.problems).toEqual(['「回复内容从哪来」格式不对，已改成标准答案库'])
    }
  })
  it('知识库来源只接受本机和共享，旧配置不新增字段', () => {
    for (const knowledgeSource of ['admin', 'local']) {
      const comments = { answers: [], knowledgeSource }
      expect(sanitizeConfig({ comments })).toMatchObject({ config: { comments }, problems: [] })
    }
    const bad = sanitizeConfig({ comments: { knowledgeSource: true, knowledge: { text: '原来的资料' } } })
    expect(bad.config.comments).toEqual({ answers: [], knowledge: { text: '原来的资料' } })
    expect(bad.problems).toEqual([expect.stringContaining('知识库来源')])
  })
  it('知识库：去首尾空白、空的不留、超过 20000 字截断并说明、格式不对丢掉', () => {
    expect(sanitizeConfig({ comments: { answers: [], knowledge: { text: '  七天无理由退换\n下单 48 小时内发货  ' } } }).config.comments).toEqual({
      answers: [],
      knowledge: { text: '七天无理由退换\n下单 48 小时内发货' }
    })
    expect(sanitizeConfig({ comments: { answers: [], knowledge: { text: '   ' } } })).toEqual({ config: { ...defaultConfig(), comments: { answers: [] } }, problems: [] })
    const long = sanitizeConfig({ comments: { knowledge: { text: '字'.repeat(20001) } } })
    expect(long.config.comments!.knowledge!.text).toHaveLength(20000)
    expect(long.problems).toEqual(['知识库超过 20000 字，已截掉后面的部分'])
    for (const bad of ['资料', { text: 3 }, null]) {
      const r = sanitizeConfig({ comments: { answers: [], knowledge: bad } })
      expect(r.config.comments!.knowledge).toBeUndefined()
      expect(r.problems).toEqual(['知识库格式不对，已丢掉'])
    }
  })
  it('标准答案：去首尾空白，空的丢掉，超过 100 字截断，关键词去重去空', () => {
    const long = '好'.repeat(98) + '😀😀😀'
    const r = sanitizeConfig({
      comments: {
        answers: [
          { id: 'a', answer: '  身高 160 穿 S 码  ', keywords: [' 尺码 ', '尺码', '', '多大码'], category: 'size', cartIndex: 3 },
          { id: 'b', answer: '   ' },
          { id: 'c', answer: long, category: '乱写', enabled: false }
        ]
      }
    })
    expect(r.config.comments!.answers).toEqual([
      { id: 'a', answer: '身高 160 穿 S 码', keywords: ['尺码', '多大码'], category: 'size', cartIndex: 3 },
      { id: 'c', answer: '好'.repeat(98) + '😀😀', enabled: false }
    ])
    expect(r.problems).toEqual(['第 2 条标准答案没有回答文字，已丢掉', '第 3 条标准答案超过 100 字，已截掉后面的部分'])
  })
})

describe('createFileConfigStore', () => {
  it('没有文件时是默认配置；存盘后新建的 store 能读回来', () => {
    const a = createFileConfigStore({ dir })
    expect(a.get()).toEqual(defaultConfig())
    const next: SessionConfig = { ...a.get(), levels: { F1: 'confirm', F2: 'hint', F3: 'confirm' } }
    a.set(next)
    expect(existsSync(join(dir, 'session-config.json'))).toBe(true)
    expect(createFileConfigStore({ dir }).get().levels).toEqual(next.levels)
  })

  it('目录到第一次读写才取', () => {
    const getDir = vi.fn(() => dir)
    const s = createFileConfigStore({ dir: getDir })
    expect(getDir).not.toHaveBeenCalled()
    s.get()
    s.set(s.get())
    expect(getDir).toHaveBeenCalledTimes(1)
  })

  it('set 时也过校验：点击间隔被抬到 1000，通知订阅者', () => {
    const s = createFileConfigStore({ dir })
    const seen: number[] = []
    const off = s.subscribe((c) => seen.push(c.limits.minClickIntervalMs))
    s.set({ ...defaultConfig(), limits: { ...defaultConfig().limits, minClickIntervalMs: 10 } })
    off()
    s.set(defaultConfig())
    expect(seen).toEqual([1000])
    expect(JSON.parse(readFileSync(join(dir, 'session-config.json'), 'utf8')).limits.minClickIntervalMs).toBe(1000)
  })

  it('坏文件不让软件起不来：用默认配置，坏文件挪走留底', () => {
    writeFileSync(join(dir, 'session-config.json'), '{ 这不是 JSON')
    const problems: string[] = []
    const s = createFileConfigStore({ dir, now: () => 42, onLoadProblems: (p) => problems.push(...p) })
    expect(s.get()).toEqual(defaultConfig())
    expect(problems[0]).toContain('配置文件损坏')
    expect(readdirSync(dir)).toContain('session-config.broken-42.json')
  })

  it('文件里的数据不对时修正并说明', () => {
    writeFileSync(join(dir, 'session-config.json'), JSON.stringify({ limits: { minClickIntervalMs: 1 } }))
    const problems: string[] = []
    const s = createFileConfigStore({ dir, onLoadProblems: (p) => problems.push(...p) })
    expect(s.get().limits.minClickIntervalMs).toBe(1000)
    expect(problems).toHaveLength(1)
  })

  it('导入商品表：成功时替换商品并存盘，其他配置不动', async () => {
    const reports: ImportReport[] = []
    const s = createFileConfigStore({ dir, pickProductFile: async () => join(fixtures, '示例商品表.xlsx'), reportImport: (r) => void reports.push(r) })
    s.set({ ...s.get(), levels: { F1: 'confirm', F2: 'confirm', F3: 'hint' } })
    const result = await s.importProducts()
    expect(result?.products).toHaveLength(4)
    expect(result?.levels.F1).toBe('confirm')
    expect(reports[0]).toMatchObject({ ok: true, count: 4, errors: [] })
    expect(createFileConfigStore({ dir }).get().products).toHaveLength(4)
  })

  it('导入商品表：有错一个都不导入，取消返回 null', async () => {
    const reports: ImportReport[] = []
    const s = createFileConfigStore({ dir, pickProductFile: async () => join(fixtures, '有错的商品表.xlsx'), reportImport: (r) => void reports.push(r) })
    expect(await s.importProducts()).toBeNull()
    expect(reports[0]!.ok).toBe(false)
    expect(reports[0]!.errors.length).toBeGreaterThan(0)
    expect(s.get().products).toEqual([])
    expect(await createFileConfigStore({ dir, pickProductFile: async () => null }).importProducts()).toBeNull()
  })
})
