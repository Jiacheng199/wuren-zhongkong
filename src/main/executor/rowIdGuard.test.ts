/** 护栏：行标识就算是抖店商品 ID，也只用来查产品资料；跨页核对、点击前核对不认它（CLAUDE.md 第 21 条，RD-0092） */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ActionRecord } from '@shared/types'
import type { PageSnapshotEx } from '../../preload/page/protocol'
import { automaticCart } from './autoCart'
import type { PageBridgeEx } from './bridge'
import { checkPair, liveKey } from './pairedExplain'
import { attachCartSweeper, connectPageToEngine } from './wire'

afterEach(() => { vi.useRealTimers() })

const rowId = '3800000000000000001'
const page: PageSnapshotEx = {
  at: 1, url: 'file:///mock', page: 'liveConsole', loggedIn: true, live: true, grants: [], missing: [],
  liveIdentity: { account: 'a', shop: 's', room: 'r' },
  cart: [{ cartIndex: 8, pageRowId: rowId, title: '方巾', explaining: false }]
}
const record: ActionRecord = {
  id: 'a', kind: 'explain', cartIndex: 8, feature: 'F2', level: 'auto', reason: { type: 'voice', text: '8 号链接', verb: '讲解', cartIndex: 8 },
  summary: '', createdAt: 1, statusAt: 1, status: 'executing'
}

it('两页都只有行标识、一模一样：跨页核对照样拒绝', () => {
  for (const r of [record, { ...record, productId: rowId }, { ...record, pageTarget: { rowId, title: '方巾' } }]) {
    expect(() => checkPair(page, page, liveKey(page)!, r)).toThrow('8 号缺少稳定商品编号')
  }
})

it('商品列表只有行标识：不开另一页去补读，运营点“读全部商品”也不开', async () => {
  vi.useFakeTimers()
  const snap: PageSnapshotEx = { ...page, cartPartial: true, cartTotalEstimate: 3, cart: [{ cartIndex: 1, pageRowId: rowId, title: '方巾', explaining: false }] }
  const source = { getSnapshot: async () => snap, onSnapshot: () => vi.fn(), onManualAction: () => vi.fn(), scrollAt: vi.fn() } as unknown as PageBridgeEx
  const connection = connectPageToEngine(source, { reportPage: vi.fn(), raiseAlert: vi.fn(), clearAlert: vi.fn(), noteManualAction: vi.fn() })
  const reader = vi.fn(() => ({ getSnapshot: async () => snap, cartView: async () => ({ rows: snap.cart, atStart: true, atEnd: true }) }))
  const background = { reader, current: () => true, onNavigation: () => vi.fn(), originalOnly: () => false, work: { allowed: () => false, lease: async () => () => false } }
  const sweeper = automaticCart(source, background as unknown as Parameters<typeof automaticCart>[1], connection, attachCartSweeper({ bridge: source, connection }), () => false)
  connection.ingest(snap)
  await vi.advanceTimersByTimeAsync(3000)
  expect((await sweeper.readAll()).status).toBe('stopped')
  expect(reader).not.toHaveBeenCalled()
  sweeper.stop()
})

/** 除了整行的注释，哪里写了都算：换行引入、改名引入也查得到 */
const mentions = (file: string): boolean =>
  readFileSync(file, 'utf8').split('\n').some((line) => !/^\s*(\/\/|\/?\*)/.test(line) && line.includes('pageProductId'))

it('决定点哪里的代码里不用 pageProductId', () => {
  const src = join(__dirname, '..', '..')
  const files = ['main/executor', 'main/engine', 'main/voice', 'main/timeline', 'preload/page'].flatMap((dir) =>
    readdirSync(join(src, dir)).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).map((f) => join(src, dir, f)))
  expect(files.length).toBeGreaterThan(20)
  expect(files.filter(mentions)).toEqual([])
  // 查法本身有效：查产品资料的文件里查得到
  expect(mentions(join(src, 'main/comments/sessionProducts.ts'))).toBe(true)
})
