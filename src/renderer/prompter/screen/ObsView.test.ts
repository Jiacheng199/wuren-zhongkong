// @vitest-environment jsdom
/** 提词屏上的 OBS 画面：只认 OBS 的虚拟摄像头、断了会接上、收起来就停；截图只画最新的 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ObsPictureFrame, ObsPictureStatus, PrompterScreenApi, PrompterScreenConfig } from '@shared/prompterScreen'
import { isObsCamera } from './obsCamera'
import { createFramePainter } from './obsFrames'
import { isPlaceholder } from './obsPlaceholder'
import { ObsView } from './ObsView'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const OBS_LABEL = 'OBS Virtual Camera'
type Device = { kind: string; label: string; deviceId: string }
const cam = (label: string, deviceId = `id-${label}`): Device => ({ kind: 'videoinput', label, deviceId })
const camera: PrompterScreenConfig['obs'] = { enabled: true, mode: 'camera', source: '', fps: 10 }
const source: PrompterScreenConfig['obs'] = { ...camera, mode: 'source' }

class FakeTrack extends EventTarget {
  stopped = false
  constructor(readonly label: string) {
    super()
  }
  stop = (): void => void (this.stopped = true)
}

/** OBS 自带占位图缩成 16×16 的亮度（从 placeholder.png 算的），一行一个字符串 */
const PLACEHOLDER_16 = [
  '44 44 44 44 44 44 44 44 44 44 44 44 44 44 44 44',
  '44 44 44 44 44 44 44 44 44 44 44 44 44 44 44 44',
  '51 47 44 44 44 44 66 119 116 65 44 44 44 44 44 44',
  '51 51 51 48 44 44 93 57 34 93 44 44 44 44 44 44',
  '51 51 51 51 51 48 82 72 51 94 44 44 44 44 44 44',
  '51 51 51 51 51 54 73 56 56 94 46 44 44 44 44 44',
  '51 51 51 51 51 51 80 32 32 80 45 44 44 44 44 44',
  '51 51 51 51 51 51 93 80 42 92 51 49 46 44 44 44',
  '51 51 51 51 51 51 83 100 97 83 51 51 51 50 46 44',
  '51 51 51 51 51 51 51 69 69 51 51 51 51 47 41 34',
  '51 51 51 51 51 51 51 51 51 47 41 35 29 28 28 28',
  '51 51 51 51 51 47 41 45 30 28 28 28 28 28 28 28',
  '51 47 41 35 29 28 28 94 86 28 28 28 28 28 28 28',
  '30 28 28 28 28 28 28 76 74 28 28 28 28 28 28 28',
  '28 28 28 28 28 28 28 28 28 28 28 28 28 28 28 28',
  '28 28 28 28 28 28 28 28 28 28 28 28 28 28 28 28'
].map((row) => row.split(' ').map(Number))
/** 假的画布：不管多大，读出来都是现在这张图。at 是归一化的位置 */
type Picture = (x: number, y: number) => number
const placeholder: Picture = (x, y) => PLACEHOLDER_16[Math.floor(y * 16)]![Math.floor(x * 16)]!
const live: Picture = (x, y) => 60 + 120 * Math.abs(x - 0.5) + 40 * y
const readPicture = (picture: () => Picture) => ({
  drawImage: vi.fn(),
  getImageData: (_x: number, _y: number, w: number, h: number) => {
    const data = new Uint8ClampedArray(w * h * 4)
    for (let i = 0; i < w * h; i++) data.fill(picture()(((i % w) + 0.5) / w, (Math.floor(i / w) + 0.5) / h), i * 4, i * 4 + 4)
    return { data }
  }
})

/** 假的 navigator.mediaDevices */
class FakeMedia extends EventTarget {
  devices: Device[] = []
  tracks: FakeTrack[] = []
  asked: MediaStreamConstraints[] = []
  fail?: Error
  /** 打开以后轨道的名字（默认和设备名一样） */
  openedLabel?: string
  gate?: Promise<void>
  enumerateDevices = async (): Promise<Device[]> => this.devices
  getUserMedia = async (c: MediaStreamConstraints): Promise<unknown> => {
    this.asked.push(c)
    await this.gate
    if (this.fail) throw this.fail
    const id = ((c.video as MediaTrackConstraints).deviceId as { exact: string }).exact
    const track = new FakeTrack(this.openedLabel ?? this.devices.find((d) => d.deviceId === id)!.label)
    this.tracks.push(track)
    return { getTracks: () => [track], getVideoTracks: () => [track] }
  }
}

let host: HTMLDivElement
let root: Root
let media: FakeMedia
const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await act(async () => undefined)
}
const advance = async (ms: number): Promise<void> => {
  await act(async () => void vi.advanceTimersByTime(ms))
  await flush()
}
const render = async (config: PrompterScreenConfig['obs'], status?: ObsPictureStatus, demo?: boolean): Promise<void> => {
  await act(async () => root.render(h(ObsView, { config, status, ...(demo ? { demo } : {}) })))
  await flush()
}
const view = (): HTMLElement | null => host.querySelector('[data-testid="prompter-obs"]')
const loaded = (): Promise<void> => act(async () => void host.querySelector('video')!.dispatchEvent(new Event('loadeddata')))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
  media = new FakeMedia()
  Object.defineProperty(navigator, 'mediaDevices', { value: media, configurable: true })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  delete window.wzkPrompter
  Reflect.deleteProperty(navigator, 'mediaDevices')
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('虚拟摄像头', () => {
  let picture: Picture
  beforeEach(() => {
    picture = live
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(readPicture(() => picture) as never)
  })

  it('只认 OBS 的虚拟摄像头，名字像的真摄像头不认', () => {
    for (const ok of ['OBS Virtual Camera', 'OBS 虚拟摄像头', 'OBS虚拟摄像机', 'obs virtual camera (m-de:vice)']) expect(isObsCamera(ok), ok).toBe(true)
    for (const no of ['', 'OBSBOT Virtual Camera', 'OBSBOT Tiny 2', 'FaceTime HD Camera', 'Virtual Camera', '直播伴侣虚拟摄像头', 'OBS 采集卡']) expect(isObsCamera(no), no).toBe(false)
  })

  it('打开的是名字对的那一个，不要声音；第一帧出来才算有画面', async () => {
    media.devices = [cam('USB Camera'), { kind: 'audioinput', label: 'OBS Virtual 麦克风', deviceId: 'mic' }, cam(OBS_LABEL, 'obs-1')]
    await render(camera, { state: 'camera' })
    expect(media.asked).toHaveLength(1)
    expect(media.asked[0]).toMatchObject({ audio: false, video: { deviceId: { exact: 'obs-1' } } })
    expect(view()!.dataset).toMatchObject({ mode: 'camera', state: 'waiting' })
    await loaded()
    expect(view()!.dataset['state']).toBe('ok')
    expect(host.querySelector('video')!.hidden).toBe(false)
    expect(host.querySelector('video')!.srcObject).toBeTruthy()
    expect(host.textContent).toBe('')
    await advance(9000)
    expect(media.asked).toHaveLength(1)
  })

  it('没有 OBS 的设备：写明怎么办，绝不打开别的；名字读不到时也不试', async () => {
    media.devices = [cam('USB Camera'), cam('OBSBOT Virtual Camera')]
    await render(camera)
    expect(view()!.dataset['state']).toBe('missing')
    expect(host.textContent).toContain('没找到 OBS 的虚拟摄像头。在 OBS 右下角点“启动虚拟摄像机”')
    media.devices = [cam('', '')]
    await advance(3000)
    expect(view()!.dataset['state']).toBe('error')
    expect(host.textContent).toContain('读不到摄像头的名字')
    expect(media.asked).toHaveLength(0)
  })

  it('OBS 后来才开：设备变了马上接上；没收到通知的，每 3 秒也会找', async () => {
    await render(camera)
    expect(view()!.dataset['state']).toBe('missing')
    media.devices = [cam(OBS_LABEL)]
    await act(async () => void media.dispatchEvent(new Event('devicechange')))
    await flush()
    expect(media.tracks).toHaveLength(1)
    media.devices = []
    await act(async () => void media.tracks[0]!.dispatchEvent(new Event('ended')))
    await flush()
    expect(media.tracks[0]!.stopped).toBe(true)
    expect(view()!.dataset['state']).toBe('missing')
    expect(host.querySelector('video')!.srcObject).toBeNull()
    media.devices = [cam(OBS_LABEL)]
    await advance(3000)
    await loaded()
    expect(media.tracks).toHaveLength(2)
    expect(view()!.dataset['state']).toBe('ok')
  })

  it('打不开：说原因，接着重试；打开的名字不对就马上关掉', async () => {
    media.devices = [cam(OBS_LABEL)]
    media.fail = Object.assign(new Error('x'), { name: 'NotAllowedError' })
    await render(camera)
    expect(view()!.dataset['state']).toBe('error')
    expect(host.textContent).toContain('允许桌面应用访问相机')
    media.fail = Object.assign(new Error('x'), { name: 'NotReadableError' })
    await advance(3000)
    // OBS 29.1 起，从没启动过虚拟摄像机的电脑上就是这样：设备在，但打不开
    expect(host.textContent).toContain('打不开（NotReadableError）。在 OBS 右下角点“启动虚拟摄像机”')
    media.fail = undefined
    media.openedLabel = 'USB Camera'
    await advance(3000)
    expect(media.tracks[0]!.stopped).toBe(true)
    expect(view()!.dataset['state']).toBe('error')
    media.openedLabel = undefined
    await advance(3000)
    await loaded()
    expect(view()!.dataset['state']).toBe('ok')
  })

  it('OBS 装了但没启动虚拟摄像机：给的是占位图，不当画面显示，写明怎么办', async () => {
    media.devices = [cam(OBS_LABEL)]
    picture = placeholder
    await render(camera)
    await loaded()
    expect(view()!.dataset['state']).toBe('missing')
    expect(host.querySelector('video')!.hidden).toBe(true)
    expect(host.textContent).toBe('OBS 的虚拟摄像机没启动。在 OBS 右下角点“启动虚拟摄像机”。')
    await advance(20_000)
    // 一直开着等，不反复开关
    expect(media.tracks).toHaveLength(1)
  })

  it('占位图变成真画面：重开一次，才拿得到 OBS 现在的尺寸（不然竖屏一直被拉宽）', async () => {
    media.devices = [cam(OBS_LABEL)]
    picture = placeholder
    await render(camera)
    await loaded()
    await advance(3000)
    picture = live
    await advance(1000)
    expect(media.tracks[0]!.stopped).toBe(true)
    expect(view()!.dataset['state']).toBe('waiting')
    await advance(1000)
    expect(media.tracks).toHaveLength(2)
    await loaded()
    expect(view()!.dataset['state']).toBe('ok')
    await advance(20_000)
    expect(media.tracks).toHaveLength(2)
  })

  it('直播中停掉虚拟摄像机、OBS 退出（设备不会断开）：说没启动；再启动又接上', async () => {
    media.devices = [cam(OBS_LABEL)]
    await render(camera)
    await loaded()
    expect(view()!.dataset['state']).toBe('ok')
    picture = placeholder
    await advance(1000)
    expect(view()!.dataset['state']).toBe('missing')
    await advance(5000)
    picture = live
    await advance(2000)
    await loaded()
    expect(media.tracks.map((t) => t.stopped)).toEqual([true, false])
    expect(view()!.dataset['state']).toBe('ok')
  })

  it('刚打开时闪一下占位图不算没启动过，不会没完没了地重开', async () => {
    media.devices = [cam(OBS_LABEL)]
    picture = placeholder
    await render(camera)
    await loaded()
    picture = live
    await advance(1000)
    expect(view()!.dataset['state']).toBe('ok')
    expect(media.tracks).toHaveLength(1)
  })

  it('认占位图：亮度整体变一点也认得；静止的画面、纯色、黑屏不算', async () => {
    const grid = (p: Picture): number[] => Array.from({ length: 64 }, (_, i) => p(((i % 8) + 0.5) / 8, (Math.floor(i / 8) + 0.5) / 8))
    const averaged: Picture = (x, y) => [0, 1, 2, 3].reduce((sum, k) => sum + PLACEHOLDER_16[Math.floor(y * 8) * 2 + (k >> 1)]![Math.floor(x * 8) * 2 + (k & 1)]!, 0) / 4
    expect(isPlaceholder(grid(averaged))).toBe(true)
    expect(isPlaceholder(grid((x, y) => averaged(x, y) * 1.16 - 18))).toBe(true)
    for (const no of [live, () => 0, () => 44, ((_x, y) => 51 - 23 * y) as Picture]) expect(isPlaceholder(grid(no))).toBe(false)
    expect(isPlaceholder(undefined)).toBe(false)
  })

  it('换成截图、关掉、卸载：都停掉摄像头，也不再找', async () => {
    media.devices = [cam(OBS_LABEL)]
    await render(camera)
    await render(source, { state: 'waiting' })
    expect(media.tracks[0]!.stopped).toBe(true)
    await render(camera)
    await render({ ...camera, enabled: false })
    expect(view()).toBeNull()
    expect(media.tracks.map((t) => t.stopped)).toEqual([true, true])
    await advance(9000)
    expect(media.tracks).toHaveLength(2)
  })

  it('正在打开时就收起来了：打开以后马上关', async () => {
    media.devices = [cam(OBS_LABEL)]
    let open = (): void => undefined
    media.gate = new Promise((r) => (open = r))
    await render(camera)
    await render({ ...camera, enabled: false })
    open()
    await flush()
    expect(media.tracks.map((t) => t.stopped)).toEqual([true])
  })
})

describe('截图', () => {
  let push: (f: ObsPictureFrame) => void
  let watches: boolean[]
  let off: ReturnType<typeof vi.fn>
  const frame = (n: number): ObsPictureFrame => ({ at: n, mime: 'image/jpeg', data: new Uint8Array([n]) })
  const drawImage = vi.fn()

  beforeEach(() => {
    watches = []
    off = vi.fn()
    drawImage.mockClear()
    window.wzkPrompter = {
      onObsFrame: (l: typeof push) => {
        push = l
        return off
      },
      watchObs: (on: boolean) => void watches.push(on)
    } as unknown as PrompterScreenApi
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage, clearRect: vi.fn() } as never)
    vi.stubGlobal('createImageBitmap', async () => ({ width: 32, height: 18, close: vi.fn() }))
  })

  it('一显示就说在看，隔几秒再说一次（主进程忘了也能接着来），收起来说不看', async () => {
    await render(source, { state: 'waiting', message: '正在等 OBS 的画面…' })
    expect(watches).toEqual([true])
    await advance(5000)
    expect(watches).toEqual([true, true])
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(watches.at(-1)).toBe(false)
    visible.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(watches.at(-1)).toBe(true)
    await render({ ...source, enabled: false })
    expect(watches.at(-1)).toBe(false)
    expect(off).toHaveBeenCalled()
    const n = watches.length
    await advance(20_000)
    expect(watches).toHaveLength(n)
    expect(media.asked).toHaveLength(0)
  })

  it('有图就画，没有画面时写原因；断过以后不把旧图拿出来', async () => {
    await render(source, { state: 'notConnected', message: '连不上 OBS。会自动重连。' })
    expect(view()!.dataset).toMatchObject({ mode: 'source', state: 'notConnected' })
    expect(host.textContent).toBe('连不上 OBS。会自动重连。')
    await render(source, { state: 'ok', sourceName: '直播' })
    expect(host.textContent).toContain('正在等 OBS 的画面')
    await act(async () => push(frame(1)))
    await flush()
    const canvas = host.querySelector('canvas')!
    expect(drawImage).toHaveBeenCalledTimes(1)
    expect([canvas.width, canvas.height, canvas.hidden]).toEqual([32, 18, false])
    expect(host.textContent).toBe('')
    // 慢了只是少几张，照样显示，不打扰主播
    await render(source, { state: 'slow', message: 'OBS 回得慢' })
    expect(canvas.hidden).toBe(false)
    expect(host.textContent).toBe('')
    await render(source, { state: 'sourceMissing', message: 'OBS 里没有叫“直播”的场景或来源。' })
    expect(canvas.hidden).toBe(true)
    expect(host.textContent).toContain('没有叫“直播”')
    await render(source, { state: 'ok' })
    expect(canvas.hidden).toBe(true)
  })

  it('来不及画就丢掉中间的，只画最新的；画完关掉；坏图跳过；停了不再画', async () => {
    const opened: Array<{ n: number; close: ReturnType<typeof vi.fn> }> = []
    const drawn: number[] = []
    const waiting: Array<() => void> = []
    const painter = createFramePainter(
      (b) => void drawn.push((b as unknown as { n: number }).n),
      async (blob) => {
        const n = new Uint8Array(await blob.arrayBuffer())[0]!
        await new Promise<void>((r) => waiting.push(r))
        if (n === 9) throw new Error('坏图')
        const b = { n, close: vi.fn() }
        opened.push(b)
        return b as unknown as ImageBitmap
      }
    )
    const next = async (): Promise<void> => {
      await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0))
      waiting.shift()!()
      await flush()
    }
    vi.useRealTimers()
    for (const n of [1, 2, 3]) painter.push(frame(n))
    await next()
    await next()
    expect(drawn).toEqual([1, 3])
    painter.push(frame(9))
    await next()
    painter.push(frame(4))
    await vi.waitFor(() => expect(waiting).toHaveLength(1))
    painter.stop()
    await next()
    painter.push(frame(5))
    await flush()
    expect(drawn).toEqual([1, 3])
    expect(opened.map((b) => b.n)).toEqual([1, 3, 4])
    for (const b of opened) expect(b.close).toHaveBeenCalledTimes(1)
  })
})

it('演示：不碰摄像头，也不碰接口', async () => {
  media.devices = [cam(OBS_LABEL)]
  const watchObs = vi.fn()
  window.wzkPrompter = { watchObs } as unknown as PrompterScreenApi
  for (const config of [camera, source]) {
    await render(config, undefined, true)
    expect(view()!.dataset).toMatchObject({ mode: config.mode, state: 'ok' })
    expect(host.textContent).toContain('演示')
  }
  expect(watchObs).not.toHaveBeenCalled()
  expect(media.asked).toHaveLength(0)
})
