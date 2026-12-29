import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { usageMeter } from './usage'
import { aboutCost, costText, durationText, lostSince, sinceText, tokenText, trendUnit, usageOverview, usageSummary, usageText } from '../../renderer/config/usage'

const ds = 'https://api.deepseek.com/v1'
const bl = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
const speech = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference'
const flash = 'deepseek-flash'
const usage = { prompt_tokens: 100, completion_tokens: 3, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60 }
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wzk-usage-'))
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-17T00:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

it('旧累计只进历史。按响应的北京时间跨日，重启后只统计含今天的 7 或 30 日', () => {
  writeFileSync(join(dir, 'model-usage.json'), JSON.stringify([[flash, { calls: 3, input: 30, output: 3, missing: 1 }]]))
  const meter = usageMeter(dir)
  expect(meter.recent().rows).toEqual([])
  for (const time of ['11-17T15:59', '11-17T16:00', '12-10T15:59', '12-10T16:00', '12-17T15:59']) {
    vi.setSystemTime(new Date('2026-' + time + ':00Z'))
    meter.add(flash, { ...usage, raw: '私密内容' }, 'reply', ds + '?secret=私密参数')
  }
  vi.advanceTimersByTime(5000)
  const stored = readFileSync(join(dir, 'model-usage-daily.json'), 'utf8')
  expect(stored).not.toMatch(/私密|https|2026-11-17/)
  const restored = usageMeter(dir)
  const snapshot = restored.recent()
  expect(snapshot.lifetime).toEqual([{ model: flash, calls: 8, input: 530, output: 18, missing: 1 }])
  expect(snapshot.days).toHaveLength(30)
  expect(snapshot.rows.map(r => r.day)).toEqual(['2026-11-18', '2026-12-10', '2026-12-11', '2026-12-17'])
  expect(usageSummary(snapshot, 7, 'model').all.total.calls).toBe(2)
  expect(usageSummary(snapshot, 30, 'feature').all.total.calls).toBe(4)
  vi.setSystemTime(new Date('2027-01-16T00:00:00Z'))
  expect(restored.recent().rows).toHaveLength(0)
  expect(restored.read()[0]?.calls).toBe(8)
})

it('按单次缓存和时段计价。换模型或功能后每日合计、各行明细、整体汇总逐项相等', () => {
  const meter = usageMeter(dir)
  meter.add(flash, usage, 'reply', ds) // 北京 8 点
  vi.advanceTimersByTime(3600_000)
  meter.add(flash, usage, 'explain', ds) // 北京 9 点
  meter.add('qwen-flash', { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 500 } }, 'reply', bl)
  meter.add(flash, undefined, 'reply', ds)
  meter.add(flash, usage, 'test', 'https://api.deepseek.com.example.test')
  vi.setSystemTime(new Date('2026-12-19T01:00:00Z')) // 周六
  meter.add('deepseek-v4-pro', usage, 'media', ds)
  meter.add(flash, { prompt_tokens: 1, completion_tokens: 0, prompt_cache_hit_tokens: 1 }, 'reply', ds)
  const data = meter.recent()
  expect(data.rows.map(r => r.costE8)).toEqual([7280, 14560, 10500, 0, 31650, 2])
  const expected = { calls: 7, input: 1401, output: 22, missing: 1, priced: 5, costE8: 63992 }
  for (const by of ['model', 'feature'] as const) {
    const { all, groups } = usageSummary(data, 7, by)
    expect(all.total).toEqual(expected)
    expect(costText(all.total)).toBe('¥0.00063992*')
    expect(tokenText(all.total)).toBe('1,423*')
    for (const k of Object.keys(expected) as (keyof typeof expected)[]) {
      expect([...groups.values()].reduce((s, g) => s + g.total[k], 0)).toBe(expected[k])
      for (const g of [all, ...groups.values()]) expect(g.daily.reduce((s, r) => s + r[k], 0)).toBe(g.total[k])
    }
  }
  expect(usageSummary(data, 7, 'feature').groups.get('评论回复')?.total.calls).toBe(4)
  meter.flush()
})

it('百炼北京站按单次输入分档，跨档后不重算前面的费用，其他站点不套价', () => {
  const meter = usageMeter(dir)
  const sample = { completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } }
  for (const input of [128000, 128001, 256000, 256001]) {
    meter.add('qwen-flash', { ...sample, prompt_tokens: input }, 'reply', bl)
  }
  meter.add('qwen-flash', { ...sample, prompt_tokens: 100 }, 'reply', bl.replace('dashscope.', 'dashscope-intl.'))
  expect(meter.recent().rows).toMatchObject([{
    calls: 5, priced: 4, costE8: (128000 + 10) * 15 + (128001 + 256000 + 20) * 60 + (256001 + 10) * 120
  }])
  meter.flush()
})

it('未知单价、无缓存明细、异常响应、零用量分别处理，不按模型名给第三方套价', () => {
  const meter = usageMeter(dir)
  meter.add('未知', usage, 'reply', ds)
  meter.add(flash, { prompt_tokens: 10, completion_tokens: 1 }, 'test', ds)
  meter.add(flash, { ...usage, prompt_cache_miss_tokens: 80 }, 'test', ds)
  meter.add(flash, { ...usage, completion_tokens: -1 }, 'explain', ds)
  meter.add(flash, { prompt_tokens: 0, completion_tokens: 0, prompt_cache_hit_tokens: 0 }, 'media', ds)
  const rows = meter.recent().rows
  expect(rows.map(r => costText(r))).toEqual(['—', '—', '—', '¥0.00'])
  expect(rows.map(r => tokenText(r))).toEqual(['103', '114', '—', '0'])
  expect(rows[1]?.calls).toBe(2)
  meter.flush()
})

it('损坏的统计文件不被空数据覆盖，界面可以提示，当前运行仍能计数', () => {
  const file = join(dir, 'model-usage-daily.json')
  writeFileSync(file, '{')
  const meter = usageMeter(dir)
  meter.add(flash, usage, 'test', ds)
  meter.addSpeech({ task: 'a', model: 'paraformer-realtime-v2', url: speech, feature: 'asr', amount: 60 })
  meter.flush()
  expect(meter.recent()).toMatchObject({ storageError: true, rows: [{ calls: 1, priced: 1 }, { calls: 1, seconds: 60 }] })
  expect(readFileSync(file, 'utf8')).toBe('{')
})

it('语音识别跨北京时间零点：同一次连接每天各算一次，时长和费用记在当天，重启后还在', () => {
  writeFileSync(join(dir, 'model-usage.json'), JSON.stringify([['qwen-flash', { calls: 3, input: 30, output: 3, missing: 1 }]]))
  const old = { day: '2026-12-17', model: 'qwen-flash', feature: 'reply', calls: 1, input: 10, output: 1, missing: 0, priced: 1, costE8: 5 }
  writeFileSync(join(dir, 'model-usage-daily.json'), JSON.stringify([old]))
  vi.setSystemTime(new Date('2026-12-17T15:59:00Z'))
  const meter = usageMeter(dir)
  const asr = { task: 't1', model: 'paraformer-realtime-v2', url: speech, feature: 'asr' as const }
  meter.addSpeech({ ...asr, amount: 60 })
  meter.addSpeech({ ...asr, amount: 60 })
  vi.setSystemTime(new Date('2026-12-17T16:00:30Z'))
  meter.addSpeech({ ...asr, amount: 3480 })
  meter.addSpeech({ ...asr, task: 't2', amount: 20 }) // 断线重连
  meter.flush()

  const again = usageMeter(dir)
  expect(again.recent()).toEqual(meter.recent())
  const row = { model: 'paraformer-realtime-v2', feature: 'asr', input: 0, output: 0, missing: 0 }
  expect(again.recent().rows).toEqual([
    old, // 旧文件里的行原样保留，不多出语音字段
    { ...row, day: '2026-12-17', calls: 1, priced: 1, seconds: 120, costE8: 120 * 24_000 },
    { ...row, day: '2026-12-18', calls: 2, priced: 2, seconds: 3500, costE8: 3500 * 24_000 }
  ])
  expect(again.read()).toEqual([
    { model: 'qwen-flash', calls: 3, input: 30, output: 3, missing: 1 },
    { model: 'paraformer-realtime-v2', calls: 2, input: 0, output: 0, missing: 0, seconds: 3620 }
  ])
  expect(readFileSync(join(dir, 'model-usage-daily.json'), 'utf8')).not.toMatch(/wss|t1/)
})

it('零点刚过，系统校时又拨回昨天：零点后记的不丢', () => {
  const meter = usageMeter(dir)
  const asr = { task: 't1', model: 'paraformer-realtime-v2', url: speech, feature: 'asr' as const, amount: 60 }
  vi.setSystemTime(new Date('2026-12-17T16:00:05Z'))
  meter.addSpeech(asr)
  vi.setSystemTime(new Date('2026-12-17T15:59:58Z'))
  meter.addSpeech(asr)
  vi.setSystemTime(new Date('2026-12-17T16:01:00Z'))
  meter.addSpeech(asr)
  expect(meter.recent().rows.map((r) => [r.day, r.calls, r.seconds])).toEqual([['2026-12-18', 1, 120], ['2026-12-17', 1, 60]])
  meter.flush()
})

it('语音费用：没登记的模型、北京以外的站点不估价；没返回字符数的只计次数', () => {
  const meter = usageMeter(dir)
  meter.addSpeech({ task: 'a', model: 'fun-asr-realtime', url: speech.replace('dashscope.', 'ws-abc.cn-beijing.maas.'), feature: 'asr', amount: 10 })
  meter.addSpeech({ task: 'b', model: 'fun-asr-realtime', url: speech.replace('dashscope.', 'dashscope-intl.'), feature: 'asr', amount: 5 })
  meter.addSpeech({ task: 'c', model: '别的', url: speech, feature: 'asr', amount: 5 })
  meter.addSpeech({ task: 'd', model: 'cosyvoice-v3-flash', url: speech, feature: 'tts', amount: 22 })
  meter.addSpeech({ task: 'e', model: 'cosyvoice-v3-flash', url: speech, feature: 'tts' })
  meter.addSpeech({ task: 'f', model: 'cosyvoice-v3-flash', url: speech, feature: 'tts', amount: -1 })
  expect(meter.recent().rows).toMatchObject([
    { model: 'fun-asr-realtime', calls: 2, priced: 1, seconds: 15, costE8: 330_000 },
    { model: '别的', calls: 1, priced: 0, seconds: 5, costE8: 0 },
    { model: 'cosyvoice-v3-flash', calls: 3, missing: 2, priced: 1, characters: 22, costE8: 220_000 }
  ])
  meter.flush()
  expect(usageMeter(dir).recent().rows).toEqual(meter.recent().rows)
})

it('语音的显示文字：各用各的单位，合计并列，趋势图跟着换', () => {
  const meter = usageMeter(dir)
  const show = () => {
    const { all, groups } = usageSummary(meter.recent(), 7, 'feature')
    return [...groups.values(), all].map((g) => [g.name, usageText(g.total), costText(g.total), trendUnit(g.total).label])
  }
  meter.addSpeech({ task: 'a', model: 'paraformer-realtime-v2', url: speech, feature: 'asr', amount: 11_520 })
  meter.addSpeech({ task: 'b', model: 'cosyvoice-v3-flash', url: speech, feature: 'tts', amount: 1234 })
  meter.addSpeech({ task: 'c', model: 'cosyvoice-v3-flash', url: speech, feature: 'tts' })
  expect(show()).toEqual([
    ['语音识别', '3 小时 12 分', '¥2.7648', '时长'],
    ['素材配音', '1,234 字符*', '¥0.1234*', '字符'],
    ['合计', '3 小时 12 分，1,234 字符*', '¥2.8882*', '时长']
  ])
  meter.add(flash, usage, 'reply', ds)
  expect(show().at(-1)).toEqual(['合计', '103 Token，3 小时 12 分，1,234 字符*', '¥2.8882728*', 'Token'])
  expect([59, 60, 3599, 3600].map(durationText)).toEqual(['59 秒', '1 分 0 秒', '59 分 59 秒', '1 小时 0 分'])
  meter.flush()
})

const asr = { task: 't1', model: 'paraformer-realtime-v2', url: speech, feature: 'asr' as const }

it('往回扣：秒数和钱一起退，不会扣成负数；总累计、每天、本场一致', () => {
  const meter = usageMeter(dir)
  meter.setLive(Date.now(), 'seen')
  meter.addSpeech({ ...asr, amount: 60 })
  meter.addSpeech({ ...asr, amount: -15 })
  const row = { feature: 'asr', calls: 1, input: 0, output: 0, missing: 0, priced: 1, seconds: 45, costE8: 45 * 24_000 }
  expect(meter.recent()).toMatchObject({ rows: [row], session: { rows: [row] }, lifetime: [{ calls: 1, seconds: 45 }] })
  vi.setSystemTime(new Date('2026-12-17T16:00:01Z')) // 刚过零点，扣的是昨天多记的
  meter.addSpeech({ ...asr, amount: -5 })
  expect(meter.recent().rows[1]).toMatchObject({ day: '2026-12-18', seconds: 0, costE8: 0 })
  meter.flush()
  expect(usageMeter(dir).recent().rows).toHaveLength(2)
})

it('从几点开始记：第一次打开就定下来，之后重开、过了 30 天都不变', () => {
  vi.setSystemTime(new Date('2026-12-29T08:36:49Z'))
  const first = usageMeter(dir).recent().since
  expect(first).toEqual({ chat: '2026-12-29T16:36', speech: '2026-12-29T16:36', lost: '2026-12-29T16:36' })
  expect(sinceText(first)).toBe('从 12 月 29 日 16:36 起在这台电脑上记录，之前的和别的电脑上的不含。')
  expect(lostSince(first)).toBeUndefined()
  vi.setSystemTime(new Date('2027-03-01T00:00:00Z'))
  expect(usageMeter(dir).recent().since).toEqual(first)
})

it('从旧版升级：累计和每天的都在，开始日期从旧记录里推，只有日期的说明那天不全；超时从升级起才数', () => {
  const totals = [[flash, { calls: 3, input: 30, output: 3, missing: 1 }], ['paraformer-realtime-v2', { calls: 1, input: 0, output: 0, missing: 0, seconds: 900 }]]
  const day = (day: string, feature: string, more: object) => ({ day, model: 'm', feature, calls: 1, input: 0, output: 0, missing: 0, priced: 0, costE8: 0, ...more })
  const daily = [day('2026-12-20', 'reply', { input: 5 }), day('2026-12-18', 'explain', { input: 5 }), day('2026-12-29', 'asr', { seconds: 900 })]
  writeFileSync(join(dir, 'model-usage.json'), JSON.stringify(totals))
  writeFileSync(join(dir, 'model-usage-daily.json'), JSON.stringify(daily))
  vi.setSystemTime(new Date('2026-12-30T01:05:00Z'))
  const meter = usageMeter(dir)
  const data = meter.recent()
  expect(data.rows).toEqual(daily)
  expect(data.lifetime).toEqual(totals.map(([model, r]) => ({ model, ...(r as object) })))
  expect(data.since).toEqual({ chat: '2026-12-18', speech: '2026-12-29', lost: '2026-12-30T09:05' })
  expect(sinceText(data.since)).toBe('语音识别从 12 月 29 日起（那天只记了一部分）、对话模型从 12 月 18 日起（那天只记了一部分）在这台电脑上记录，之前的和别的电脑上的不含。')
  expect(lostSince(data.since)).toBe('12 月 30 日 09:05')
  meter.addSpeech({ ...asr, amount: 60 })
  meter.flush()
  // 两个旧文件的格式没变，旧版还读得了
  expect(JSON.parse(readFileSync(join(dir, 'model-usage-daily.json'), 'utf8')).slice(0, 3)).toEqual(daily)
  expect(JSON.parse(readFileSync(join(dir, 'model-usage.json'), 'utf8'))[1]).toEqual(['paraformer-realtime-v2', { calls: 2, input: 0, output: 0, missing: 0, seconds: 960 }])
})

it('记开始时间的文件坏了：累计不受影响，也不算存储异常', () => {
  const meter = usageMeter(dir)
  meter.addSpeech({ ...asr, amount: 60 })
  meter.flush()
  for (const bad of ['{', '{"since":{"chat":1}}', 'null']) {
    writeFileSync(join(dir, 'model-usage-info.json'), bad)
    expect(usageMeter(dir).recent()).toMatchObject({ storageError: false, rows: [{ seconds: 60 }], since: { speech: '2026-12-17' } })
  }
})

/** 软件退出：正常退出会补写一次；强行结束的什么都不写。之后它的定时器都没了 */
function quit(meter: ReturnType<typeof usageMeter>, normally = true) {
  if (normally) meter.flush()
  const now = Date.now()
  vi.clearAllTimers() // 会把时钟也拨回去
  vi.setSystemTime(now)
}
const minute = 60_000

it('本场：中途重开软件接着算，校正开播时间不清零，下播收尾的几秒语音仍算进去；下一场从头算', () => {
  const sum = (m: ReturnType<typeof usageMeter>) => m.recent().session?.rows.find(r => r.feature === 'asr')?.seconds
  let meter = usageMeter(dir)
  meter.addSpeech({ ...asr, amount: 7 }) // 没开播
  expect(meter.recent().session).toBeUndefined()
  const from = Date.now()
  meter.setLive(from, 'seen')
  meter.addSpeech({ ...asr, amount: 60 })
  meter.setLive(from - 40 * minute, 'manual')
  meter.addSpeech({ ...asr, amount: 60 })
  expect(meter.recent().session).toMatchObject({ live: true, from })
  expect(sum(meter)).toBe(120)
  quit(meter)

  vi.advanceTimersByTime(20 * minute)
  meter = usageMeter(dir)
  expect(meter.recent().session?.live).toBe(false)
  meter.setLive(Date.now(), 'seen')
  meter.addSpeech({ ...asr, task: 't2', amount: 60 })
  meter.add(flash, undefined, 'explain', ds)
  expect(sum(meter)).toBe(180)
  meter.setLive(undefined)
  vi.advanceTimersByTime(2000)
  meter.addSpeech({ ...asr, task: 't2', amount: 4 })
  meter.add(flash, usage, 'reply', ds) // 下播后给评论归类：不管快慢都不算进上一场
  expect(meter.recent().session).toMatchObject({ live: false, from, rows: [{ seconds: 184, calls: 2 }, { feature: 'explain', calls: 1, missing: 1 }] })
  vi.advanceTimersByTime(minute)
  meter.add(flash, usage, 'test', ds) // 下播后试接口，不算进上一场
  expect(meter.recent().session?.rows).toHaveLength(2)

  meter.setLive(Date.now(), 'seen')
  expect(meter.recent().session).toEqual({ live: true, from: Date.now(), rows: [] })
  meter.addSpeech({ ...asr, task: 't3', amount: 10 })
  quit(meter)
  // 隔了半个多小时，或者页面上读到的开播时间比上次还在播的时候晚：是新的一场
  vi.advanceTimersByTime(31 * minute)
  meter = usageMeter(dir)
  meter.setLive(Date.now(), 'seen')
  expect(sum(meter)).toBeUndefined()
  meter.addSpeech({ ...asr, task: 't4', amount: 10 })
  quit(meter)
  vi.advanceTimersByTime(5 * minute)
  meter = usageMeter(dir)
  meter.setLive(Date.now() - minute, 'page')
  expect(sum(meter)).toBeUndefined()
  meter.flush()
})

it.each([['正常退出', true], ['强行结束', false]])('本场：接管 40 分钟没有新用量，%s后马上重开，仍是同一场', (_how, normally) => {
  let meter = usageMeter(dir)
  const from = Date.now()
  meter.setLive(from, 'seen')
  meter.addSpeech({ ...asr, amount: 3600 })
  vi.advanceTimersByTime(40 * minute)
  quit(meter, normally)
  vi.advanceTimersByTime(minute)
  meter = usageMeter(dir)
  meter.setLive(Date.now(), 'seen')
  expect(meter.recent().session).toMatchObject({ live: true, from, rows: [{ seconds: 3600 }] })
  // 下播后不再写“还在播”：过了半小时再开播是新的一场
  meter.setLive(undefined)
  vi.advanceTimersByTime(40 * minute)
  quit(meter)
  meter = usageMeter(dir)
  meter.setLive(Date.now(), 'seen')
  expect(meter.recent().session).toMatchObject({ from: Date.now(), rows: [] })
  quit(meter)
})

it('跨零点后第一笔是往回扣的：今天的语音写“0 秒”，不写成 Token；重开后也一样', () => {
  vi.setSystemTime(new Date('2026-12-17T15:59:00Z'))
  let meter = usageMeter(dir)
  meter.addSpeech({ ...asr, amount: 60 })
  vi.setSystemTime(new Date('2026-12-17T16:00:01Z'))
  meter.addSpeech({ ...asr, amount: -5 })
  for (let i = 0; i < 2; i++) {
    const { today } = usageOverview(meter.recent())[0]!
    expect([usageText(today), aboutCost(today), trendUnit(today).label]).toEqual(['0 秒', '¥0', '时长'])
    meter.flush()
    meter = usageMeter(dir)
  }
})

it('一眼看的表：语音识别、对话模型、素材配音分开算；没拿到用量的只报次数', () => {
  const meter = usageMeter(dir)
  meter.addSpeech({ ...asr, amount: 3600 })
  vi.setSystemTime(new Date('2026-12-29T02:00:00Z'))
  meter.addSpeech({ ...asr, amount: 1800 })
  vi.setSystemTime(new Date('2026-12-30T02:00:00Z'))
  meter.setLive(Date.now(), 'seen')
  meter.addSpeech({ ...asr, amount: 900 })
  meter.add(flash, usage, 'reply', ds)
  meter.add(flash, undefined, 'explain', ds)
  meter.addSpeech({ task: 'c', model: 'cosyvoice-v3-flash', url: speech, feature: 'tts', amount: 22 })
  const show = usageOverview(meter.recent()).map(r => [r.kind, ...[r.today, r.session, r.week].map(t => [t.calls - t.missing && usageText(t).replace('*', ''), aboutCost(t), t.missing])])
  expect(show).toEqual([
    ['asr', ['15 分 0 秒', '约 ¥0.22', 0], ['15 分 0 秒', '约 ¥0.22', 0], ['45 分 0 秒', '约 ¥0.65', 0]],
    ['chat', ['103 Token', '不到 ¥0.01', 1], ['103 Token', '不到 ¥0.01', 1], ['103 Token', '不到 ¥0.01', 1]],
    ['tts', ['22 字符', '不到 ¥0.01', 0], ['22 字符', '不到 ¥0.01', 0], ['22 字符', '不到 ¥0.01', 0]]
  ])
  meter.add('别的', usage, 'reply', 'https://example.test')
  const chat = usageOverview(meter.recent())[1]!
  expect(aboutCost(chat.today)).toBe('不到 ¥0.01（有一部分算不出钱）')
  expect(aboutCost({ calls: 2, missing: 0, input: 9, output: 1, priced: 0, costE8: 0 })).toBe('没有单价，算不出钱')
  meter.flush()
})
