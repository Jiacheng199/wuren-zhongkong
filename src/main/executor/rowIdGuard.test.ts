/** 护栏：行标识就算是抖店商品 ID，也只用来查产品资料；跨页核对、点击前核对不认它（CLAUDE.md 第 21 条，RD-0092） */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { ActionRecord } from '@shared/types'
import type { PageSnapshotEx } from '../../preload/page/protocol'
import { checkPair, liveKey } from './pairedExplain'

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

it('决定点哪里的代码里不用 pageProductId', () => {
  const src = join(__dirname, '..', '..')
  const files = ['main/executor', 'main/engine', 'main/voice', 'main/timeline', 'preload/page'].flatMap((dir) =>
    readdirSync(join(src, dir)).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).map((f) => join(src, dir, f)))
  expect(files.length).toBeGreaterThan(20)
  for (const f of files) expect(readFileSync(f, 'utf8'), f).not.toMatch(/import[^;\n]*pageProductId/)
})
