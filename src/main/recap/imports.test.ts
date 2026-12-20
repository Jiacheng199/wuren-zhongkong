import { mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRecapService } from './index'
import { createReportImports, readImported } from './imports'
import { parseSpendFiles } from './spend'
import { createTranscriptRecorder } from '../voice/transcript'

const start = new Date(2026, 11, 20, 11).getTime()
const end = start + 3600000
let dir: string
let path: string
const make = () => createRecapService({ transcriptDir: dir, logDir: dir, liveFile: () => undefined })
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wzk-import-'))
  path = join(dir, '直播经营.csv')
  await writeFile(path, '敏感原文')
  const tr = createTranscriptRecorder({ dir, now: () => end })
  tr.setLive(start, 'page')
  await make().finish(tr.setLive(undefined)!, undefined)
  await tr.dispose()
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('手选报表', () => {
  it('只保存确认后的指标，取消、重导、错场、过期预览和重启互不影响', async () => {
    const [s] = await make().list()
    const id = s!.id
    const identity = { startedAt: start, endedAt: end, timezone: 'Asia/Shanghai', shopId: 'shop328', roomId: 'r653' }
    const meta = { sessionId: id, from: start, to: end, status: 'ok' as const, note: '支付', source: '测试' }
    let orders = 0
    const api = createReportImports(dir, make(), {
      business: async (_, files) => {
        expect(files[0]!.bytes.toString()).toBe('敏感原文')
        return { identity, data: { ...meta, orders, raw: '敏感原文' } }
      },
      spend: async () => ({ identity, data: { ...meta, spendYuan: 100, roi: 2 } })
    })
    const pick = () => api.preview(id, 'business', [path])
    const first = await pick()
    expect(first.figures).toContain('0 单')
    expect(await readImported(dir, s!)).toBeUndefined()
    await api.finish(id, first.token, false)
    await expect(api.finish(id, first.token, true)).rejects.toThrow('过期')
    const next = await pick()
    await expect(api.finish('另一场', next.token, true)).rejects.toThrow('过期')
    await api.finish(id, next.token, true)
    expect((await make().get(id))?.business?.orders).toBe(0)
    const raw = await readFile(join(dir, id + '.import.json'), 'utf8')
    expect(raw).not.toMatch(/shop328|r653|敏感原文|直播经营.csv/)
    const other = await api.preview(id, 'spend', [path])
    await api.finish(id, other.token, true)
    orders = 7
    const replacement = await pick()
    expect(replacement.replacing).toBe(true)
    await api.finish(id, replacement.token, true)
    expect(await make().get(id)).toMatchObject({ business: { orders: 7 }, spend: { spendYuan: 100 } })
    identity.roomId = 'r987'
    await expect(pick()).rejects.toThrow('直播间')
    identity.endedAt = start + 60000
    await expect(pick()).rejects.toThrow('时间')
    expect((await make().get(id))?.business?.orders).toBe(7)
    const file = join(dir, id + '.import.json')
    const bad = JSON.parse(await readFile(file, 'utf8'))
    bad.business.orders = '7'
    await writeFile(file, JSON.stringify(bad))
    expect((await make().get(id))?.importError).toContain('损坏')
  })

  it('本机中途开始记录时，拒绝覆盖前一场的整段报表', async () => {
    const [current] = await make().list()
    const file = join(dir, current!.id + '.json')
    const saved = JSON.parse(await readFile(file, 'utf8'))
    await writeFile(file, JSON.stringify({ ...saved, source: 'seen' }))
    const earlier = { ...current, id: '话术-20261220-0900', startedAt: start - 7200000, endedAt: start - 3600000 }
    await writeFile(join(dir, earlier.id + '.json'), JSON.stringify({ ...saved, session: earlier }))
    const api = createReportImports(dir, make(), {
      spend: parseSpendFiles,
      business: async () => ({
        identity: { startedAt: earlier.startedAt, endedAt: end, timezone: 'Asia/Shanghai', shopId: '1234' },
        data: { sessionId: current!.id, from: start, to: end, status: 'ok', note: '', source: '测试', orders: 0 }
      })
    })
    await expect(api.preview(current!.id, 'business', [path])).rejects.toThrow('重叠')
  })

  it('不接受不明主体、越界路径、软链、超限、重复文件和错误类型', async () => {
    const [s] = await make().list()
    const api = createReportImports(dir, make(), {
      spend: parseSpendFiles,
      business: async () => ({
        identity: { startedAt: start, endedAt: end, timezone: 'Asia/Shanghai' },
        data: { sessionId: s!.id, from: start, to: end, status: 'ok', note: '', source: '测试', orders: 1 }
      })
    })
    const pick = (...paths: string[]) => api.preview(s!.id, 'business', paths)
    await expect(pick(path)).rejects.toThrow('店铺')
    await expect(api.preview('../x', 'business', [path])).rejects.toThrow('场次')
    await expect(pick(path, path)).rejects.toThrow('重复')
    await expect(pick('a.xlsm')).rejects.toThrow('CSV')
    const link = join(dir, 'link.csv')
    if (process.platform !== 'win32') {
      await symlink(path, link)
      await expect(pick(link)).rejects.toThrow('普通文件')
    }
    await truncate(path, 8 * 1024 * 1024 + 1)
    await expect(pick(path)).rejects.toThrow('8 MB')
    await writeFile(join(dir, s!.id + '.import.json'), '{')
    expect((await make().get(s!.id))?.importError).toContain('损坏')
    await expect(pick(path)).rejects.toThrow('保留')
  })
})
