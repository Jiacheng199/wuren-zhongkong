// @vitest-environment jsdom
/** 素材设置里的“货号素材”一块：概况显示、列名认不出时让运营指定、测试结果 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WzkMediaApi } from '../../main/media/preloadApi'
import { defaultProductMediaSettings, type ProductMediaSettings, type ProductMediaView } from '../../main/media/product/types'
import { describeScan, describeTable, parseWords } from './logic'
import { ProductMediaSection } from './ProductMediaSection'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!

function api(patch: Partial<WzkMediaApi> = {}): WzkMediaApi {
  return {
    productChooseTable: vi.fn(async () => ({ ok: false, message: '认不出列', needsMapping: { fileName: 'a.xlsx', headers: ['编号', '款式'], detected: {}, missing: '认不出「商品 ID」列' } })),
    productApplyColumns: vi.fn(async () => ({ ok: true })),
    productReimport: vi.fn(async () => ({ ok: true })),
    productChooseFolder: vi.fn(async () => ({ ok: true, folder: 'D:\\货号素材' })),
    productRescan: vi.fn(async () => ({ folder: '', scanning: false, codes: 0, files: 0 })),
    productTest: vi.fn(async () => ({
      ok: true,
      message: '会播“ABC123/上脚.mp4”',
      productId: '1001',
      spu: 'ABC123',
      skus: [],
      groups: [{ code: 'ABC123', kind: 'spu' as const, files: [{ name: 'ABC123/上脚.mp4', types: ['上脚效果'] }] }],
      chosen: 'ABC123/上脚.mp4'
    })),
    ...patch
  } as WzkMediaApi
}

async function render(props: { a: WzkMediaApi; value?: ProductMediaSettings; status?: ProductMediaView; onChange?: (v: ProductMediaSettings) => void }) {
  await act(async () => {
    root.render(h(ProductMediaSection, { api: props.a, value: props.value ?? defaultProductMediaSettings(), savedFolder: props.value?.folder ?? '', status: props.status, obsEnabled: false, onChange: props.onChange ?? (() => undefined) }))
  })
}

describe('货号素材设置', () => {
  it('列名认不出：出现下拉框让运营指定，选好后按指定的列导入', async () => {
    const a = api()
    await render({ a })
    await act(async () => button('选文件导入').click())
    expect(host.textContent).toContain('认不出「商品 ID」列')
    const selects = host.querySelectorAll<HTMLSelectElement>('.mc-mapper select')
    expect(selects).toHaveLength(4)
    expect(button('按这样导入').disabled).toBe(true)
    await act(async () => {
      selects[0]!.value = '编号'
      selects[0]!.dispatchEvent(new Event('change', { bubbles: true }))
      selects[1]!.value = '款式'
      selects[1]!.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => button('按这样导入').click())
    expect(a.productApplyColumns).toHaveBeenCalledWith({ productId: '编号', spu: '款式' })
    expect(host.querySelector('.mc-mapper')).toBeNull()
    expect(host.textContent).toContain('导入好了')
  })
  it('选文件夹改的是草稿（保存后才扫描）', async () => {
    const changes: ProductMediaSettings[] = []
    await render({ a: api(), onChange: (v) => changes.push(v) })
    await act(async () => button('选文件夹').click())
    expect(changes.at(-1)!.folder).toBe('D:\\货号素材')
  })
  it('测试：显示查到的货号、素材和会播哪个', async () => {
    const a = api()
    await render({ a })
    await act(async () => button('查一下').click())
    expect(a.productTest).toHaveBeenCalledWith({ text: '给大家看一下上脚效果' })
    expect(host.textContent).toContain('会播“ABC123/上脚.mp4”')
    expect(host.textContent).toContain('SPU 货号 ABC123')
    expect(host.textContent).toContain('← 会播这个')
  })
  it('概况的说法', () => {
    expect(describeTable(undefined)).toBe('还没导入')
    expect(describeTable({ originalName: 'a.xlsx', sourcePath: '/a.xlsx', importedAt: 0, rowCount: 5, productCount: 3, skuCount: 4, columns: { productId: '商品ID', spu: '款号' }, warnings: [] })).toContain('5 行，3 个商品、4 个 SKU 货号')
    expect(describeScan({ folder: '/x', scanning: true, codes: 0, files: 0 })).toBe('正在扫描…')
    expect(describeScan({ folder: '/x', scanning: false, at: 0, codes: 2, files: 5, productsWithMedia: 1 })).toContain('扫到 2 个货号、5 个文件；产品信息表里有 1 个商品有素材')
    expect(parseWords('上脚、试穿, 穿上 上脚')).toEqual(['上脚', '试穿', '穿上'])
  })
})
