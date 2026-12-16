// @vitest-environment jsdom
/** “这台电脑”一页在真实 DOM 里渲染：开关和实际状态、重开提醒、二次确认、密钥只进不出、直播中安装、反馈跟着云端备份更新 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettingsInput, AppSettingsStatus, UpdateInfo } from '@shared/types'
import { ComputerPanel } from './ComputerPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const KEY = 'sk-panel-test-0123456789'
const FEISHU = 'https://open.feishu.cn/open-apis/bot/v2/hook/paneltest-0000'
const base: AppSettingsStatus = { allowPageActions: false, pageActionsActive: false, hasAsrKey: false, asrKeySource: 'none', canStoreKey: true, needsRestart: false, pageWindow: false, pageWindowActive: false }
const release: UpdateInfo = { currentVersion: '0.1.63', phase: 'idle', blockedByLive: false }

let host: HTMLDivElement
let root: Root
let saved: AppSettingsInput[]
let wzk: Record<string, ReturnType<typeof vi.fn>>
const win = window as unknown as Record<string, unknown>

function install(settings: Partial<AppSettingsStatus> = {}, update: UpdateInfo = release): void {
  let now = { ...base, ...settings }
  const start = now
  saved = []
  wzk = {
    getAppSettings: vi.fn(async () => now),
    setAppSettings: vi.fn(async (input: AppSettingsInput) => {
      saved.push(input)
      now = { ...now, ...(input.allowPageActions !== undefined ? { allowPageActions: input.allowPageActions } : {}), ...(input.pageWindow !== undefined ? { pageWindow: input.pageWindow } : {}) }
      if (input.asrKey !== undefined) now = { ...now, hasAsrKey: !!input.asrKey, asrKeySource: input.asrKey ? 'saved' : 'none' }
      return (now = { ...now, needsRestart: now.allowPageActions !== start.allowPageActions || now.pageWindow !== start.pageWindow || now.asrKeySource !== start.asrKeySource })
    }),
    relaunchApp: vi.fn(async () => ({ ok: false, message: '还有卡片在等确认或正在执行，处理完再重开' })),
    getUpdateInfo: vi.fn(async () => update),
    checkForUpdate: vi.fn(async () => ({ ok: true, message: '已经是最新版本' })),
    installUpdate: vi.fn(async () => ({ ok: true }))
  }
  win['wzk'] = wzk
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  for (const k of ['wzk', 'wzkBackup', 'wzkFeedback']) delete win[k]
  vi.restoreAllMocks()
})
const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await act(async () => undefined)
}
const render = async (): Promise<void> => {
  await act(async () => root.render(h(ComputerPanel)))
  await settle()
}
const text = (): string => host.textContent ?? ''
const find = (label: string): HTMLButtonElement | undefined => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label)
const click = async (el: Element | undefined | null): Promise<void> => {
  if (!el) throw new Error('没找到要点的东西')
  await act(async () => (el as HTMLElement).click())
  await settle()
}
const type = async (value: string): Promise<void> => {
  const input = host.querySelector('input[type="password"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const pageSwitch = (): HTMLInputElement => host.querySelector('input[role="switch"]')!
const dialog = (): Element | null => host.querySelector('[role="alertdialog"]')

it('什么接口都没有（演示）：不报错', async () => {
  await render()
  expect(text()).toContain('这一页的设置只存在这台电脑上')
})

describe('页面操作', () => {
  it('打开要二次确认，取消就不存；确认后写明现在还是只读、要重开，重开不了说原因', async () => {
    install()
    await render()
    expect(text()).toContain('现在是只读')
    expect(find('现在重开软件')).toBeUndefined()
    await click(pageSwitch())
    expect(dialog()!.textContent).toContain('真的点击、输入、发送')
    await click(find('取消'))
    expect(saved).toEqual([])
    expect(pageSwitch().checked).toBe(false)

    await click(pageSwitch())
    await click(find('确认打开'))
    expect(saved).toEqual([{ allowPageActions: true }])
    expect(pageSwitch().checked).toBe(true)
    expect(text()).toContain('重开软件后才会操作页面')
    expect(wzk['relaunchApp']).not.toHaveBeenCalled()
    await click(find('现在重开软件'))
    expect(text()).toContain('还有卡片在等确认')
  })
  it('关掉不用确认', async () => {
    install({ allowPageActions: true, pageActionsActive: true })
    await render()
    await click(pageSwitch())
    expect(saved).toEqual([{ allowPageActions: false }])
    expect(text()).toContain('重开软件后才变成只读')
  })
  it('开关关着却在操作（开发版）：说清原因；版本写“开发版”', async () => {
    install({ pageActionsActive: true }, { ...release, currentVersion: '45.7.0', phase: 'disabled', disabledReason: '开发版不在线升级' })
    await render()
    expect(text()).toContain('这次运行的是开发版')
    expect(text()).not.toContain('45.7.0')
    expect(find('检查更新')!.disabled).toBe(true)
  })
  it('独立窗口收在折叠块里，打开要确认', async () => {
    install()
    await render()
    expect(host.querySelectorAll('input[role="switch"]')).toHaveLength(1)
    await click(host.querySelector('.ui-fold-head'))
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await click(host.querySelector('.ui-fold-body input[role="switch"]'))
    expect(saved).toEqual([])
    ask.mockReturnValue(true)
    await click(host.querySelector('.ui-fold-body input[role="switch"]'))
    expect(saved).toEqual([{ pageWindow: true }])
    expect(text()).toContain('重开后改成独立窗口')
  })
})

describe('语音服务密钥', () => {
  it('填写后看不到原文；更换了一份也提示要重开；清除要确认', async () => {
    install({ hasAsrKey: true, asrKeySource: 'saved' })
    await render()
    await click(find('更换阿里云百炼密钥'))
    await type(` ${KEY} `)
    await click(find('保存密钥'))
    expect(saved).toEqual([{ asrKey: KEY }])
    expect(host.innerHTML).not.toContain(KEY)
    expect(host.querySelector('input[type="password"]')).toBeNull()
    expect(find('现在重开软件')).toBeDefined()

    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await click(find('清除阿里云百炼密钥'))
    expect(saved).toHaveLength(1)
    ask.mockReturnValue(true)
    await click(find('清除阿里云百炼密钥'))
    expect(saved[1]).toEqual({ asrKey: '' })
    expect(text()).toContain('还没填')
  })
  it('没存成：原因写出来，输入框留着', async () => {
    install()
    wzk['setAppSettings']!.mockRejectedValue(new Error("Error invoking remote method 'x': Error: 密钥里不能有空格或换行"))
    await render()
    await click(find('填写阿里云百炼密钥'))
    await type('a b')
    await click(find('保存密钥'))
    expect(text()).toContain('密钥里不能有空格或换行')
    expect(host.querySelector('input[type="password"]')).not.toBeNull()
  })
  it('不能加密保存：不给填', async () => {
    install({ canStoreKey: false })
    await render()
    expect(text()).toContain('不能加密保存密钥')
    expect(find('填写阿里云百炼密钥')).toBeUndefined()
  })
})

it('直播中安装：有提醒，二次确认写明后果，取消就不装', async () => {
  install({}, { ...release, phase: 'ready', newVersion: '0.1.64', liveNow: true })
  await render()
  expect(text()).toContain('安装会让软件关掉约半分钟')
  await click(find('现在安装'))
  expect(dialog()!.textContent).toContain('持续讲解、评论回复、语音播素材都会停')
  await click(find('取消'))
  expect(wzk['installUpdate']).not.toHaveBeenCalled()
  await click(find('现在安装'))
  await click(find('直播中仍然安装'))
  expect(wzk['installUpdate']).toHaveBeenCalledTimes(1)
})

it('反馈：飞书地址只进不出、能发测试消息；云端备份存过以后，阿里云那一路跟着更新', async () => {
  install()
  let ossReady = false
  let hasWebhook = false
  const setWebhook = vi.fn(async (url: string) => ((hasWebhook = !!url), { hasWebhook, canStoreKey: true, ossReady }))
  const testWebhook = vi.fn(async () => ({ ok: true, message: '发出去了' }))
  win['wzkFeedback'] = { getSettings: async () => ({ hasWebhook, canStoreKey: true, ossReady }), setWebhook, testWebhook }
  const backup = { enabled: true, region: 'cn-test', endpoint: 'x', bucket: 'b', prefix: 'p', deviceName: 'd', deviceNameCustom: false, hasAccessKeyId: true, hasAccessKeySecret: true, canStoreKey: true, configured: true }
  win['wzkBackup'] = { getSettings: async () => backup, setSettings: async () => ((ossReady = true), { ...backup, enabled: false }), getStatus: async () => null, onStatus: () => () => undefined }
  await render()
  expect(text()).toContain('还不能用，先填云端备份的连接设置')
  expect(find('发测试消息')).toBeUndefined()

  await click(find('填写飞书群机器人地址'))
  await type(FEISHU)
  await click(find('保存地址'))
  expect(setWebhook).toHaveBeenCalledWith(FEISHU)
  expect(host.innerHTML).not.toContain(FEISHU)
  await click(find('发测试消息'))
  expect(text()).toContain('发出去了')

  await click([...host.querySelectorAll('input[role="switch"]')].find((x) => x.closest('section')?.textContent?.startsWith('云端备份')))
  expect(text()).toContain('可以用')
})
