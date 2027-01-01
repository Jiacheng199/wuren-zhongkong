// @vitest-environment jsdom
/** 面板和快捷播放条在真实 DOM 里渲染：没接口不报错、没保存的改动会通知外面、没启用的素材不占地方 */
import { act, createElement as h, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WzkMediaApi } from '../../main/media/preloadApi'
import { DEFAULT_OBS_URL } from '../../main/media/obs/url'
import { defaultProductMediaSettings } from '../../main/media/product/types'
import { cue, settingsWith } from '../../main/media/testkit'
import type { MediaCueSettings, MediaStatus } from '../../main/media/types'
import { MediaCuePanel, type MediaPanelHandle } from './MediaCuePanel'
import { MediaQuickBar } from './MediaQuickBar'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const windowOutput = { obs: { enabled: false, url: DEFAULT_OBS_URL } }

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
    previewFile: vi.fn(async () => ({ ok: true, url: 'http://127.0.0.1/x' })),
    openPlayer: vi.fn(async () => undefined),
    openSettings: vi.fn(async () => undefined),
    adjustPlayer: vi.fn(async () => undefined),
    obsTest: vi.fn(async () => ({ ok: true, message: '连上了，读到 2 个场景', obsVersion: '31.0.0', scenes: ['直播', '离开画面'] })),
    obsSetPassword: vi.fn(async () => ({ ok: true })),
    productGetSettings: vi.fn(async () => defaultProductMediaSettings()),
    productSaveSettings: vi.fn(async (s) => ({ ok: true, settings: s, errors: [], warnings: [] })),
    onProductSettings: () => () => undefined,
    productImportCatalog: vi.fn(async () => true),
    productChooseFolder: vi.fn(async () => ({ ok: false })),
    productRescan: vi.fn(async () => ({ folder: '', scanning: false, codes: 0, files: 0 })),
    productTest: vi.fn(async () => ({ ok: false, message: '产品信息表还没接上' }))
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

const buttonOf = (text: string): HTMLButtonElement | undefined => [...host.querySelectorAll('button')].find((b) => b.textContent === text)
const click = async (el: HTMLElement | null | undefined): Promise<void> => {
  await act(async () => el!.click())
  await act(async () => undefined)
}
const type = async (el: HTMLInputElement, text: string): Promise<void> =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
/** 点开第几条素材 */
const openCue = (i = 0): Promise<void> => click(host.querySelectorAll<HTMLElement>('.mc-cue-main')[i])
/** 点开标题是这个的折叠块 */
const openFold = (title: string): Promise<void> => click([...host.querySelectorAll<HTMLElement>('.ui-fold-head')].find((b) => b.querySelector('b')!.textContent === title))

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
    await openCue()
    const name = host.querySelector<HTMLInputElement>('input.mc-name')!
    await type(name, '新名字')
    expect(changes.at(-1)).toBe(true)
    const discard = [...host.querySelectorAll('button')].find((b) => b.textContent === '放弃修改')!
    await act(async () => discard.click())
    expect(changes.at(-1)).toBe(false)
    await type(name, '又改了')
    expect(changes.at(-1)).toBe(true)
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

describe('提词屏倒计时关掉以后', () => {
  it('控制台素材条上照样有还剩多久', async () => {
    const api = fakeApi(settingsWith([cue({ id: 'a', name: '休息视频' })]))
    const playing = { playId: 'p', cueId: 'a', name: '休息视频', kind: 'video' as const, origin: { type: 'manual' as const }, since: Date.now(), started: true, loop: false, consoleEndsAt: Date.now() + 300_000 }
    api.onStatus = (l) => {
      l({ paused: false, voiceTrigger: true, tts: { available: true }, playerOpen: true, playing })
      return () => undefined
    }
    window.wzkMedia = api
    await render(h(MediaQuickBar, {}))
    expect(host.textContent).toMatch(/正在播放：休息视频.*还剩 (5:00|4:59)/)
  })
  it('“多久切回”后面只在真会倒数时写“提词屏按这个时间倒数”', async () => {
    const obs = (id: string, countdownSec?: number) => cue({ id, playMode: 'obs', obs: { scene: '离开画面', durationSec: 30 }, ...(countdownSec !== undefined ? { countdownSec } : {}) })
    const says = async (video: boolean): Promise<boolean[]> => {
      window.wzkMedia = fakeApi(settingsWith([obs('auto'), obs('on', 5), obs('off', 0)], { countdown: { video, audio: false } }))
      act(() => root.unmount())
      root = createRoot(host)
      await render(h(MediaCuePanel, {}))
      for (const i of [0, 1, 2]) await openCue(i)
      return [...host.querySelectorAll('.mc-cue')].map((x) => x.textContent!.includes('提词屏按这个时间倒数'))
    }
    expect(await says(true)).toEqual([true, true, false])
    expect(await says(false)).toEqual([false, true, false])
  })
})

describe('素材列表', () => {
  it('素材排在最前面；收起时看得到名字、触发词、播放方式和问题，点开才有编辑框', async () => {
    const api = fakeApi(settingsWith([cue({ id: 'a', name: '加急', triggers: ['备注加急', '加急'] }), cue({ id: 'b', name: '离开', enabled: false, playMode: 'obs' })], windowOutput))
    window.wzkMedia = api
    await render(h(MediaCuePanel, {}))
    expect([...host.querySelectorAll('h2')].map((x) => x.textContent)).toEqual(['素材', '触发和停止', '提词屏倒计时', '声音和画面'])
    const rows = [...host.querySelectorAll('.mc-cue')].map((x) => x.textContent!)
    expect(rows[0]).toMatch(/加急.*备注加急、加急.*音频文件.*播放.*删除/)
    expect(host.querySelector('.mc-cue .mc-tag')!.closest('.mc-cue')!.getAttribute('data-cue')).toBe('b')
    expect(rows[1]).toMatch(/没启用.*没有触发词.*没选场景.*OBS 没打开/)
    expect(host.querySelector('input.mc-name')).toBeNull()
    await openCue()
    expect(host.querySelector<HTMLInputElement>('input.mc-name')!.value).toBe('加急')
    await openCue()
    expect(host.querySelector('input.mc-name')).toBeNull()
    await click(host.querySelector<HTMLElement>('[aria-label="播放“加急”"]'))
    expect(api.play).toHaveBeenCalledWith('a')
  })
  it('文件在这台电脑上找不到：收起时就标出来', async () => {
    const api = fakeApi(settingsWith([cue({ id: 'a', triggers: ['加急'] }), cue({ id: 'b', triggers: ['感谢下单'] })]))
    api.previewFile = vi.fn(async (f: string) => (f === 'audio-a.mp3' ? { ok: false, message: '文件找不到了' } : { ok: true, url: 'x' }))
    window.wzkMedia = api
    await render(h(MediaCuePanel, {}))
    expect([...host.querySelectorAll('.mc-tag')].map((t) => t.textContent)).toEqual(['文件找不到'])
  })
  it('没有素材：给一个例子，点一下加进来并点开', async () => {
    window.wzkMedia = fakeApi(settingsWith([]))
    await render(h(MediaCuePanel, {}))
    expect(host.textContent).toMatch(/举个例子/)
    await click(buttonOf('用这个例子'))
    expect(host.querySelector<HTMLInputElement>('input.mc-name')!.value).toBe('已备注加急')
    expect(host.querySelector<HTMLSelectElement>('select[title="播什么"]')!.value).toBe('tts')
    expect(host.querySelector<HTMLInputElement>('.mc-cue .ui-switch')!.checked).toBe(false)
  })
  it('删掉可以撤销，放回原来的位置', async () => {
    window.wzkMedia = fakeApi(settingsWith([cue({ id: 'a' }), cue({ id: 'b' })]))
    await render(h(MediaCuePanel, {}))
    await click(host.querySelector<HTMLElement>('[aria-label="删除“a”"]'))
    expect(host.querySelectorAll('.mc-cue')).toHaveLength(1)
    await click(buttonOf('撤销'))
    expect([...host.querySelectorAll('.mc-cue')].map((x) => x.getAttribute('data-cue'))).toEqual(['a', 'b'])
    expect(buttonOf('保存素材')!.disabled).toBe(true)
  })
  it('播放失败写在那条素材下面', async () => {
    const api = fakeApi(settingsWith([cue({ id: 'a' }), cue({ id: 'b' })]))
    api.play = vi.fn(async () => ({ ok: false, message: '文件坏了' }))
    window.wzkMedia = api
    await render(h(MediaCuePanel, {}))
    await click(host.querySelector<HTMLElement>('[aria-label="播放“b”"]'))
    expect(host.querySelector('[data-cue="b"]')!.textContent).toMatch(/播放失败：文件坏了/)
    expect(host.querySelector('[data-cue="a"]')!.textContent).not.toMatch(/播放失败/)
  })
  it('没有语音密钥：说人话，指到“这台电脑”页，不出现环境变量名', async () => {
    const api = fakeApi(settingsWith([cue({ id: 't', source: { type: 'tts', text: '好的呀', voice: 'longanwen_v3' } })]))
    api.onStatus = (l) => {
      l({ paused: false, voiceTrigger: true, playerOpen: true, tts: { available: false, reason: '没有配置语音服务密钥（DASHSCOPE_API_KEY），不能把文字合成成音频；音频、视频素材照常可用' } })
      return () => undefined
    }
    window.wzkMedia = api
    await render(h(MediaCuePanel, {}))
    await openCue()
    expect(host.textContent).toMatch(/文字合成现在用不了：还没填语音服务密钥，到开播配置的“这台电脑”页/)
    expect(host.innerHTML).not.toMatch(/DASHSCOPE/)
  })
  it('文字上次没合成成功：没有别的改动也能点“重新合成”', async () => {
    const api = fakeApi(settingsWith([cue({ id: 't', source: { type: 'tts', text: '好的呀', voice: 'longanwen_v3' } })]))
    window.wzkMedia = api
    await render(h(MediaCuePanel, {}))
    await openCue()
    await click(buttonOf('重新合成'))
    expect(api.saveSettings).toHaveBeenCalledTimes(1)
  })
  it('extra 放在素材列表和“触发和停止”中间', async () => {
    window.wzkMedia = fakeApi(settingsWith([]))
    await render(h(MediaCuePanel, { extra: h('h2', null, '按商品找素材') }))
    expect([...host.querySelectorAll('h2')].map((x) => x.textContent)).toEqual(['素材', '按商品找素材', '触发和停止', '提词屏倒计时', '声音和画面'])
  })
})

describe('由外面的顶栏保存（onHandle）', () => {
  const setup = async (cues = [cue({ id: 'a', name: '原名', triggers: ['加急'] })]) => {
    const api = fakeApi(settingsWith(cues))
    window.wzkMedia = api
    const handles: (MediaPanelHandle | null)[] = []
    const el = (): ReactElement => h(MediaCuePanel, { onHandle: (x: MediaPanelHandle | null) => void handles.push(x) })
    await render(el())
    return { api, handles, el }
  }

  it('面板里没有自己的保存按钮，提醒说点顶上的“保存”', async () => {
    await setup()
    expect(buttonOf('保存素材')).toBeUndefined()
    expect(buttonOf('放弃修改')).toBeUndefined()
    await openCue()
    await type(host.querySelector<HTMLInputElement>('input.mc-name')!, '新名字')
    expect(host.textContent).toMatch(/点顶上的“保存”后才生效/)
  })
  it('只在 dirty、saving 变化时回调，重复渲染、接着打字都不回调；卸载回调 null', async () => {
    const { handles, el } = await setup()
    expect(handles.map((x) => x?.dirty)).toEqual([false])
    await render(el())
    await render(el())
    expect(handles).toHaveLength(1)
    await openCue()
    const name = host.querySelector<HTMLInputElement>('input.mc-name')!
    await type(name, '新')
    await type(name, '新名')
    await type(name, '新名字')
    expect(handles.map((x) => x?.dirty)).toEqual([false, true])
    act(() => root.unmount())
    root = createRoot(host)
    expect(handles.at(-1)).toBeNull()
  })
  it('早先拿到的 save 也存最新的草稿；没有改动时直接 ok、不调保存', async () => {
    const { api, handles } = await setup()
    const first = handles[0]!
    expect(await first.save()).toEqual({ ok: true })
    expect(api.saveSettings).not.toHaveBeenCalled()
    await openCue()
    const name = host.querySelector<HTMLInputElement>('input.mc-name')!
    await type(name, '改一次')
    await type(name, '改两次')
    let r: unknown
    await act(async () => {
      r = await first.save()
    })
    expect(r).toEqual({ ok: true })
    expect(vi.mocked(api.saveSettings).mock.calls.map(([s]) => s.cues[0]!.name)).toEqual(['改两次'])
    expect(handles.at(-1)).toMatchObject({ dirty: false, saving: false })
  })
  it('保存没通过：一句话说清哪条素材的什么问题，并把那条点开；改动还在', async () => {
    const { api, handles } = await setup([cue({ id: 'a', name: '好的' }), cue({ id: 'b', name: '坏的' })])
    api.saveSettings = vi.fn(async (s) => ({ ok: false, settings: s, errors: [{ cueId: 'b', message: '坏的：还没选音频文件' }], warnings: [] }))
    await click(host.querySelector<HTMLElement>('[aria-label="启用“好的”"]'))
    let r: unknown
    await act(async () => {
      r = await handles.at(-1)!.save()
    })
    expect(r).toEqual({ ok: false, message: '素材没保存：“坏的”：还没选音频文件' })
    expect(host.querySelector('[data-cue="b"] .mc-cue-main')!.getAttribute('aria-expanded')).toBe('true')
    expect(handles.at(-1)).toMatchObject({ dirty: true, saving: false })
  })
  it('保存报错（不是校验）：也返回一句话，不抛出来', async () => {
    const { api, handles } = await setup()
    api.saveSettings = vi.fn(async () => Promise.reject(new Error('磁盘满了')))
    await click(host.querySelector<HTMLElement>('.mc-cue .ui-switch'))
    let r: unknown
    await act(async () => {
      r = await handles.at(-1)!.save()
    })
    expect(r).toEqual({ ok: false, message: '素材没保存成功：磁盘满了' })
  })
  it('保存途中又改了东西：新改的留着，仍算没保存', async () => {
    const { api, handles } = await setup()
    let finish = (): void => undefined
    api.saveSettings = vi.fn((s) => new Promise<Awaited<ReturnType<WzkMediaApi['saveSettings']>>>((res) => (finish = () => res({ ok: true, settings: s, errors: [], warnings: [] }))))
    await openCue()
    const name = (): HTMLInputElement => host.querySelector<HTMLInputElement>('input.mc-name')!
    await type(name(), '第一版')
    let saving!: Promise<unknown>
    await act(async () => {
      saving = handles.at(-1)!.save()
    })
    expect(handles.at(-1)!.saving).toBe(true)
    await type(name(), '第二版')
    await act(async () => {
      finish()
      await saving
    })
    expect(name().value).toBe('第二版')
    expect(handles.at(-1)).toMatchObject({ dirty: true, saving: false })
  })
  it('discard 放弃修改', async () => {
    const { handles } = await setup()
    await openCue()
    await type(host.querySelector<HTMLInputElement>('input.mc-name')!, '新名字')
    await act(async () => handles[0]!.discard())
    expect(host.querySelector<HTMLInputElement>('input.mc-name')!.value).toBe('原名')
    expect(handles.at(-1)!.dirty).toBe(false)
  })
})

describe('面板：触发和停止、播放窗口', () => {
  it('停止口令默认“我回来了”；四种“没在播时的样子”收起来、标题上写现在的值，选了算没保存的改动', async () => {
    window.wzkMedia = fakeApi(settingsWith([cue({ id: 'a', name: '离开视频' })], windowOutput))
    const changes: boolean[] = []
    await render(h(MediaCuePanel, { onDirtyChange: (d: boolean) => void changes.push(d) }))
    expect(host.querySelector('.chip')!.textContent).toMatch(/我回来了/)
    expect(host.querySelectorAll('input[name="idleLook"]')).toHaveLength(0)
    expect(host.textContent).toMatch(/播放窗口没在播时的样子黑屏/)
    await openFold('播放窗口没在播时的样子')
    const radios = [...host.querySelectorAll<HTMLInputElement>('input[name="idleLook"]')]
    expect(radios).toHaveLength(4)
    expect(host.textContent).toMatch(/要在直播伴侣里试/)
    await click(radios[3])
    expect(changes.at(-1)).toBe(true)
    expect(host.textContent).toMatch(/播放窗口没在播时的样子绿幕/)
  })
  it('数字超出范围夹到边上，清空恢复原值', async () => {
    window.wzkMedia = fakeApi(settingsWith([]))
    await render(h(MediaCuePanel, {}))
    await openFold('间隔和时长')
    const input = (): HTMLInputElement => host.querySelector<HTMLInputElement>('input[title="循环最长几分钟"]')!
    const commit = async (v: string): Promise<void> => {
      await type(input(), v)
      await act(async () => void input().dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
    }
    await commit('')
    expect(input().value).toBe('15')
    await commit('99')
    expect(input().value).toBe('60')
    expect(host.textContent).toMatch(/循环最长 60 分钟/)
  })
})

describe('面板：OBS', () => {
  it('默认新增 OBS 素材须选场景，切回窗口后只影响后面新增的素材', async () => {
    const api = fakeApi(settingsWith([]))
    window.wzkMedia = api
    await render(h(MediaCuePanel, {}))
    const routes = host.querySelectorAll<HTMLInputElement>('input[name="mc-route"]')
    expect(routes[1]!.checked).toBe(true)
    expect(host.textContent).toContain('使用 OBS 时隐藏')
    await click(buttonOf('+ 添加素材'))
    expect(host.textContent).toContain('要填切到哪个场景')
    await type(host.querySelector<HTMLInputElement>('input.mc-name')!, '细节视频')
    await type(host.querySelector<HTMLInputElement>('input[list="mc-obs-scenes"]')!, '特写')
    await click(buttonOf('保存素材'))
    expect(vi.mocked(api.saveSettings).mock.calls[0]![0].cues[0]).toMatchObject({ playMode: 'obs', obs: { scene: '特写' } })
    await click(routes[0])
    await click(buttonOf('+ 添加素材'))
    const modes = host.querySelectorAll<HTMLSelectElement>('select[title="播放方式"]')
    expect([...modes].map((m) => m.value)).toEqual(['obs', 'window'])
    expect(host.querySelector<HTMLSelectElement>('select[title="播什么"]')!.value).toBe('tts')
    expect(host.textContent).toContain('没选 OBS')
  })
  it('画面选“用 OBS”只改连接开关，不动每条素材；折叠标题写连没连上', async () => {
    const api = fakeApi(settingsWith([cue({ id: 'a', name: '离开视频' })], windowOutput))
    window.wzkMedia = api
    await render(h(MediaCuePanel, {}))
    expect(host.textContent).toMatch(/OBS 连接没打开/)
    await click(host.querySelectorAll<HTMLElement>('input[name="mc-route"]')[1])
    expect(host.textContent).toMatch(/OBS 连接保存后连接/)
    expect(host.textContent).toContain('还没有普通素材用 OBS')
    await click(buttonOf('保存素材'))
    const sent = vi.mocked(api.saveSettings).mock.calls[0]![0]
    expect(sent.obs.enabled).toBe(true)
    expect(sent.cues[0]).toEqual(cue({ id: 'a', name: '离开视频' }))
  })
  it('测试连接显示版本和场景；素材选“OBS 切场景”后不显示选文件，显示场景', async () => {
    window.wzkMedia = fakeApi(settingsWith([cue({ id: 'a', name: '离开视频' })]))
    await render(h(MediaCuePanel, {}))
    await openFold('OBS 连接')
    await click(buttonOf('测试连接'))
    expect(host.textContent).toMatch(/OBS 31\.0\.0.*场景：直播、离开画面/)
    expect(host.querySelectorAll('#mc-obs-scenes option')).toHaveLength(2)
    await openCue()
    const mode = host.querySelector<HTMLSelectElement>('select[title="播放方式"]')!
    await act(async () => {
      mode.value = 'obs'
      mode.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(host.textContent).toMatch(/切到场景/)
    expect(host.textContent).not.toMatch(/换一个文件/)
    expect(host.textContent).toMatch(/多久切回/)
  })
  it('密码框只写：点了就存，保存后清空输入框，不算没保存的素材改动', async () => {
    const api = fakeApi(settingsWith([]))
    window.wzkMedia = api
    await render(h(MediaCuePanel, {}))
    await openFold('OBS 连接')
    expect(host.textContent).toMatch(/密码点了就存/)
    const pw = host.querySelector<HTMLInputElement>('input[type="password"]')!
    await type(pw, 'obs-pw')
    await click(buttonOf('保存密码'))
    expect(api.obsSetPassword).toHaveBeenCalledWith('obs-pw')
    expect(pw.value).toBe('')
    expect(host.textContent).not.toContain('obs-pw')
    expect(buttonOf('保存素材')!.disabled).toBe(true)
  })
})

describe('提词屏倒计时', () => {
  const pick = async (el: HTMLSelectElement, value: string): Promise<void> =>
    act(async () => {
      el.value = value
      el.dispatchEvent(new Event('change', { bubbles: true }))
    })
  it('老配置显示视频开、声音关、最后 3 秒；改了秒数存进 countdown', async () => {
    const api = fakeApi(settingsWith([cue({ id: 'a', name: '休息' })]))
    window.wzkMedia = api
    await render(h(MediaCuePanel, {}))
    const sec = host.querySelector<HTMLSelectElement>('select[aria-label="最后几秒放大数数"]')!
    expect(sec.value).toBe('3')
    await pick(sec, '10')
    await click(buttonOf('保存素材'))
    expect(vi.mocked(api.saveSettings).mock.calls[0]![0].countdown).toEqual({ video: true, audio: false, lastSec: 10 })
  })
  it('单条素材另设：选“不显示”存 0，选回“按统一设置”就去掉', async () => {
    const api = fakeApi(settingsWith([cue({ id: 'a', name: '休息', triggers: ['休息一下'] })]))
    window.wzkMedia = api
    await render(h(MediaCuePanel, {}))
    await openCue()
    const own = [...host.querySelectorAll<HTMLLabelElement>('.mc-field label')].find((l) => l.textContent === '提词屏倒计时')!
    const select = host.querySelector<HTMLSelectElement>(`#${CSS.escape(own.htmlFor)}`)!
    await pick(select, '0')
    await click(buttonOf('保存素材'))
    expect(vi.mocked(api.saveSettings).mock.calls[0]![0].cues[0]).toMatchObject({ countdownSec: 0 })
    await pick(select, '')
    await click(buttonOf('保存素材'))
    expect(vi.mocked(api.saveSettings).mock.calls[1]![0].cues[0]).not.toHaveProperty('countdownSec')
  })
})
