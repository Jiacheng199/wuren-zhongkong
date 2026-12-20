// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defaultConfig } from '../../main/config/sanitize'
import { defaultProductMediaSettings, type ProductMediaSettings } from '../../main/media/product/types'
import { settingsWith } from '../../main/media/testkit'
import type { MediaCueSettings } from '../../main/media/types'
import { App } from './App'

let host: HTMLDivElement
let root: Root
const mediaSave = vi.fn(async (settings: MediaCueSettings) => ({ ok: true, settings, errors: [], warnings: [] }))
const productSave = vi.fn(async (settings: ProductMediaSettings) => ({ ok: true, settings, errors: [] as { message: string }[], warnings: [] }))
const closeWindow = vi.fn(async () => undefined)
let askUnsaved: () => string | null = () => null
const click = (el: HTMLElement) => act(async () => el.click())
const tab = (name: string) => host.querySelector<HTMLButtonElement>(`[data-tab="${name}"]`)!
const productSwitch = () => host.querySelector<HTMLInputElement>('.product-media-panel input[type="checkbox"]')!
const save = () => host.querySelector<HTMLButtonElement>('.topbar .save .primary')!
const status = () => host.querySelector('.save-state')!.textContent

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const subscribe = () => () => undefined
  vi.stubGlobal('wzk', {
    takeConfigSection: async () => null, onConfigSection: subscribe, configSectionChanged: vi.fn(),
    getConfig: async () => defaultConfig(), onConfig: subscribe,
    closeWindow,
    onUnsavedAsk: (listener: () => string | null) => {
      askUnsaved = listener
      return () => undefined
    }
  })
  vi.stubGlobal('wzkMedia', {
    getSettings: async () => settingsWith([]), saveSettings: mediaSave, onSettings: subscribe,
    productGetSettings: async () => defaultProductMediaSettings(), productSaveSettings: productSave, onProductSettings: subscribe,
    productChooseFolder: async () => ({ ok: true, folder: 'D:/素材' }),
    listOutputs: async () => [], onStatus: subscribe
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => root.render(h(App)))
  host.querySelector('main')!.scrollTo = vi.fn()
  await click(tab('media'))
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

it('只改货号也有未保存标记；切走后顶栏仍能放弃或保存', async () => {
  expect(host.querySelector('.product-media-panel .primary')?.textContent).not.toBe('保存')
  await click(productSwitch())
  expect(tab('media').querySelector('.dot')).toBeTruthy()
  expect(status()).toContain('有没保存的修改')
  // 开播配置在主窗口里打开：点“关闭”先问，不直接收起；运营关主窗口时主进程来问，拿到同一句提醒
  await click(host.querySelector<HTMLButtonElement>('.topbar .panel-close')!)
  expect(closeWindow).not.toHaveBeenCalled()
  expect(host.querySelector('[role="alertdialog"]')!.textContent).toContain('“播素材”有没保存的修改')
  expect(askUnsaved()).toContain('“播素材”有没保存的修改')
  await click(host.querySelector<HTMLButtonElement>('.modal .primary')!)
  expect(host.querySelector('[role="alertdialog"]')).toBeNull()
  expect(closeWindow).not.toHaveBeenCalled()
  await click(tab('products'))
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  await click(host.querySelector<HTMLButtonElement>('.topbar .save button')!)
  expect(productSwitch().checked).toBe(false)
  expect(tab('media').querySelector('.dot')).toBeNull()
  await click(tab('media'))
  await click(productSwitch())
  await click(tab('products'))
  await click(save())
  expect(productSave).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }))
  expect(mediaSave).not.toHaveBeenCalled()
  expect(tab('media').querySelector('.dot')).toBeNull()
  // 都保存了：点“关闭”直接收起，不再问
  expect(askUnsaved()).toBeNull()
  await click(host.querySelector<HTMLButtonElement>('.topbar .panel-close')!)
  expect(closeWindow).toHaveBeenCalledWith('config')
})

it('同时改两份素材，货号保存失败时保留草稿并只重试失败的一份', async () => {
  const toggle = [...host.querySelectorAll<HTMLInputElement>('.media-panel input[type="checkbox"]')].find((input) => input.closest('.ui-row')?.textContent?.startsWith('语音触发'))!
  await click(toggle)
  await click(productSwitch())
  productSave.mockResolvedValueOnce({ ok: false, settings: defaultProductMediaSettings(), errors: [{ message: '文件夹不存在' }], warnings: [] })
  await click(tab('products'))
  await click(save())
  expect(status()).toBe('货号素材没存成：文件夹不存在。素材已保存')
  expect(tab('media').getAttribute('aria-current')).toBe('page')
  expect(productSwitch().checked).toBe(true)
  expect(tab('media').querySelector('.dot')).toBeTruthy()
  await click(save())
  expect(mediaSave).toHaveBeenCalledTimes(1)
  expect(productSave).toHaveBeenCalledTimes(2)
  expect(tab('media').querySelector('.dot')).toBeNull()
})

it('保存期间又改了货号文件夹，顶栏仍提醒还有没保存的改动', async () => {
  let finish!: () => void
  productSave.mockImplementationOnce((settings) => new Promise((resolve) => {
    finish = () => resolve({ ok: true, settings, errors: [], warnings: [] })
  }))
  await click(productSwitch())
  await click(save())
  await click([...host.querySelectorAll('button')].find((button) => button.textContent === '选文件夹')!)
  await act(async () => finish())
  expect(tab('media').querySelector('.dot')).toBeTruthy()
  expect(status()).toContain('有没保存的修改')
  await click(save())
  expect(productSave).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true, folder: 'D:/素材' }))
})
