import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLogStore, createMemoryLogStore, dayKey } from './index'

const DAY = 24 * 60 * 60 * 1000
/** 本地时间 2026-12-13 20:00 */
const T0 = new Date(2026, 11, 13, 20, 0, 0).getTime()

let dir: string
let t: number
const now = (): number => t

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'wzk-log-')), 'logs')
  t = T0
})
afterEach(() => {
  rmSync(join(dir, '..'), { recursive: true, force: true })
})

const entry = (summary: string) =>
  ({ feature: 'F2', kind: 'explain', summary, status: 'succeeded', reason: { type: 'voice', text: '讲解3号链接', verb: '讲解', cartIndex: 3 } }) as const

describe('操作日志存储（按天分文件的 JSONL）', () => {
  it('append：补上 id 和时间，写进当天的文件，一行一条', () => {
    const store = createLogStore({ dir, now })
    const a = store.append(entry('切到 3 号'))
    t += 1000
    const b = store.append(entry('切到 4 号'))
    expect(a.at).toBe(T0)
    expect(a.id).not.toBe(b.id)

    expect(readdirSync(dir)).toEqual(['2026-12-13.jsonl'])
    const lines = readFileSync(join(dir, '2026-12-13.jsonl'), 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!)).toEqual(a)
    expect(JSON.parse(lines[1]!)).toMatchObject({ summary: '切到 4 号', at: T0 + 1000, reason: { type: 'voice', cartIndex: 3 } })
  })

  it('append 可以自带时间，按那个时间分文件', () => {
    const store = createLogStore({ dir, now })
    store.append({ ...entry('昨天的'), at: T0 - DAY })
    expect(readdirSync(dir)).toEqual(['2026-12-12.jsonl'])
  })

  it('recent：跨天读取，新的在前，只取 limit 条', () => {
    const store = createLogStore({ dir, now })
    store.append(entry('第 1 条'))
    store.append(entry('第 2 条'))
    t += DAY
    store.append(entry('第 3 条'))
    expect(readdirSync(dir).sort()).toEqual(['2026-12-13.jsonl', '2026-12-14.jsonl'])
    expect(store.recent(10).map((e) => e.summary)).toEqual(['第 3 条', '第 2 条', '第 1 条'])
    expect(store.recent(2).map((e) => e.summary)).toEqual(['第 3 条', '第 2 条'])
    expect(store.recent(0)).toEqual([])
  })

  it('重启后（新建一个 store）还能读到之前的记录', () => {
    createLogStore({ dir, now }).append(entry('重启前'))
    const again = createLogStore({ dir, now })
    expect(again.recent(5).map((e) => e.summary)).toEqual(['重启前'])
  })

  it('目录不存在时 recent 返回空，不报错', () => {
    expect(createLogStore({ dir, now }).recent(5)).toEqual([])
  })

  it('坏行（写到一半断电）跳过，不影响其他记录', () => {
    const store = createLogStore({ dir, now })
    store.append(entry('好的 1'))
    appendFileSync(join(dir, '2026-12-13.jsonl'), '{"id":"x","at":123,"kin\n')
    store.append(entry('好的 2'))
    expect(store.recent(10).map((e) => e.summary)).toEqual(['好的 2', '好的 1'])
  })

  it('prune：删掉 90 天以前的文件，90 天以内的留着，别的文件不碰', () => {
    const store = createLogStore({ dir, now })
    store.append({ ...entry('今天'), at: T0 })
    // 老文件直接摆进去（用 append 写会顺手触发自动清理）
    const line = (summary: string, at: number): string => JSON.stringify({ ...entry(summary), id: summary, at }) + '\n'
    writeFileSync(join(dir, `${dayKey(T0 - 91 * DAY)}.jsonl`), line('91 天前', T0 - 91 * DAY))
    writeFileSync(join(dir, `${dayKey(T0 - 90 * DAY)}.jsonl`), line('90 天前', T0 - 90 * DAY))
    writeFileSync(join(dir, '别的文件.txt'), 'x')
    expect(readdirSync(dir)).toHaveLength(4)

    store.prune()
    const left = readdirSync(dir).sort()
    expect(left).toEqual([`${dayKey(T0 - 90 * DAY)}.jsonl`, '2026-12-13.jsonl', '别的文件.txt'].sort())
    expect(store.recent(10).map((e) => e.summary)).toEqual(['今天', '90 天前'])
  })

  it('prune 可以指定“现在”；跨天写入时会自动清一次', () => {
    const store = createLogStore({ dir, now })
    store.append(entry('今天'))
    store.prune(T0 + 91 * DAY)
    expect(readdirSync(dir)).toEqual([])

    store.append(entry('老的'))
    t += 100 * DAY
    store.append(entry('新的'))
    expect(store.recent(10).map((e) => e.summary)).toEqual(['新的'])
  })
})

describe('内存日志存储', () => {
  it('append / recent / prune 行为和落盘的一致', () => {
    const store = createMemoryLogStore({ now })
    store.append({ ...entry('很久以前'), at: T0 - 91 * DAY })
    store.append(entry('第 1 条'))
    t += 1
    store.append(entry('第 2 条'))
    expect(store.recent(2).map((e) => e.summary)).toEqual(['第 2 条', '第 1 条'])
    store.prune()
    expect(store.recent(10).map((e) => e.summary)).toEqual(['第 2 条', '第 1 条'])
  })
})
