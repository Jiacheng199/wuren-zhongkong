/** OBS 画面，和 OBS 连接接在一起测（假 OBS + 假时钟） */
import { describe, expect, it, vi } from 'vitest'
import type { ObsPictureFrame, ObsPictureStatus, PrompterScreenConfig } from '@shared/prompterScreen'
import { FakeObs, flush } from '../media/obs/fakeObs'
import { createObsService } from '../media/obs/service'
import { fakeTimers } from '../media/testkit'
import { createObsPicture, decodeImage, pictureInputs, sniffImage } from './obsPicture'

const secret = { canStore: () => true, has: () => false, get: () => undefined, set: () => undefined }

function setup(patch: Partial<PrompterScreenConfig['obs']> = {}, opts: { obs?: FakeObs; obsEnabled?: boolean } = {}) {
  const timers = fakeTimers()
  const obs = opts.obs ?? new FakeObs()
  const settings = { enabled: opts.obsEnabled ?? true, url: 'ws://127.0.0.1:4455' }
  const frames: ObsPictureFrame[] = []
  const statuses: ObsPictureStatus[] = []
  const service = createObsService({ getSettings: () => settings, secret, socketFactory: obs.factory, timers, onChange: () => picture.obsChanged(), onReport: () => undefined })
  const picture = createObsPicture({ getObs: () => service, onStatus: (s) => statuses.push(s), onFrame: (f) => frames.push(f), timers })
  let config: PrompterScreenConfig['obs'] = { enabled: true, mode: 'source', source: '', fps: 10, ...patch }
  picture.setConfig(config)
  const step = async (ms: number, times = 1): Promise<void> => {
    for (let i = 0; i < times; i++) {
      timers.advance(ms)
      await flush(12)
    }
  }
  return {
    timers,
    obs,
    settings,
    service,
    picture,
    frames,
    statuses,
    step,
    set(p: Partial<PrompterScreenConfig['obs']>) {
      config = { ...config, ...p }
      picture.setConfig(config)
    },
    async connect() {
      service.start()
      await flush()
    },
    shots: () => obs.requests.filter((r) => r.type === 'GetSourceScreenshot'),
    names: () => obs.requests.filter((r) => r.type === 'GetSourceScreenshot').map((r) => r.data.sourceName as string),
    /** 每张图都让 OBS 想 took 毫秒才回，走 count 张；返回每张之间隔了多久 */
    async slowShots(took: number, count: number): Promise<number[]> {
      const gaps: number[] = []
      for (let i = 0; i < count; i++) {
        obs.hold = true
        let waited = 0
        while (!obs.held.length && waited < 5000) {
          await step(10)
          waited += 10
        }
        gaps.push(waited)
        timers.advance(took)
        obs.release()
        await flush(12)
      }
      return gaps
    }
  }
}

describe('要图的条件', () => {
  it('没人看、没开、用虚拟摄像头时，一个截图请求都不发', async () => {
    const t = setup()
    await t.connect()
    await t.step(100, 20)
    expect(t.picture.getStatus()).toEqual({ state: 'waiting' })
    t.set({ mode: 'camera' })
    t.picture.setWatching(true)
    await t.step(100, 20)
    expect(t.picture.getStatus()).toEqual({ state: 'camera' })
    t.set({ enabled: false })
    await t.step(100, 20)
    expect(t.picture.getStatus()).toEqual({ state: 'off' })
    expect(t.shots()).toHaveLength(0)
  })

  it('有人看：先读一次格式，再按 fps 要图；宽不超过 960，用 JPEG', async () => {
    const t = setup()
    await t.connect()
    t.picture.setWatching(true)
    await flush()
    expect(t.picture.getStatus()).toEqual({ state: 'ok', sourceName: '直播' })
    await t.step(10, 100)
    expect(t.shots().length).toBe(11)
    expect(t.shots()[0]!.data).toEqual({ sourceName: '直播', imageFormat: 'jpg', imageWidth: 960, imageCompressionQuality: 60 })
    expect(t.frames[0]).toMatchObject({ mime: 'image/jpeg' })
    expect([...t.frames[0]!.data.slice(0, 2)]).toEqual([0xff, 0xd8])
    // 连接自己读一次版本，这里再读一次格式
    expect(t.obs.requests.filter((r) => r.type === 'GetVersion')).toHaveLength(2)
    // 状态没变就不重复推
    expect(t.statuses.filter((s) => s.state === 'ok')).toHaveLength(1)
  })

  it('停看就停，再看接着来；重复说“在看”不会多要', async () => {
    const t = setup()
    await t.connect()
    t.picture.setWatching(true)
    await t.step(100, 3)
    t.picture.setWatching(false)
    const n = t.shots().length
    await t.step(100, 20)
    expect(t.shots()).toHaveLength(n)
    t.picture.setWatching(true)
    t.picture.setWatching(true)
    await flush()
    expect(t.shots()).toHaveLength(n + 1)
    expect(t.picture.getStatus().state).toBe('ok')
  })

  it('格式按 OBS 报的挑：没有 jpg 用 jpeg，都没有用 png', async () => {
    for (const [formats, want, mime] of [
      [['jpeg', 'png'], 'jpeg', 'image/jpeg'],
      [['bmp', 'png'], 'png', 'image/png']
    ] as const) {
      const obs = new FakeObs()
      obs.imageFormats = [...formats]
      const t = setup({}, { obs })
      await t.connect()
      t.picture.setWatching(true)
      await flush()
      expect(t.shots()[0]!.data.imageFormat).toBe(want)
      expect(t.frames[0]!.mime).toBe(mime)
    }
  })

  it('dispose 以后不再要图，也不再推', async () => {
    const t = setup()
    await t.connect()
    t.picture.setWatching(true)
    await flush()
    t.obs.hold = true
    await t.step(100)
    const [frames, statuses] = [t.frames.length, t.statuses.length]
    t.picture.dispose()
    t.obs.release()
    await t.step(100, 20)
    t.picture.obsChanged()
    expect([t.frames.length, t.statuses.length]).toEqual([frames, statuses])
  })
})

describe('换来源、断线', () => {
  it('跟着节目场景走；同一时间只有一个请求，旧场景迟到的图不用', async () => {
    const t = setup()
    await t.connect()
    t.picture.setWatching(true)
    await flush()
    t.obs.hold = true
    await t.step(100)
    expect(t.obs.held).toHaveLength(1)
    const before = t.frames.length
    t.obs.operatorSwitch('离开画面')
    await flush()
    expect(t.obs.held).toHaveLength(1)
    t.obs.release()
    await flush()
    // 旧的那张回来了没用，马上要新场景的
    expect(t.names().slice(-2)).toEqual(['直播', '离开画面'])
    expect(t.frames).toHaveLength(before + 1)
    expect(t.picture.getStatus()).toEqual({ state: 'ok', sourceName: '离开画面' })
    // 换场景时没有先黑一下
    expect(t.statuses.filter((s) => s.state === 'waiting' && s.sourceName === '离开画面')).toHaveLength(0)
  })

  it('软件不知道现在是哪个场景时，自己问一次', async () => {
    const t = setup()
    await t.connect()
    const service = { connection: t.service.connection, view: () => ({ ...t.service.view(), currentScene: undefined }) }
    const frames: ObsPictureFrame[] = []
    const p = createObsPicture({ getObs: () => service, onStatus: () => undefined, onFrame: (f) => frames.push(f), timers: t.timers })
    p.setConfig({ enabled: true, mode: 'source', source: '', fps: 10 })
    p.setWatching(true)
    await flush()
    expect(p.getStatus()).toEqual({ state: 'ok', sourceName: '直播' })
    p.dispose()
  })

  it('节目场景改了名：用旧名字找不到，就问 OBS 现在叫什么', async () => {
    const t = setup()
    await t.connect()
    t.picture.setWatching(true)
    await flush()
    t.obs.scenes = ['离开画面', '新直播']
    t.obs.program = '新直播'
    await t.step(100)
    expect(t.picture.getStatus().state).toBe('sourceMissing')
    await t.step(3000)
    expect(t.picture.getStatus()).toEqual({ state: 'ok', sourceName: '新直播' })
  })

  it('指定来源：不存在就说没有，每 3 秒再试；有了接着来', async () => {
    const t = setup({ source: '下单特效' })
    await t.connect()
    t.picture.setWatching(true)
    await flush()
    expect(t.picture.getStatus()).toMatchObject({ state: 'sourceMissing', sourceName: '下单特效' })
    expect(t.picture.getStatus().message).toContain('没有叫“下单特效”的场景或来源')
    await t.step(100, 29)
    expect(t.shots()).toHaveLength(1)
    t.obs.inputs.add('下单特效')
    await t.step(100)
    expect(t.picture.getStatus()).toEqual({ state: 'ok', sourceName: '下单特效' })
    // 节目场景变了，和指定的来源无关，不打断
    const n = t.shots().length
    t.obs.operatorSwitch('离开画面')
    await flush()
    expect(t.shots()).toHaveLength(n)
    t.set({ source: '离开视频' })
    await flush()
    expect(t.picture.getStatus()).toEqual({ state: 'ok', sourceName: '离开视频' })
  })

  it('来源没有画面、给的图是坏的：如实说，1 秒后再试', async () => {
    const t = setup({ source: '离开视频' })
    t.obs.screenshots.set('离开视频', '')
    await t.connect()
    t.picture.setWatching(true)
    await flush()
    expect(t.picture.getStatus()).toMatchObject({ state: 'waiting', message: expect.stringContaining('现在没有画面') })
    t.obs.screenshots.set('离开视频', 'data:image/jpeg;base64,AAAA')
    await t.step(1000)
    expect(t.picture.getStatus()).toMatchObject({ state: 'waiting', message: expect.stringContaining('打不开') })
    expect(t.frames).toHaveLength(0)
    t.obs.screenshots.delete('离开视频')
    await t.step(1000)
    expect(t.picture.getStatus().state).toBe('ok')
  })

  it('断线：说没连上；重连以后自己接着来，重新读一次格式', async () => {
    const t = setup()
    await t.connect()
    t.picture.setWatching(true)
    await flush()
    t.obs.hold = true
    await t.step(100)
    t.obs.live()[0]!.drop()
    await flush()
    expect(t.picture.getStatus()).toEqual({ state: 'notConnected', message: '和 OBS 的连接断了。会自动重连。' })
    t.obs.hold = false
    t.obs.held = []
    const [shots, versions] = [t.shots().length, t.obs.requests.filter((r) => r.type === 'GetVersion').length]
    await t.step(999)
    expect(t.shots()).toHaveLength(shots)
    await t.step(1)
    await flush()
    expect(t.picture.getStatus()).toEqual({ state: 'ok', sourceName: '直播' })
    expect(t.obs.requests.filter((r) => r.type === 'GetVersion')).toHaveLength(versions + 2)
  })

  it('没打开 OBS 连接和连不上，说法分得开；反复重连不重复推', async () => {
    const off = setup({}, { obsEnabled: false })
    await off.connect()
    off.picture.setWatching(true)
    expect(off.picture.getStatus()).toMatchObject({ state: 'notConnected', message: expect.stringMatching(/还没打开 OBS 连接.*开播配置 → 播素材/) })

    const obs = new FakeObs()
    obs.down = true
    const down = setup({}, { obs })
    await down.connect()
    down.picture.setWatching(true)
    expect(down.picture.getStatus().message).toMatch(/^连不上 OBS.*会自动重连。$/)
    const n = down.statuses.length
    await down.step(1000, 20)
    expect(obs.sockets.length).toBeGreaterThan(3)
    expect(down.statuses).toHaveLength(n)

    const pw = setup({}, { obs: new FakeObs('要密码') })
    await pw.connect()
    expect(pw.picture.getStatus().message).toMatch(/还没填.*“OBS 连接”里改/)
  })

  it('OBS 半天不回应（请求超时）：说没有回应，之后接着试', async () => {
    const t = setup()
    await t.connect()
    t.picture.setWatching(true)
    await flush()
    t.obs.hold = true
    await t.step(100)
    await t.step(5000)
    expect(t.picture.getStatus()).toMatchObject({ state: 'waiting', message: 'OBS 没有回应，正在重试。' })
    t.obs.release()
    await flush()
    await t.step(3000)
    expect(t.picture.getStatus().state).toBe('ok')
  })

  it('接收方出错不会往外抛，也不停', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const t = setup()
    await t.connect()
    const p = createObsPicture({
      getObs: () => t.service,
      onStatus: () => {
        throw new Error('窗口没了')
      },
      onFrame: () => {
        throw new Error('窗口没了')
      },
      timers: t.timers
    })
    p.setConfig({ enabled: true, mode: 'source', source: '', fps: 10 })
    p.setWatching(true)
    await t.step(100, 3)
    expect(t.shots().length).toBeGreaterThan(2)
    p.dispose()
    log.mockRestore()
  })
})

describe('不拖慢 OBS', () => {
  it('连续 3 张慢就降一档，状态变 slow；一直慢就一直降，最慢每秒不到 1 张', async () => {
    const t = setup()
    await t.connect()
    t.picture.setWatching(true)
    await flush()
    await t.slowShots(300, 2)
    expect(t.picture.getStatus().state).toBe('ok')
    await t.slowShots(300, 1)
    expect(t.picture.getStatus()).toMatchObject({ state: 'slow', message: expect.stringContaining('每秒约 5 张') })
    const gaps = await t.slowShots(300, 20)
    // 每张至少歇和要图一样久；降到底以后间隔 1 秒（含要图的 300 毫秒）
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(300)
    expect(gaps.at(-1)).toBe(700)
    expect(t.picture.getStatus().message).toContain('每秒约 1 张')
  })

  it('快了以后一档一档加回来，最后变回 ok；刚加回去又慢，下次等得更久', async () => {
    const t = setup()
    await t.connect()
    t.picture.setWatching(true)
    await flush()
    await t.slowShots(300, 3)
    expect(t.picture.getStatus().state).toBe('slow')
    t.obs.hold = false
    await t.step(100, 45)
    expect(t.picture.getStatus().state).toBe('slow')
    await t.step(100, 10)
    expect(t.picture.getStatus().state).toBe('ok')
    await t.slowShots(300, 3)
    t.obs.hold = false
    await t.step(100, 80)
    expect(t.picture.getStatus().state).toBe('slow')
    await t.step(100, 25)
    expect(t.picture.getStatus().state).toBe('ok')
  })

  it('竖屏画布按长边 960 要，不按宽 960', async () => {
    const t = setup()
    // 1080×1920 的竖图头（只有 SOF 段）
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 1920 >> 8, 1920 & 255, 1080 >> 8, 1080 & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9])
    t.obs.screenshots.set('直播', `data:image/jpg;base64,${jpeg.toString('base64')}`)
    await t.connect()
    t.picture.setWatching(true)
    await flush()
    await t.step(100, 2)
    expect(t.shots().map((r) => r.data.imageWidth)).toEqual([960, 540, 540])
  })
})

describe('单看的来源没在 OBS 里显示', () => {
  it('说明白动画不会动，图照样给；在 OBS 里显示出来以后几秒内恢复；每 3 秒最多问一次', async () => {
    const t = setup({ source: '离开视频' })
    t.obs.hidden.add('离开视频')
    await t.connect()
    t.picture.setWatching(true)
    await t.step(100, 5)
    expect(t.picture.getStatus()).toMatchObject({ state: 'notShowing', sourceName: '离开视频' })
    expect(t.picture.getStatus().message).toContain('动画不会动')
    expect(t.frames.length).toBeGreaterThan(2)
    const asked = () => t.obs.requests.filter((r) => r.type === 'GetSourceActive').length
    expect(asked()).toBe(1)
    t.obs.hidden.clear()
    await t.step(100, 32)
    expect(t.picture.getStatus()).toEqual({ state: 'ok', sourceName: '离开视频' })
    expect(asked()).toBe(2)
  })

  it('跟着节目场景时不用问；来源不存在还是说没有这个来源', async () => {
    const t = setup()
    await t.connect()
    t.picture.setWatching(true)
    await t.step(100, 40)
    expect(t.obs.requests.some((r) => r.type === 'GetSourceActive')).toBe(false)
    t.set({ source: '没有的' })
    await t.step(100, 3)
    expect(t.picture.getStatus().state).toBe('sourceMissing')
  })
})

describe('选来源、只读', () => {
  it('列出场景（按 OBS 界面顺序）和有画面的来源；没连上说原因', async () => {
    const t = setup()
    expect(await t.picture.listSources()).toMatchObject({ ok: false, message: expect.any(String), scenes: [], inputs: [] })
    await t.connect()
    t.obs.inputs = new Set(['下单特效', '麦克风', '桌面声音', '摄像头'])
    t.obs.inputKinds = new Map([
      ['下单特效', 'browser_source'],
      ['麦克风', 'wasapi_input_capture'],
      ['桌面声音', 'wasapi_output_capture'],
      ['摄像头', 'dshow_input']
    ])
    expect(await t.picture.listSources()).toEqual({ ok: true, scenes: ['直播', '离开画面'], inputs: ['下单特效', '摄像头'] })
  })

  it('OBS 给了 inputKindCaps 就按它认有没有画面', () => {
    expect(
      pictureInputs([
        { inputName: '甲', inputKind: 'some_plugin', inputKindCaps: 2 },
        { inputName: '乙', inputKind: 'some_plugin', inputKindCaps: 3 },
        { inputName: '丙', inputKind: 'coreaudio_output_capture' },
        { inputKind: 'browser_source' }
      ])
    ).toEqual(['乙'])
    expect(pictureInputs(undefined)).toEqual([])
  })

  it('全程只发只读请求', async () => {
    const t = setup()
    await t.connect()
    t.picture.setWatching(true)
    await t.step(100, 5)
    t.set({ source: '没有的' })
    await t.step(3000, 2)
    t.set({ source: '' })
    t.obs.scenes = ['改名了']
    t.obs.program = '改名了'
    await t.step(3000, 3)
    await t.picture.listSources()
    const allowed = ['GetVersion', 'GetSceneList', 'GetCurrentProgramScene', 'GetInputList', 'GetSourceScreenshot', 'GetSourceActive']
    expect([...new Set(t.obs.requests.map((r) => r.type))].sort()).toEqual([...allowed].sort())
  })
})

describe('认图片', () => {
  it('格式按文件头认，长度异常、不是图片的不要', () => {
    expect(decodeImage(undefined)).toBeUndefined()
    expect(decodeImage('data:text/html;base64,/9j/')).toBeUndefined()
    expect(decodeImage('data:image/png;base64,')).toBeUndefined()
    expect(decodeImage(`data:image/png;base64,${'A'.repeat(8_000_001)}`)).toBeUndefined()
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBeUndefined()
  })
})
