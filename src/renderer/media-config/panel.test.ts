// @vitest-environment jsdom
/** 面板和快捷播放条在真实 DOM 里渲染：没接口不报错、没保存的改动会通知外面、没启用的素材不占地方 */
import { act, createElement as h, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WzkMediaApi } from '../../main/media/preloadApi'
import { cue, settingsWith } from '../../main/media/testkit'
import type { MediaCueSettings, MediaStatus } from '../../main/media/types'
import { MediaCuePanel } from './MediaCuePanel'
import { MediaQuickBar } from './MediaQuickBar'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function fakeApi(settings: MediaCueSettings): WzkMediaApi {
  const status: MediaStatus = { paused: true, voiceTrigger: true, tts: { available: true }, playerOpen: true }
  return {
    getSettings: vi.fn(async () => structuredClone(settings)),
    saveSettings: vi.fn(async (s) => ({ ok: true, settings: s, errors: [], warnings: [] })),
    onSettings: () => () => undefined,
    chooseFile: vi.fn(async () => ({ ok: false })),
    play: vi.fn(async () => ({ ok: true })),
    stop: vi.fn(async () => undefined),
    getStatus: vi.fn(async () => status),
    onStatus: (l) => {
      l(status)
      return () => undefined
    },
    listOutputs: vi.fn(async () => []),
    previewVoice: vi.fn(async () => ({ ok: false })),
    previewFile: vi.fn(async () => ({ ok: false })),
    openPlayer: vi.fn(async () => undefined),
    openSettings: vi.fn(async () => undefined),
    adjustPlayer: vi.fn(async () => undefined),
    obsTest: vi.fn(async () => ({ ok: true, message: '连上了，读到 2 个场景', obsVersion: '31.0.0', scenes: ['直播', '离开画面'] })),
    obsSetPassword: vi.fn(async () => ({ ok: true })),
    productChooseTable: vi.fn(async () => ({ ok: false })),
    productApplyColumns: vi.fn(async () => ({ ok: false })),
    productReimport: vi.fn(async () => ({ ok: false })),
    productChooseFolder: vi.fn(async () => ({ ok: false })),
    productRescan: vi.fn(async () => ({ folder: '', scanning: false, codes: 0, files: 0 })),
    productTest: vi.fn(async () => ({ ok: false, message: '还没导入产品信息表' }))
  }
}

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
const render = async (el: ReactElement) => {
  await act(async () => {
    root.render(el)
  })
  await act(async () => undefined)
}

describe('没有 window.wzkMedia', () => {
  it('面板不报错，显示一句说明', async () => {
    await render(h(MediaCuePanel, {}))
    expect(host.textContent).toMatch(/接口没接上/)
  })
  it('快捷播放条什么都不显示', async () => {
    await render(h(MediaQuickBar, {}))
    expect(host.innerHTML).toBe('')
  })
})

describe('面板：没保存的改动通知外面', () => {
  it('改了名字回调 true，放弃修改回调 false，卸载时回调 false', async () => {
    window.wzkMedia = fakeApi(settingsWith([cue({ id: 'a', name: '原名', triggers: ['加急'] })]))
    const changes: boolean[] = []
    await render(h(MediaCuePanel, { onDirtyChange: (d: boolean) => void changes.push(d) }))
    expect(changes.at(-1)).toBe(false)
    const name = host.querySelector<HTMLInputElement>('input.mc-name')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(name, '新名字')
      name.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(changes.at(-1)).toBe(true)
    const discard = [...host.querySelectorAll('button')].find((b) => b.textContent === '放弃修改')!
    await act(async () => discard.click())
    expect(changes.at(-1)).toBe(false)
    await act(async () => name.dispatchEvent(new Event('input', { bubbles: true })))
    act(() => root.unmount())
    root = createRoot(host)
    expect(changes.at(-1)).toBe(false)
  })
})

describe('快捷播放条', () => {
  it('没有启用的素材时不占地方', async () => {
    window.wzkMedia = fakeApi(settingsWith([cue({ id: 'a', enabled: false })]))
    await render(h(MediaQuickBar, {}))
    expect(host.innerHTML).toBe('')
  })
  it('有启用的素材：显示播放按钮，点了就播', async () => {
    const api = fakeApi(settingsWith([cue({ id: 'a', name: '感谢下单' }), cue({ id: 'b', name: '没启用', enabled: false })]))
    window.wzkMedia = api
    await render(h(MediaQuickBar, {}))
    const buttons = [...host.querySelectorAll('button')].map((b) => b.textContent)
    expect(buttons).toContain('▶ 感谢下单')
    expect(buttons.join()).not.toMatch(/没启用/)
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === '▶ 感谢下单')!.click())
    expect(api.play).toHaveBeenCalledWith('a')
  })
})

describe('面板：播放窗口和停止', () => {
  it('有四种“没在播时的样子”，选了算没保存的改动；停止口令默认“我回来了”；素材卡片上有“循环播放”', async () => {
    window.wzkMedia = fakeApi(settingsWith([cue({ id: 'a', name: '离开视频' })]))
    const changes: boolean[] = []
    await render(h(MediaCuePanel, { onDirtyChange: (d: boolean) => void changes.push(d) }))
    const radios = [...host.querySelectorAll<HTMLInputElement>('input[name="idleLook"]')]
    expect(radios).toHaveLength(4)
    expect(host.textContent).toMatch(/要在直播伴侣里试/)
    expect([...host.querySelectorAll<HTMLInputElement>('input.mc-wide')].some((i) => i.value === '我回来了')).toBe(true)
    expect(host.textContent).toMatch(/循环播放，直到停止/)
    await act(async () => radios[3]!.click())
    expect(changes.at(-1)).toBe(true)
  })
})

describe('面板：OBS', () => {
  it('有 OBS 一块（测试连接显示版本和场景）；素材可以选“OBS 切场景”，选了以后不显示选文件，显示场景', async () => {
    const api = fakeApi(settingsWith([cue({ id: 'a', name: '离开视频' })]))
    window.wzkMedia = api
    await render(h(MediaCuePanel, {}))
    expect(host.textContent).toMatch(/连接 OBS/)
    const testBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === '测试连接')!
    await act(async () => testBtn.click())
    await act(async () => undefined)
    expect(host.textContent).toMatch(/OBS 31\.0\.0.*场景：直播、离开画面/)
    expect(host.querySelectorAll('#mc-obs-scenes option')).toHaveLength(2)
    const mode = [...host.querySelectorAll<HTMLSelectElement>('select')].find((s) => s.title === '播放方式')!
    await act(async () => {
      mode.value = 'obs'
      mode.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(host.textContent).toMatch(/切到场景/)
    expect(host.textContent).not.toMatch(/选择文件/)
    expect(host.textContent).toMatch(/多久切回/)
  })
  it('密码框只写：保存后清空输入框，界面上只有“已填 / 没填”', async () => {
    const api = fakeApi(settingsWith([]))
    window.wzkMedia = api
    await render(h(MediaCuePanel, {}))
    const pw = host.querySelector<HTMLInputElement>('input[type="password"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(pw, 'obs-pw')
      pw.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === '保存密码')!.click())
    expect(api.obsSetPassword).toHaveBeenCalledWith('obs-pw')
    expect(pw.value).toBe('')
    expect(host.textContent).not.toContain('obs-pw')
  })
})
