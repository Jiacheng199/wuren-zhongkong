// @vitest-environment jsdom
/** 提词屏上的 OBS 画面：只认 OBS 的虚拟摄像头、断了会接上、收起来就停；截图只画最新的 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ObsPictureFrame, ObsPictureStatus, PrompterScreenApi, PrompterScreenConfig } from '@shared/prompterScreen'
import { isObsCamera } from './obsCamera'
import { createFramePainter } from './obsFrames'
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
    expect(host.textContent).toContain('打不开（NotReadableError）')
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
