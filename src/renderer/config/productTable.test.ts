import { expect, it } from 'vitest'
import type { ProductTableStatus, ProductTableView } from '@shared/productCatalog'
import { describeProductTable } from './productTable'

const st: ProductTableStatus = { rev: 'a', syncedAt: 1, products: 46, listedWithoutId: 27, missingColumns: [], syncing: false }
const view = (p: Partial<ProductTableView>): ProductTableView => ({ link: 'ok', using: 'feishu', fileCount: 0, feishuCount: 46, feishu: st, ...p })

it('正常时说用的是飞书那份，提醒没填商品 ID 的行', () => {
  const t = describeProductTable(view({}))
  expect(t).toMatchObject({ ok: true, canSync: true, main: expect.stringContaining('46 个商品') })
  expect(t.notes).toEqual([expect.stringContaining('27 行')])
  expect(t.switchTo).toBeUndefined()
})
it('没配对、连不上、后台旧版、读失败都说清楚，不亮绿灯也不说正在更新', () => {
  expect(describeProductTable(view({ link: 'notPaired', using: 'none', feishuCount: 0, feishu: undefined }))).toMatchObject({ ok: false, canSync: false, notes: [expect.stringContaining('配对')] })
  expect(describeProductTable(view({ link: 'offline' })).notes).toEqual([expect.stringContaining('先用上次收到的')])
  expect(describeProductTable(view({ link: 'oldAdmin', feishu: undefined })).notes[0]).toContain('旧版')
  expect(describeProductTable(view({ feishu: { ...st, listedWithoutId: 0, error: '连不上飞书，稍后自动再试' } })).notes).toEqual([expect.stringContaining('先用原来那份')])
})
it('本机导入过的可以换来换去；正在同步时不能再点', () => {
  expect(describeProductTable(view({ using: 'file', fileCount: 3 })).switchTo).toBe('feishu')
  expect(describeProductTable(view({ fileCount: 3 })).switchTo).toBe('file')
  expect(describeProductTable(view({ feishu: { ...st, syncing: true } })).canSync).toBe(false)
})
