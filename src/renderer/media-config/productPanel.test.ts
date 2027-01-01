// @vitest-environment jsdom
/** “按商品找素材”面板：顶栏统一保存（onHandle）、选文件夹改草稿、产品信息表没接上时说清楚、测试结果 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WzkMediaApi } from '../../main/media/preloadApi'
import { defaultProductMediaSettings, type ProductMediaSettings } from '../../main/media/product/types'
import type { MediaStatus } from '../../main/media/types'
import { ProductMediaPanel } from './ProductMediaPanel'
import { describeCatalog, describeScan } from './productLogic'
import type { MediaPanelHandle } from './useMediaSettings'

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
  delete (window as { wzkMedia?: unknown }).wzkMedia
})

const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!

function fakeApi(status: Partial<MediaStatus> = {}) {
  const saved: ProductMediaSettings[] = []
  let update!: (s: Partial<MediaStatus>) => void
  const api = {
    getStatus: vi.fn(),
    onStatus: (l: (s: MediaStatus) => void) => {
      update = (next) => l({ paused: false, voiceTrigger: true, tts: { available: true }, playerOpen: true, ...next })
      update(status)
      return () => undefined
    },
    productGetSettings: vi.fn(async () => defaultProductMediaSettings()),
    productSaveSettings: vi.fn(async (s: ProductMediaSettings) => {
      saved.push(s)
      return { ok: true, settings: s, errors: [], warnings: [] }
    }),
    onProductSettings: () => () => undefined,
    productImportCatalog: vi.fn(async () => true),
    productChooseFolder: vi.fn(async () => ({ ok: true, folder: 'D:\\货号素材' })),
    productRescan: vi.fn(async () => ({ folder: '', scanning: false, codes: 0, files: 0 })),
    productTest: vi.fn(async () => ({
      ok: true,
      message: '会播“ABC123/上脚.mp4”',
      cartIndex: 3,
      title: '男款跑鞋',
      matchedBy: 'title' as const,
      styleNo: 'ABC123',
      skus: [],
      groups: [{ code: 'ABC123', kind: 'spu' as const, files: [{ name: 'ABC123/上脚.mp4', types: ['上脚效果'] }] }],
      chosen: 'ABC123/上脚.mp4'
    }))
  }
  window.wzkMedia = api as unknown as WzkMediaApi
  return { api, saved, update: (next: Partial<MediaStatus>) => update(next) }
}

async function render(props: Parameters<typeof ProductMediaPanel>[0] = {}) {
  await act(async () => {
    root.render(h(ProductMediaPanel, props))
  })
  await act(async () => undefined)
}

describe('按商品找素材面板', () => {
  it('没有 window.wzkMedia 不报错', async () => {
    await render()
    expect(host.textContent).toContain('接口没接上')
  })
  it('传了 onHandle：不显示自己的保存按钮；改了以后 handle 是 dirty，顶栏点保存就存这一份', async () => {
    const { saved, api } = fakeApi()
    let handle: MediaPanelHandle | null = null
    await render({ onHandle: (x) => (handle = x) })
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === '保存')).toBe(false)
    expect(handle!.dirty).toBe(false)
    expect(button('重新扫描')).toBeUndefined()
    expect(button('选文件夹').disabled).toBe(false)
    expect(host.textContent).toContain('还没选货号素材文件夹')
    await act(async () => button('选文件夹').click())
    expect(handle!.dirty).toBe(true)
    expect(host.textContent).toContain('点顶栏“保存”后自动扫描')
    expect(button('重新扫描')).toBeUndefined()
    expect(api.productRescan).not.toHaveBeenCalled()
    await act(async () => void (await handle!.save()))
    expect(saved.at(-1)!.source).toBe('local')
    expect(saved.at(-1)!.folder).toBe('D:\\货号素材')
    expect(handle!.dirty).toBe(false)
    expect(host.textContent).not.toContain('还没选文件夹')
    await act(async () => button('重新扫描').click())
    expect(api.productRescan).toHaveBeenCalledOnce()
  })
  it('读不了的目录可以重扫，也能换目录。选了新路径后隐藏旧结果，放弃修改后恢复', async () => {
    const folder = 'D:\\旧目录'
    const { api } = fakeApi({ product: { enabled: false, catalog: { connected: false, count: 0 }, scan: { folder, error: '旧目录读不了', scanning: false, files: 0, codes: 0 } } })
    api.productGetSettings.mockResolvedValue({ ...defaultProductMediaSettings(), folder })
    await render()
    expect(host.textContent).toContain('旧目录读不了')
    expect(host.textContent).toContain('恢复访问')
    await act(async () => button('重新扫描').click())
    expect(api.productRescan).toHaveBeenCalledOnce()
    await act(async () => button('选文件夹').click())
    expect(host.textContent).not.toContain('旧目录读不了')
    expect(button('重新扫描')).toBeUndefined()
    await act(async () => button('放弃修改').click())
    expect(host.textContent).toContain('旧目录读不了')
    expect(button('重新扫描').disabled).toBe(false)
  })
  it('扫描期间不允许重复发起扫描', async () => {
    const folder = 'D:\\素材'
    const { api } = fakeApi({ product: { enabled: false, catalog: { connected: false, count: 0 }, scan: { folder, scanning: true, files: 0, codes: 0 } } })
    api.productGetSettings.mockResolvedValue({ ...defaultProductMediaSettings(), folder })
    await render()
    expect(button('扫描中').disabled).toBe(true)
    expect(button('选文件夹').disabled).toBe(false)
  })
  it('已扫到视频但没有商品匹配，提示核对货号，仍可重新扫描', async () => {
    const folder = 'D:\\素材'
    const { api } = fakeApi({ product: { enabled: true, catalog: { connected: true, count: 2 }, scan: { folder, scanning: false, at: 1, files: 1, codes: 1, productsWithMedia: 0 } } })
    api.productGetSettings.mockResolvedValue({ ...defaultProductMediaSettings(), folder, enabled: true })
    await render()
    expect(host.textContent).toContain('扫到了文件，但没有匹配到商品')
    expect(button('重新扫描').disabled).toBe(false)
  })
  it('默认选 OBS，启用才要求场景和媒体源，也能改用窗口保存', async () => {
    const { saved } = fakeApi()
    await render()
    const toggle = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    const routes = host.querySelectorAll<HTMLInputElement>('input[name="pm-play-mode"]')
    expect(routes[1]!.checked).toBe(true)
    expect(host.querySelector('input[list="pm-obs-scenes"]')?.classList.contains('invalid')).toBe(false)
    expect(host.textContent).not.toContain('OBS 连接没打开')
    await act(async () => toggle.click())
    expect(host.textContent).toContain('要填切到哪个场景')
    expect(host.textContent).toContain('要填场景里媒体源的名字')
    await act(async () => routes[0]!.click())
    await act(async () => button('保存').click())
    expect(saved.at(-1)).toMatchObject({ enabled: true, playMode: 'window' })
  })
  it('产品信息表没接上时写明会提示“没有相关素材”；接上了显示款数', async () => {
    fakeApi()
    await render()
    expect(host.textContent).toContain('产品信息表还没接上')
    expect(describeCatalog({ connected: true, count: 12, source: '商品.xlsx' }).text).toContain('12 款（商品.xlsx）')
    expect(describeCatalog({ connected: true, count: 0 }).ok).toBe(false)
  })
  it('测试：显示查到的货号、素材和会播哪个', async () => {
    const { api } = fakeApi()
    await render()
    await act(async () => button('查一下').click())
    expect(api.productTest).toHaveBeenCalledWith({ text: '播一下上脚效果视频' })
    expect(host.textContent).toContain('会播“ABC123/上脚.mp4”')
    expect(host.textContent).toContain('按标题在产品信息表里对上了')
    expect(host.textContent).toContain('← 会播这个')
  })
  it('扫描概况的说法', () => {
    expect(describeScan(undefined)).toContain('还没扫描')
    expect(describeScan({ folder: '/x', scanning: false, at: 1, files: 0, codes: 0 })).toContain('文件格式')
    expect(describeScan({ folder: '/x', scanning: true, codes: 0, files: 0 })).toBe('正在扫描…')
    expect(describeScan({ folder: '/x', scanning: false, at: 0, codes: 2, files: 5, productsWithMedia: 1 })).toContain('扫到 2 个货号、5 个文件；产品信息表里有 1 款有素材')
  })
})

describe('货号素材来源', () => {
  const choose = (source: string) => {
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="素材来源"]')!
    select.value = source
    select.dispatchEvent(new Event('change', { bubbles: true }))
  }
  const product = { enabled: true, catalog: { connected: true, count: 2 }, sync: { phase: 'offline' as const, files: 4, bytes: 900 }, usingCache: true }
  const folder = 'D:\\货号素材'
  const localScan = { folder, scanning: false, at: 1, files: 1, codes: 1 }

  it('首次同步发布空清单后，清除之前查到的本地文件', async () => {
    const { api, update } = fakeApi({ product: { ...product, usingCache: false, sync: { phase: 'unpaired', files: 0, bytes: 0 }, scan: localScan } })
    api.productGetSettings.mockResolvedValue({ ...defaultProductMediaSettings(), folder })
    await render()
    await act(async () => button('查一下').click())
    expect(host.textContent).toContain('会播“ABC123/上脚.mp4”')
    await act(async () => update({ product: { ...product, sync: { phase: 'ready', files: 0, bytes: 0 }, scan: { folder: '', scanning: false, at: 2, codes: 0, files: 0 } } }))
    expect(host.textContent).toContain('已缓存 0 个文件')
    expect(host.textContent).not.toContain('上脚.mp4')
  })

  it.each(['发布新扫描', '切换来源'])('刷新进度保留预览，%s后清除预览并忽略旧查询', async (change) => {
    const cached = { ...product, scan: { ...localScan, folder: '' } }
    const { api, update } = fakeApi({ product: cached })
    await render()
    await act(async () => button('查一下').click())
    await act(async () => update({ product: { ...cached, sync: { ...product.sync, phase: 'downloading', done: 1, total: 2 } } }))
    expect(host.textContent).toContain('← 会播这个')
    const old = await api.productTest.mock.results[0]!.value
    let finish!: () => void
    api.productTest.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve(old) }))
    await act(async () => button('查一下').click())
    if (change === '切换来源') await act(async () => choose('local'))
    else await act(async () => update({ product: { ...cached, scan: { ...cached.scan, at: 2 } } }))
    expect(host.textContent).not.toContain('上脚.mp4')
    await act(async () => finish())
    expect(host.textContent).not.toContain('上脚.mp4')
    expect(button('查一下').disabled).toBe(false)
  })

  it('首次同步前区分本地扫描中、读取失败和空目录，已缓存空清单后只提示同步错误', async () => {
    const pending = { ...product, usingCache: false, sync: { ...product.sync, files: 0, bytes: 0 } }
    const scan = { folder, scanning: false, files: 0, codes: 0 }
    const { api, update } = fakeApi({ product: pending })
    api.productGetSettings.mockResolvedValue({ ...defaultProductMediaSettings(), folder })
    await render()
    expect(host.textContent).toContain('本地文件夹尚未扫描')
    await act(async () => update({ product: { ...pending, scan: { ...scan, scanning: true } } }))
    expect(host.textContent).toContain('正在扫描本地文件夹')
    await act(async () => update({ product: { ...pending, scan: { ...scan, error: '目录不可读' } } }))
    expect(host.textContent).toContain('请检查文件夹位置和读取权限')
    expect(host.textContent).not.toContain('仍用本地文件夹')
    await act(async () => update({ product: { ...pending, scan: { ...scan, at: 2 } } }))
    expect(host.textContent).toContain('本地文件夹没有可用素材')
    await act(async () => update({ product: { ...product, scan: { ...scan, folder: '', at: 3 }, sync: { phase: 'error', files: 0, bytes: 0, error: '素材校验失败，请重扫后重试' } } }))
    expect(host.textContent).toContain('素材校验失败')
    expect(host.textContent).toContain('已缓存 0 个文件')
    expect(host.textContent).not.toContain('仍用本地文件夹')
  })

  it.each([['0.5', 0.5], ['0.1', 0.5], ['20', 20], ['21', 20]] as const)('直播限速 %s 保存为 %s，刷新进度保留草稿且不固定来源', async (input, expected) => {
    const { api, saved, update } = fakeApi({ product })
    api.productGetSettings.mockResolvedValue({ ...defaultProductMediaSettings(), enabled: true, playMode: 'window' })
    await render()
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="素材来源"]')?.value).toBe('admin')
    expect(host.textContent).toContain('后台离线')
    expect(host.textContent).toContain('已缓存 4 个文件')
    expect(host.textContent).not.toContain('还没选')
    expect(button('保存').disabled).toBe(true)
    const limit = host.querySelector<HTMLInputElement>('input[title="直播限速"]')!
    expect(limit.value).toBe('2')
    limit.focus()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(limit, input)
      limit.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => update({ product: { ...product, sync: { ...product.sync, phase: 'downloading', done: 7, total: 10 } } }))
    expect(host.textContent).toContain('70%')
    expect(document.activeElement).toBe(limit)
    await act(async () => update({ product: { ...product, usingCache: false, sync: { phase: 'unpaired', files: 0, bytes: 0 } } }))
    await act(async () => update({ product }))
    const restored = host.querySelector<HTMLInputElement>('input[title="直播限速"]')!
    await act(async () => {
      restored.focus()
      restored.blur()
    })
    expect(host.querySelector<HTMLInputElement>('input[title="直播限速"]')?.value).toBe(String(expected))
    await act(async () => button('保存').click())
    expect(saved.at(-1)?.liveLimitMBps).toBe(expected)
    expect(saved.at(-1)?.source).toBeUndefined()
  })

  it('首次失败保留本地，空缓存不误报为使用本地。切换来源保存前不能重扫，保存后保留目录', async () => {
    const { api, saved, update } = fakeApi({ product: { ...product, usingCache: false, scan: localScan, sync: { phase: 'error', error: '缓存空间不足，请清理磁盘后重试', files: 0, bytes: 0 } } })
    api.productGetSettings.mockResolvedValue({ ...defaultProductMediaSettings(), folder })
    await render()
    expect(host.textContent).toContain('缓存空间不足，请清理磁盘后重试')
    expect(host.textContent).toContain('仍用本地文件夹')
    await act(async () => button('重新同步').click())
    expect(api.productRescan).toHaveBeenCalledOnce()
    await act(async () => update({ product: { ...product, sync: { phase: 'ready', files: 0, bytes: 0 } } }))
    expect(host.textContent).toContain('已缓存 0 个文件')
    expect(host.textContent).not.toContain('仍用本地文件夹')
    await act(async () => choose('local'))
    expect(host.textContent).toContain(folder)
    expect(button('重新扫描')).toBeUndefined()
    expect(button('重新同步')).toBeUndefined()
    await act(async () => button('放弃修改').click())
    expect(button('重新同步').disabled).toBe(false)
    await act(async () => choose('local'))
    await act(async () => button('保存').click())
    expect(saved.at(-1)).toMatchObject({ source: 'local', folder })
    await act(async () => update({ product: { ...product, usingCache: false, sync: { phase: 'local', files: 0, bytes: 0 } } }))
    await act(async () => button('重新扫描').click())
    expect(api.productRescan).toHaveBeenCalledTimes(2)
    await act(async () => choose('admin'))
    expect(button('重新同步')).toBeUndefined()
    await act(async () => button('保存').click())
    expect(saved.at(-1)).toMatchObject({ source: 'admin', folder })
  })

  it.each(['unsupported', 'unpaired'] as const)('%s 未固定来源，保留原本地入口', async (phase) => {
    fakeApi({ product: { ...product, usingCache: false, sync: { phase, files: 0, bytes: 0 } } })
    await render()
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="素材来源"]')?.value).toBe('local')
    expect(button('选文件夹').disabled).toBe(false)
    expect(button('保存').disabled).toBe(true)
  })
})
