/**
 * OBS 方式播货号素材（假 OBS + 假时钟）：先读原值、换媒体源的文件、切场景、从头播；停下切回后换回原来的文件。
 * 只改指定媒体源的 local_file / is_local_file / looping。
 */
import { describe, expect, it } from 'vitest'
import { createMediaController, type MediaLogEntry } from '../controller'
import { FakeObs, flush } from '../obs/fakeObs'
import type { createObsSecretStore } from '../obs/secret'
import { createObsService } from '../obs/service'
import type { ObsSwitchLog } from '../obs/switcher'
import { fakePlayer, fakeTimers, settingsWith } from '../testkit'
import type { MediaCueSettings } from '../types'
import { catalogItem, fakeCatalog } from './fakeCatalog'
import { resolveProductMedia } from './resolver'
import { defaultProductMediaSettings, type ProductMediaSettings } from './types'
import type { ProductMediaIndex } from './mediaIndex'
import { createProductVoice } from './voice'

const memSecret = () => ({ canStore: () => true, has: () => false, get: () => undefined, set: () => undefined }) as unknown as ReturnType<typeof createObsSecretStore>

async function setup(patchObs?: (o: FakeObs) => void) {
  const timers = fakeTimers()
  const obs = new FakeObs()
  obs.scenes = ['直播', '货号素材']
  obs.inputs.add('货号视频')
  obs.inputSettings.set('货号视频', { local_file: 'C:\\素材\\占位.mp4', looping: true })
  patchObs?.(obs)
  const window = fakePlayer()
  const logs: Array<MediaLogEntry & { product?: unknown }> = []
  const switchLogs: ObsSwitchLog[] = []
  const alerts: string[] = []
  const settings: MediaCueSettings = { ...settingsWith([]), obs: { enabled: true, url: 'ws://127.0.0.1:4455' } }
  const pm: ProductMediaSettings = { ...defaultProductMediaSettings(), enabled: true, folder: '/素材', playMode: 'obs', obs: { scene: '货号素材', mediaInput: '货号视频' } }
  const catalog = fakeCatalog([catalogItem('ABC123', [], { productIds: ['1001'] })])
  const index: ProductMediaIndex = {
    root: '/素材',
    at: 1,
    entries: [{ norm: 'abc123', files: [{ path: 'D:\\素材\\ABC123\\上脚.mp4', rel: 'ABC123/上脚.mp4', kind: 'video', token: 'pm-1.mp4' }] }],
    files: 1,
    codes: 1,
    truncated: false,
    byToken: new Map()
  }
  let paused = false
  // eslint-disable-next-line prefer-const
  let controller: ReturnType<typeof createMediaController>
  const voice = createProductVoice({
    getSettings: () => pm,
    getCueSettings: () => settings,
    isPaused: () => paused,
    resolve: (type) => resolveProductMedia({ explain: { cartIndex: 3, productId: '1001' }, catalog, index, settings: pm }, type),
    log: (e) => logs.push(e),
    onChange: () => undefined,
    timers
  })
  const service = createObsService({
    getSettings: () => settings.obs,
    secret: memSecret(),
    socketFactory: obs.factory,
    timers,
    onReport: (r) => controller.onPlayerReport(r),
    onSwitchLog: (e) => switchLogs.push(e),
    onAlert: (m) => alerts.push(m)
  })
  controller = createMediaController({
    getSettings: () => settings,
    isPaused: () => paused,
    player: {
      play: (c) => (c.obs ? service.play(c) : window.play(c)),
      stop: (id) => {
        service.stopPlay(id)
        window.stop(id)
      },
      isOpen: () => true
    },
    resolveFile: (name) => index.byToken.get(name)?.path ?? null,
    urlFor: (n) => n,
    log: (e) => {
      const info = voice.infoFor(e.cueId)
      logs.push(info ? { ...e, product: info } : e)
    },
    alert: (m) => alerts.push(m),
    tts: () => ({ available: true }),
    timers,
    voiceExtra: (r, i) => voice.match(r, i)
  })
  const media = index.entries[0]!.files[0]!
  index.byToken.set(media.token, media)
  controller.onEngineMode('running')
  service.start()
  await flush()
  let n = 0
  const say = async (text: string) => {
    controller.pushAsr({ sentenceId: `s${++n}`, text, isFinal: true, at: timers.now() })
    await flush()
    // 换文件后过 0.8 秒再读一次时长
    timers.advance(800)
    await flush()
  }
  const sets = () => obs.requests.filter((r) => r.type === 'SetInputSettings')
  return { controller, service, obs, timers, logs, switchLogs, alerts, settings, pm, say, sets, index, setPaused: (p: boolean) => (paused = p) }
}

describe('OBS 方式播货号素材', () => {
  it.each(['文件已失效', '解析出不同文件'])('切换前扫描令牌校验失败（%s），不换文件也不切场景', async (reason) => {
    const t = await setup()
    const file = t.index.entries[0]!.files[0]!
    if (reason === '文件已失效') t.index.byToken.clear()
    else t.index.byToken.set(file.token, { ...file, path: 'D:\\素材\\其他.mp4' })
    await t.say('看一下上脚')
    expect(t.sets()).toHaveLength(0)
    expect(t.obs.program).toBe('直播')
    expect(t.alerts.join()).toContain('请重新扫描')
    expect(t.logs.at(-1)?.status).toBe('failed')
  })
  it('先读原值，再换文件（只动 local_file / is_local_file / looping），再切场景、从头播', async () => {
    const t = await setup()
    await t.say('给大家看一下上脚效果')
    const types = t.obs.requests.map((r) => r.type).filter((x) => !['GetVersion', 'GetSceneList', 'GetMediaInputStatus'].includes(x))
    expect(types).toEqual(['GetCurrentProgramScene', 'GetInputSettings', 'SetInputSettings', 'SetCurrentProgramScene', 'TriggerMediaInputAction'])
    expect(t.sets()[0]!.data).toEqual({ inputName: '货号视频', inputSettings: { local_file: 'D:\\素材\\ABC123\\上脚.mp4', is_local_file: true, looping: false }, overlay: true })
    expect(t.obs.program).toBe('货号素材')
    expect(t.controller.getStatus().playing?.started).toBe(true)
    expect(t.switchLogs.map((l) => l.summary).join('\n')).toContain('换成文件“上脚.mp4”')
  })
  it('播完切回原场景，然后把文件换回原来的（原来没写的字段按 OBS 默认值换回）', async () => {
    const t = await setup()
    await t.say('看一下上脚')
    // 自己发了“从头播”以后 1 秒内的“播完”不算
    t.timers.advance(1000)
    t.obs.event('MediaInputPlaybackEnded', { inputName: '货号视频' })
    await flush()
    expect(t.obs.program).toBe('直播')
    expect(t.sets()).toHaveLength(2)
    expect(t.sets()[1]!.data.inputSettings).toEqual({ local_file: 'C:\\素材\\占位.mp4', is_local_file: true, looping: true })
    expect(t.obs.inputSettings.get('货号视频')).toMatchObject({ local_file: 'C:\\素材\\占位.mp4', looping: true, is_local_file: true })
    expect(t.logs.at(-1)).toMatchObject({ status: 'succeeded', product: { code: 'ABC123' } })
    // 切回在前，换回文件在后
    const order = t.obs.requests.map((r) => r.type)
    expect(order.lastIndexOf('SetCurrentProgramScene')).toBeLessThan(order.lastIndexOf('SetInputSettings'))
  })
  it.each([null, 9e15])('读不到素材时长（%s）：到设置的最长秒数切回并换回文件，不等 10 分钟', async (duration) => {
    const t = await setup((o) => (o.mediaDuration = duration))
    await t.say('看一下上脚')
    expect(t.obs.program).toBe('货号素材')
    t.timers.advance(t.pm.maxPlaySec * 1000)
    await flush()
    expect(t.obs.program).toBe('直播')
    expect(t.obs.inputSettings.get('货号视频')!['local_file']).toBe('C:\\素材\\占位.mp4')
    expect(t.logs.at(-1)).toMatchObject({ status: 'succeeded' })
  })
  it('一键接管：切回并换回文件', async () => {
    const t = await setup()
    await t.say('看一下上脚')
    t.setPaused(true)
    t.controller.onEngineMode('paused')
    await flush()
    expect(t.obs.program).toBe('直播')
    expect(t.obs.inputSettings.get('货号视频')!['local_file']).toBe('C:\\素材\\占位.mp4')
  })
  it('停止口令：切回并换回文件', async () => {
    const t = await setup()
    await t.say('看一下上脚')
    await t.say('我回来了')
    expect(t.obs.program).toBe('直播')
    expect(t.obs.inputSettings.get('货号视频')!['local_file']).toBe('C:\\素材\\占位.mp4')
  })
  it('运营自己在 OBS 里切走了：不再切回，但把文件换回', async () => {
    const t = await setup()
    await t.say('看一下上脚')
    t.obs.operatorSwitch('直播')
    await flush()
    expect(t.obs.inputSettings.get('货号视频')!['local_file']).toBe('C:\\素材\\占位.mp4')
    expect(t.logs.at(-1)!.status).toBe('cancelled')
  })
  it('媒体源不存在：不换文件、不切场景、告警', async () => {
    const t = await setup((o) => o.inputs.delete('货号视频'))
    await t.say('看一下上脚')
    expect(t.obs.program).toBe('直播')
    expect(t.sets()).toHaveLength(0)
    expect(t.alerts.join()).toContain('没有叫“货号视频”的来源')
  })
  it('指定的来源不是“媒体源”：不换、不切', async () => {
    const t = await setup((o) => o.inputKinds.set('货号视频', 'vlc_source'))
    await t.say('看一下上脚')
    expect(t.sets()).toHaveLength(0)
    expect(t.obs.program).toBe('直播')
    expect(t.alerts.join()).toContain('不是“媒体源”')
  })
  it('场景不存在：文件换了也马上换回，画面不切', async () => {
    const t = await setup((o) => (o.scenes = ['直播']))
    await t.say('看一下上脚')
    expect(t.obs.program).toBe('直播')
    expect(t.obs.inputSettings.get('货号视频')!['local_file']).toBe('C:\\素材\\占位.mp4')
    expect(t.alerts.join()).toContain('没有场景“货号素材”')
  })
  it('换文件的过程中被一键接管：不切场景，文件换回', async () => {
    const t = await setup()
    t.controller.pushAsr({ sentenceId: 'x', text: '看一下上脚', isFinal: true, at: 0 })
    // 等到 SetInputSettings 发出去之前挂住
    await flush(4)
    t.obs.hold = true
    await flush()
    t.setPaused(true)
    t.controller.onEngineMode('paused')
    t.obs.release()
    await flush()
    t.obs.release()
    await flush()
    expect(t.obs.program).toBe('直播')
    expect(t.obs.inputSettings.get('货号视频')!['local_file']).toBe('C:\\素材\\占位.mp4')
  })
  it('换文件时 OBS 卡住没回应，缓过来以后才真的换掉：马上又换回；画面没切', async () => {
    for (const how of ['wait', 'takeover'] as const) {
      const t = await setup()
      const before = { ...t.obs.inputSettings.get('货号视频')! }
      t.obs.hold = true
      t.controller.pushAsr({ sentenceId: 'x', text: '看一下上脚', isFinal: true, at: 0 })
      await flush()
      // 现在的场景、媒体源的原值都读到了，换文件的请求挂着
      for (let i = 0; i < 2; i++) {
        t.obs.held.shift()!()
        await flush()
      }
      expect(t.obs.held).toHaveLength(1)
      if (how === 'takeover') t.controller.onEngineMode('paused')
      t.timers.advance(5000)
      await flush()
      expect(t.controller.getStatus().playing).toBeUndefined()
      t.obs.release()
      await flush()
      expect(t.sets().map((r) => r.data.inputSettings.local_file)).toEqual(['D:\\素材\\ABC123\\上脚.mp4', before['local_file']])
      expect(t.obs.inputSettings.get('货号视频')).toMatchObject(before)
      expect(t.obs.program).toBe('直播')
    }
  })
  it('切回时 OBS 卡住没回应，缓过来以后：画面切回，文件也换回', async () => {
    const t = await setup()
    await t.say('看一下上脚')
    t.obs.hold = true
    t.controller.onEngineMode('paused')
    await flush()
    t.timers.advance(5000)
    await flush()
    expect(t.alerts.join()).toContain('请在 OBS 里手动切回')
    t.obs.release()
    await flush()
    expect(t.obs.program).toBe('直播')
    expect(t.obs.inputSettings.get('货号视频')!['local_file']).toBe('C:\\素材\\占位.mp4')
  })
  it('OBS 明确说换不了文件：没换就不用换回', async () => {
    const t = await setup()
    const handle = t.obs.handle.bind(t.obs)
    t.obs.handle = (s, msg) => (msg.d['requestType'] === 'SetInputSettings' ? s.out(7, { requestType: 'SetInputSettings', requestId: msg.d['requestId'], requestStatus: { result: false, code: 400, comment: '不行' } }) : handle(s, msg))
    await t.say('看一下上脚')
    expect(t.alerts.join()).toContain('文件没换成')
    expect(t.switchLogs.map((l) => l.summary).join()).not.toContain('换回')
    expect(t.obs.program).toBe('直播')
  })
})
