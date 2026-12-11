import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
