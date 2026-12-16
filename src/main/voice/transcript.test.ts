import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseCsv } from '../comments/csv'
import { createTranscriptRecorder, formatDuration, transcriptFileName, type TranscriptFs, type TranscriptRecorderOptions } from './transcript'

const MIN = 60_000
/** 本地时间 2026-12-13 20:30:00 开播 */
const T0 = new Date(2026, 11, 13, 20, 30, 0).getTime()

let dir: string
let clock: number
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wzk-transcript-'))
  clock = T0
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const make = (extra: Partial<TranscriptRecorderOptions> = {}) =>
  createTranscriptRecorder({ dir, now: () => clock, heartbeatMs: 0, flushMs: 60_000, ...extra })
const rowsOf = (file: string): string[][] => parseCsv(readFileSync(join(dir, file), 'utf8')).filter((r) => r.some((c) => c !== ''))
/** 只要有内容的句子 */
const sentencesOf = (file: string): string[] => rowsOf(file).slice(1).map((x) => x[2] ?? '').filter(Boolean)
const SEEN = '软件第一次看到开播的时间，可能比真实开播晚'
const csvFiles = (): string[] => readdirSync(dir).filter((n) => n.endsWith('.csv')).sort()

describe('话术记录', () => {
  it('文件名带开播日期时间；带 BOM 和表头；同一句只记一次；空白句、没在直播时的句子不记', async () => {
    const r = make()
    r.push({ at: T0 - MIN, text: '开播前说的', sentenceId: 'x' })
    r.setLive(T0, 'page')
    r.push({ at: T0 + 10_000, text: '欢迎来到直播间', sentenceId: 'a' })
    r.push({ at: T0 + 11_000, text: '欢迎来到直播间', sentenceId: 'a' })
    r.push({ at: T0 + 12_000, text: '   ', sentenceId: 'b' })
    r.push({ at: T0 + 2 * MIN, text: '=1+1 讲解3号链接', sentenceId: 'c', duringMedia: true })
    await r.flush()
    expect(csvFiles()).toEqual(['话术-20261213-2030.csv'])
    expect(transcriptFileName(T0, 2)).toBe('话术-20261213-2030-2.csv')
    const raw = readFileSync(join(dir, '话术-20261213-2030.csv'), 'utf8')
    expect(raw.startsWith('﻿时间,开播时长,内容,备注\r\n')).toBe(true)
    expect(rowsOf('话术-20261213-2030.csv').slice(1)).toEqual([
      ['2026-12-13 20:30:00', '00:00:00', '', '开播时间 2026-12-13 20:30:00（页面读到的开播时间）'],
      ['2026-12-13 20:30:10', '00:00:10', '欢迎来到直播间', ''],
      ['2026-12-13 20:32:00', '00:02:00', "'=1+1 讲解3号链接", '素材播放中']
    ])
    expect(r.getInfo()).toMatchObject({ count: 2, failing: false })
    await r.dispose()
  })

  it('攒够 20 句立刻写，否则等 2 秒', async () => {
    vi.useFakeTimers()
    try {
      const r = make({ flushMs: 2000 })
      r.setLive(T0, 'page')
      await vi.advanceTimersByTimeAsync(0)
      for (let i = 0; i < 19; i++) r.push({ at: T0 + i * 1000, text: `第${i}句`, sentenceId: `s${i}` })
      await vi.advanceTimersByTimeAsync(10)
      expect(csvFiles()).toEqual([])
      r.push({ at: T0 + 20_000, text: '第20句', sentenceId: 's19' })
      await vi.advanceTimersByTimeAsync(10)
      await r.flush()
      expect(sentencesOf(csvFiles()[0]!)).toHaveLength(20)
      r.push({ at: T0 + 21_000, text: '再来一句', sentenceId: 's20' })
      await vi.advanceTimersByTimeAsync(2100)
      // 定时器已经触发；文件读写是真的，等它做完
      vi.useRealTimers()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(sentencesOf(csvFiles()[0]!)).toHaveLength(21)
      await r.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('校正开播时间不换文件，插一行说明，之后的开播时长按新的算，前面的不改；下播写收尾；再开播换新文件', async () => {
    const r = make()
    r.setLive(T0, 'seen')
    r.push({ at: T0 + 5 * 1000, text: '第一句', sentenceId: 'a' })
    await r.flush()
    clock = T0 + 20_000
    r.setLive(T0 - 10 * MIN, 'manual')
    r.push({ at: T0 + 30_000, text: '第二句', sentenceId: 'b' })
    await r.flush()
    expect(csvFiles()).toEqual(['话术-20261213-2030.csv'])
    clock = T0 + MIN
    r.setLive(undefined)
    await r.flush()
    expect(rowsOf('话术-20261213-2030.csv').slice(1)).toEqual([
      ['2026-12-13 20:30:00', '00:00:00', '', `开播时间 2026-12-13 20:30:00（${SEEN}）`],
      ['2026-12-13 20:30:05', '00:00:05', '第一句', ''],
      ['2026-12-13 20:30:20', '00:10:20', '', '开播时间校正为 2026-12-13 20:20:00（运营校正的），之后的开播时长按这个算'],
      ['2026-12-13 20:30:30', '00:10:30', '第二句', ''],
      ['2026-12-13 20:31:00', '00:11:00', '', '下播 2026-12-13 20:31:00，本场总时长 00:11:00']
    ])
    expect(r.getInfo()).toBeNull()
    r.push({ at: clock, text: '下播后', sentenceId: 'c' })
    clock = T0 + 60 * MIN
    r.setLive(clock, 'page')
    r.push({ at: clock + 1000, text: '新的一场', sentenceId: 'd' })
    await r.flush()
    expect(csvFiles()).toEqual(['话术-20261213-2030.csv', '话术-20261213-2130.csv'])
    expect(sentencesOf('话术-20261213-2130.csv')).toEqual(['新的一场'])
    expect(rowsOf('话术-20261213-2130.csv')[1]![3]).toBe('开播时间 2026-12-13 21:30:00（页面读到的开播时间）')
    await r.dispose()
  })

  it('软件中途重启 30 分钟内续写同一个文件；正常下播过的不续写', async () => {
    const r1 = make()
    r1.setLive(T0, 'seen')
    r1.push({ at: T0 + 1000, text: '重启前', sentenceId: 'a' })
    await r1.dispose()
    clock = T0 + 10 * MIN
    const r2 = make()
    r2.setLive(clock, 'seen') // 重启后看到的开播时间偏晚
    r2.push({ at: clock + 1000, text: '重启后', sentenceId: 'b' })
    await r2.flush()
    expect(csvFiles()).toEqual(['话术-20261213-2030.csv'])
    const rows = rowsOf('话术-20261213-2030.csv')
    expect(rows.filter((x) => x[0] === '时间')).toHaveLength(1)
    // 沿用原来的开播时间；中间 10 分钟有空档行
    expect(rows.slice(1)).toEqual([
      ['2026-12-13 20:30:00', '00:00:00', '', `开播时间 2026-12-13 20:30:00（${SEEN}）`],
      ['2026-12-13 20:30:01', '00:00:01', '重启前', ''],
      ['2026-12-13 20:40:00', '00:10:00', '', `软件重新打开，接着记这一场。开播时间 2026-12-13 20:30:00（${SEEN}）`],
      ['2026-12-13 20:40:01', '00:10:01', '', '（中间 10 分钟没有识别到语音）'],
      ['2026-12-13 20:40:01', '00:10:01', '重启后', '']
    ])
    expect(r2.getInfo()?.count).toBe(2)
    clock += MIN
    r2.setLive(undefined)
    await r2.dispose()
    clock += 5 * MIN
    const r3 = make()
    r3.setLive(clock, 'seen')
    r3.push({ at: clock, text: '新一场', sentenceId: 'c' })
    await r3.flush()
    expect(csvFiles()).toHaveLength(2)
    await r3.dispose()
  })

  it('重启后从页面读到更早的开播时间：续写，插一行校正', async () => {
    const r1 = make()
    r1.setLive(T0, 'seen')
    r1.push({ at: T0 + 1000, text: '重启前', sentenceId: 'a' })
    await r1.dispose()
    clock = T0 + 5 * MIN
    const r2 = make()
    r2.setLive(T0 - 3 * MIN, 'page')
    r2.push({ at: clock + 1000, text: '重启后', sentenceId: 'b' })
    await r2.flush()
    expect(csvFiles()).toEqual(['话术-20261213-2030.csv'])
    const rows = rowsOf('话术-20261213-2030.csv').slice(1)
    expect(rows[1]).toEqual(['2026-12-13 20:30:01', '00:00:01', '重启前', ''])
    expect(rows[3]).toEqual(['2026-12-13 20:35:00', '00:08:00', '', '开播时间校正为 2026-12-13 20:27:00（页面读到的开播时间），之后的开播时长按这个算'])
    expect(rows[4]).toEqual(['2026-12-13 20:35:01', '00:08:01', '', '（中间 5 分钟没有识别到语音）'])
    expect(rows[5]).toEqual(['2026-12-13 20:35:01', '00:08:01', '重启后', ''])
    await r2.dispose()
  })

  it('开播时长格式', () => {
    expect(formatDuration(0)).toBe('00:00:00')
    expect(formatDuration(-5000)).toBe('00:00:00')
    expect(formatDuration((1 * 3600 + 23 * 60 + 45) * 1000 + 999)).toBe('01:23:45')
    expect(formatDuration(100 * 3600 * 1000)).toBe('100:00:00')
  })

  it('超过 30 分钟再开：新文件', async () => {
    const r1 = make()
    r1.setLive(T0, 'seen')
    r1.push({ at: T0, text: 'a', sentenceId: 'a' })
    await r1.dispose()
    clock = T0 + 31 * MIN
    const r2 = make()
    r2.setLive(clock, 'seen')
    r2.push({ at: clock, text: 'b', sentenceId: 'b' })
    await r2.flush()
    expect(csvFiles()).toEqual(['话术-20261213-2030.csv', '话术-20261213-2101.csv'])
    await r2.dispose()
  })

  it('空档：开播后第一句、两句之间、下播前超过 3 分钟都插一行', async () => {
    const r = make()
    r.setLive(T0, 'page')
    r.push({ at: T0 + 4 * MIN, text: '一', sentenceId: 'a' })
    r.push({ at: T0 + 6 * MIN, text: '二', sentenceId: 'b' }) // 隔 2 分钟：不插
    r.push({ at: T0 + 16 * MIN + 30_000, text: '三', sentenceId: 'c' })
    clock = T0 + 30 * MIN
    r.setLive(undefined)
    await r.flush()
    expect(rowsOf('话术-20261213-2030.csv').slice(1).map((x) => x[2] || x[3])).toEqual([
      '开播时间 2026-12-13 20:30:00（页面读到的开播时间）',
      '（中间 4 分钟没有识别到语音）',
      '一',
      '二',
      '（中间 10 分钟没有识别到语音）',
      '三',
      '（下播前 13 分钟没有识别到语音）',
      '下播 2026-12-13 21:00:00，本场总时长 00:30:00'
    ])
    await r.dispose()
  })

  it('写失败：留在内存、只告警一次、定时重试，成功后解除', async () => {
    let failures = 3
    const real: TranscriptFs = (await import('node:fs/promises')) as unknown as TranscriptFs
    const fs: TranscriptFs = {
      mkdir: (p, o) => real.mkdir(p, o),
      appendFile: async (p, d) => {
        if (failures > 0) {
          failures--
          throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        }
        await real.appendFile(p, d)
      },
      writeFile: (p, d) => real.writeFile(p, d),
      readFile: (p, e) => real.readFile(p, e),
      stat: (p) => real.stat(p),
      readdir: (p) => real.readdir(p),
      unlink: (p) => real.unlink(p)
    }
    const onAlert = vi.fn()
    const onRecovered = vi.fn()
    const r = make({ fs, onAlert, onRecovered, retryMs: 20 })
    r.setLive(T0, 'page')
    r.push({ at: T0 + 1000, text: '一', sentenceId: 'a' })
    await r.flush()
    expect(onAlert).toHaveBeenCalledTimes(1)
    expect(onAlert.mock.calls[0]![0]).toContain('Excel')
    expect(onAlert.mock.calls[0]![0]).not.toContain('一')
    expect(r.getInfo()?.failing).toBe(true)
    r.push({ at: T0 + 2000, text: '二', sentenceId: 'b' })
    await r.flush()
    expect(onAlert).toHaveBeenCalledTimes(1)
    // 定时重试（不再手动 flush）
    await new Promise((resolve) => setTimeout(resolve, 120))
    await r.flush()
    expect(onRecovered).toHaveBeenCalledTimes(1)
    expect(sentencesOf('话术-20261213-2030.csv')).toEqual(['一', '二'])
    expect(r.getInfo()?.failing).toBe(false)
    await r.dispose()
  })

  it('目录都建不了也不抛错', async () => {
    const r = createTranscriptRecorder({ dir: join(dir, 'f.txt', 'x'), now: () => clock, heartbeatMs: 0, onAlert: vi.fn() })
    writeFileSync(join(dir, 'f.txt'), '')
    r.setLive(T0, 'page')
    expect(() => r.push({ at: T0, text: '一', sentenceId: 'a' })).not.toThrow()
    await expect(r.flush()).resolves.toBeUndefined()
    await r.dispose()
  })

  it('启动时清掉 90 天前的文件，别的文件不动', async () => {
    const old = '话术-20260901-2000.csv'
    const recent = '话术-20261201-2000.csv'
    const report = '话术-20260901-2000-2.json'
    for (const name of [old, report, recent, 'other.csv']) writeFileSync(join(dir, name), 'x')
    const oldTime = (T0 - 91 * 24 * 60 * MIN) / 1000
    utimesSync(join(dir, old), oldTime, oldTime)
    utimesSync(join(dir, report), oldTime, oldTime)
    utimesSync(join(dir, 'other.csv'), oldTime, oldTime)
    const r = make()
    await r.flush()
    await expect(r.prune()).resolves.toBe(0)
    expect(readdirSync(dir).sort()).toEqual(['other.csv', recent])
    await r.dispose()
  })

  it('单个文件超过大小上限：换到 -2，只告警一次', async () => {
    const onAlert = vi.fn()
    const r = make({ maxFileBytes: 400, onAlert })
    r.setLive(T0, 'page')
    for (let i = 0; i < 30; i++) {
      r.push({ at: T0 + i * 1000, text: `这是第${i}句比较长的话术内容`, sentenceId: `s${i}` })
      await r.flush()
    }
    const files = csvFiles()
    expect(files).toContain('话术-20261213-2030.csv')
    expect(files).toContain('话术-20261213-2030-2.csv')
    expect(files).toContain('话术-20261213-2030-3.csv')
    expect(onAlert).toHaveBeenCalledTimes(1)
    expect(onAlert.mock.calls[0]![0]).toContain('话术-20261213-2030-2.csv')
    for (const f of files) {
      expect(readFileSync(join(dir, f), 'utf8').startsWith('﻿时间')).toBe(true)
      expect(readFileSync(join(dir, f)).length).toBeLessThanOrEqual(400)
    }
    expect(rowsOf('话术-20261213-2030-2.csv')[1]![3]).toContain('接上一个文件')
    const all = files.flatMap((f) => sentencesOf(f))
    expect(all).toHaveLength(30)
    await r.dispose()
  })
})

describe('话术记录的备注', () => {
  it('素材播放中和口令备注合在一起写', async () => {
    const r = make()
    r.setLive(T0, 'page')
    r.push({ at: T0 + 1000, text: '感谢下单8号链接', sentenceId: 'a', note: '提到 8 号链接，没触发讲解（在感谢、播报订单）' })
    r.push({ at: T0 + 2000, text: '讲解3号链接', sentenceId: 'b', duringMedia: true, note: '触发讲解 3 号链接' })
    await r.flush()
    expect(rowsOf('话术-20261213-2030.csv').slice(2).map((x) => x[3])).toEqual([
      '提到 8 号链接，没触发讲解（在感谢、播报订单）',
      '素材播放中；触发讲解 3 号链接'
    ])
    await r.dispose()
  })
})
