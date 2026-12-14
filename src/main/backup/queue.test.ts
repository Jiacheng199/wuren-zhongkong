import { appendFileSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createBackupQueue, type SessionState } from './queue'
import { findLogOffset, listLogFiles, readNew, routeLogLines, splitByLines } from './tail'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wzk-backup-queue-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const session = (id: string, extra: Partial<SessionState> = {}): SessionState => ({
  v: 1,
  id,
  keyPrefix: `p/2026-12-14/dev/${id}`,
  startedAt: 1,
  liveStartedAt: 1,
  lastActiveAt: 1,
  nextSeq: 1,
  logFrom: 0,
  sources: {},
  streams: {},
  about: {},
  infoUploaded: false,
  infoDirty: false,
  publicChecked: false,
  ...extra
})

describe('本机队列', () => {
  it('写进去的批按序号排，重开后还在', () => {
    const q = createBackupQueue({ dir })
    const s = session('20261214-200000')
    q.create(s)
    q.addChunks(s, [
      { stream: 'log', data: Buffer.from('a\n') },
      { stream: 'transcript', data: Buffer.from('bb\n') },
      { stream: 'log', data: Buffer.alloc(0) }
    ])
    q.save(s)
    expect(s.nextSeq).toBe(3)
    expect(s.streams.log).toMatchObject({ spooled: 2 })
    expect(q.totals()).toEqual({ bytes: 5, chunks: 2 })

    const again = createBackupQueue({ dir })
    expect(again.sessions().map((x) => x.id)).toEqual(['20261214-200000'])
    const first = again.firstChunk('20261214-200000')!
    expect(first).toMatchObject({ seq: 1, stream: 'log', bytes: 2 })
    expect(again.read(first)!.toString()).toBe('a\n')
    again.deleteChunk(first)
    expect(again.firstChunk('20261214-200000')).toMatchObject({ seq: 2, stream: 'transcript' })
    expect(again.totals()).toEqual({ bytes: 3, chunks: 1 })
  })

  it('写了批、没来得及存进度就崩溃：来自文件的批删掉（会重新读出来），来自内存的批留着', () => {
    const q = createBackupQueue({ dir })
    const s = session('20261214-200000')
    q.create(s)
    q.addChunks(s, [{ stream: 'log', data: Buffer.from('已存进度\n') }])
    q.save(s)
    // 下面这两批写了文件，但没有 save
    q.addChunks(s, [
      { stream: 'comments', data: Buffer.from('评论\n') },
      { stream: 'errors', data: Buffer.from('{"崩溃":1}\n') }
    ])

    const again = createBackupQueue({ dir })
    const state = again.get('20261214-200000')!
    const left: string[] = []
    for (let c = again.firstChunk(state.id); c; c = again.firstChunk(state.id)) {
      left.push(`${c.seq}:${c.stream}`)
      again.deleteChunk(c)
    }
    expect(left).toEqual(['1:log', '3:errors'])
    expect(state.nextSeq).toBe(4)
    expect(state.streams.comments).toBeUndefined()
    expect(state.streams.errors).toMatchObject({ spooled: Buffer.byteLength('{"崩溃":1}\n') })
  })

  it('超过上限：丢最旧的批，记下丢了多少', () => {
    const q = createBackupQueue({ dir, maxBytes: 25 })
    const old = session('20261214-100000')
    const cur = session('20261214-200000')
    q.create(old)
    q.create(cur)
    q.addChunks(old, [{ stream: 'log', data: Buffer.alloc(10, 'a') }])
    q.addChunks(cur, [
      { stream: 'log', data: Buffer.alloc(10, 'b') },
      { stream: 'transcript', data: Buffer.alloc(10, 'c') }
    ])
    expect(q.enforceCap()).toEqual([{ sessionId: '20261214-100000', stream: 'log', bytes: 10 }])
    expect(q.totals()).toEqual({ bytes: 20, chunks: 2 })
    expect(q.get('20261214-100000')!.streams.log).toMatchObject({ dropped: 10 })
    q.addChunks(cur, [{ stream: 'log', data: Buffer.alloc(20, 'd') }])
    expect(q.enforceCap().map((d) => d.stream)).toEqual(['log', 'transcript'])
    expect(q.firstChunk('20261214-200000')).toMatchObject({ seq: 3 })
    expect(q.enforceCap()).toEqual([])
  })

  it('整场删掉；进度文件坏了的目录启动时清掉', () => {
    const q = createBackupQueue({ dir })
    const s = session('20261214-200000')
    q.create(s)
    q.addChunks(s, [{ stream: 'log', data: Buffer.from('12345') }])
    expect(q.remove(s.id)).toBe(5)
    expect(existsSync(join(dir, s.id))).toBe(false)

    const bad = session('20261214-210000')
    q.create(bad)
    writeFileSync(join(dir, bad.id, 'state.json'), '{坏了')
    expect(createBackupQueue({ dir }).sessions()).toEqual([])
    expect(readdirSync(dir)).toEqual([])
  })

  it('同一个场次不能建两次', () => {
    const q = createBackupQueue({ dir })
    q.create(session('20261214-200000'))
    expect(() => q.create(session('20261214-200000'))).toThrow()
  })
})

describe('增量读文件', () => {
  it('只读新长出来的整行；半行等写完', () => {
    const f = join(dir, 'a.csv')
    writeFileSync(f, '第一行\n第二')
    const r1 = readNew(f, 0)!
    expect(r1.data.toString()).toBe('第一行\n')
    appendFileSync(f, '行\n第三行\n')
    const r2 = readNew(f, r1.nextOffset)!
    expect(r2.data.toString()).toBe('第二行\n第三行\n')
    expect(readNew(f, r2.nextOffset)!.data.length).toBe(0)
  })

  it('收尾时连半行也读走', () => {
    const f = join(dir, 'a.csv')
    writeFileSync(f, '完整\n半行')
    expect(readNew(f, 0, { final: true })!.data.toString()).toBe('完整\n半行')
  })

  it('一次读不完：分几次，每次都切在整行上', () => {
    const f = join(dir, 'a.txt')
    writeFileSync(f, '一二三\n四五六\n七八九\n')
    const parts: string[] = []
    let offset = 0
    for (;;) {
      const r = readNew(f, offset, { maxBytes: 12 })!
      if (r.data.length === 0) break
      parts.push(r.data.toString())
      offset = r.nextOffset
    }
    expect(parts).toEqual(['一二三\n', '四五六\n', '七八九\n'])
  })

  it('一行比上限还长：从中间切，但不把一个汉字切成两半', () => {
    const f = join(dir, 'a.txt')
    writeFileSync(f, '一二三四五六七八九十\n')
    const r = readNew(f, 0, { maxBytes: 8 })!
    expect(r.data.toString()).toBe('一二')
    expect(r.more).toBe(true)
  })

  it('文件没有：返回 undefined；文件变短了：从头读', () => {
    expect(readNew(join(dir, '没有.txt'), 0)).toBeUndefined()
    const f = join(dir, 'a.txt')
    writeFileSync(f, '新内容\n')
    const r = readNew(f, 9999)!
    expect(r.reset).toBe(true)
    expect(r.data.toString()).toBe('新内容\n')
  })

  it('操作日志：找到某个时间之后的第一条从哪开始', () => {
    const f = join(dir, '2026-12-14.jsonl')
    const lines = [1000, 2000, 3000].map((at) => JSON.stringify({ at, kind: 'alert', summary: `第${at}` }) + '\n')
    writeFileSync(f, lines.join(''))
    expect(findLogOffset(f, 0)).toBe(0)
    expect(findLogOffset(f, 2000)).toBe(Buffer.byteLength(lines[0]!))
    expect(findLogOffset(f, 2500)).toBe(Buffer.byteLength(lines[0]! + lines[1]!))
    expect(findLogOffset(f, 9999)).toBe(Buffer.byteLength(lines.join('')))
    expect(findLogOffset(join(dir, '没有.jsonl'), 0)).toBe(0)
  })

  it('操作日志：只列不早于那一天的文件', () => {
    for (const day of ['2026-12-12', '2026-12-13', '2026-12-14']) writeFileSync(join(dir, `${day}.jsonl`), '')
    writeFileSync(join(dir, '别的.txt'), '')
    const from = new Date(2026, 11, 13, 23, 55).getTime()
    expect(listLogFiles(dir, from).map((f) => f.day)).toEqual(['2026-12-13', '2026-12-14'])
  })

  it('操作日志分拣：播放素材的另存一份；晚于截止时间的不要', () => {
    const a = JSON.stringify({ at: 1, kind: 'explain' }) + '\n'
    const b = JSON.stringify({ at: 2, kind: 'mediaCue' }) + '\n'
    const bad = '坏行\n'
    const c = JSON.stringify({ at: 9, kind: 'alert' }) + '\n'
    const all = routeLogLines(Buffer.from(a + b + bad + c))
    expect(all.log.toString()).toBe(a + b + bad + c)
    expect(all.media.toString()).toBe(b)
    expect(all.finished).toBe(false)
    const cut = routeLogLines(Buffer.from(a + b + bad + c), 5)
    expect(cut.log.toString()).toBe(a + b + bad)
    expect(cut.consumed).toBe(Buffer.byteLength(a + b + bad))
    expect(cut.finished).toBe(true)
  })

  it('大块按整行切小', () => {
    const data = Buffer.from('aaaa\nbbbb\ncccc\n')
    expect(splitByLines(data, 100).map(String)).toEqual(['aaaa\nbbbb\ncccc\n'])
    expect(splitByLines(data, 11).map(String)).toEqual(['aaaa\nbbbb\n', 'cccc\n'])
    expect(splitByLines(data, 3).map(String)).toEqual(['aaaa\n', 'bbbb\n', 'cccc\n'])
    expect(splitByLines(Buffer.alloc(0), 3)).toEqual([])
  })
})
