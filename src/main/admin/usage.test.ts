import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { usageMeter } from './usage'
import { costText, tokenText, usageSummary } from '../../renderer/config/usage'

const ds = 'https://api.deepseek.com/v1'
const bl = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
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
  meter.flush()
  expect(meter.recent()).toMatchObject({ storageError: true, rows: [{ calls: 1, priced: 1 }] })
  expect(readFileSync(file, 'utf8')).toBe('{')
})
