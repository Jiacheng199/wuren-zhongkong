import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeObs, flush } from '../obs/fakeObs'
import type { ObsSecretStore } from '../obs/secret'
import { createObsService } from '../obs/service'
import { fakeTimers } from '../testkit'
import { createMediaPins } from './mediaPins'

let dir: string
let first: string
let second: string
const input = '离开视频'
const url = 'ws://127.0.0.1:4455'
const cached = (tag: string) => join(dir, 'product-media', 'f'.repeat(32), tag.repeat(64) + '-' + '1'.repeat(16) + '.mp4')

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'obs-pins-')))
  first = cached('a')
  second = cached('b')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

async function setup(obs = new FakeObs(), address = url) {
  const timers = fakeTimers()
  const released = vi.fn()
  const pins = createMediaPins(dir, released)
  const reports = vi.fn()
  const service = createObsService({
    getSettings: () => ({ enabled: true, url: address }),
    secret: { get: () => undefined } as ObsSecretStore,
    socketFactory: obs.factory,
    mediaPins: pins,
    timers,
    onReport: reports
  })
  service.start()
  await flush()
  const play = async (localFile: string) => {
    service.play({
      playId: localFile, cueId: 'product', name: '上脚', kind: 'video', url: '', volume: 1, output: {}, loop: false,
      obs: { scene: '离开画面', mediaInput: input, durationSec: 10, localFile }
    })
    await flush()
  }
  const attached = () => obs.inputSettings.get(input)?.['local_file']
  return { obs, service, timers, pins, released, reports, play, attached }
}

describe('货号素材缓存和 OBS 媒体源', () => {
  it('同一文件重新播放后，上一次迟到的释放不能撤销新保护', () => {
    const pins = createMediaPins(dir, vi.fn())
    const previous = pins.hold(url, input, '', first)!
    const current = pins.hold(url, input, '', first)!
    previous()
    expect(pins.protected(first)).toBe(true)
    current()
    expect(pins.protected(first)).toBe(false)
  })

  it('交给 OBS 前已经持久保留，停止、切回场景都不提前释放，换回原文件才释放', async () => {
    const t = await setup()
    t.obs.hold = true
    await t.play(first)
    for (let i = 0; i < 2; i++) {
      t.obs.held.shift()!()
      await flush()
    }
    expect(t.attached()).toBe('/obs/离开.mp4')
    expect(createMediaPins(dir, vi.fn()).protected(first)).toBe(true)
    t.obs.release()
    await flush()
    expect(t.attached()).toBe(first)
    t.obs.hold = true
    t.service.stopPlay()
    await flush()
    t.obs.held.shift()!()
    await flush()
    expect(t.obs.program).toBe('直播')
    expect(t.pins.protected(first)).toBe(true)
    expect(t.released).not.toHaveBeenCalled()
    t.obs.release()
    await flush()
    expect(t.attached()).toBe('/obs/离开.mp4')
    expect(t.released).toHaveBeenCalledOnce()
    expect(createMediaPins(dir, vi.fn()).protected(first)).toBe(false)
  })

  it('上一条还没切回就换片，迟到的恢复不释放下一条，最终恢复原文件', async () => {
    const t = await setup()
    await t.play(first)
    t.obs.hold = true
    await t.play(second)
    expect(t.pins.protected(first)).toBe(true)
    t.obs.release()
    await flush()
    expect(t.attached()).toBe(second)
    expect(t.pins.protected(second)).toBe(true)
    expect(t.pins.protected(first)).toBe(false)
    t.service.stopPlay()
    await flush()
    expect(t.attached()).toBe('/obs/离开.mp4')
    expect(t.pins.protected(second)).toBe(false)
  })

  it.each(['断线', '切回失败', '换回失败', '退出'])('%s 保留到重启，只在原 OBS 明确换掉文件后释放', async (why) => {
    const t = await setup()
    await t.play(first)
    if (why === '断线') t.obs.live()[0]!.drop()
    if (why === '切回失败') t.obs.scenes = ['离开画面']
    if (why === '换回失败') t.obs.inputs.delete(input)
    if (why !== '退出') t.service.stopPlay()
    await flush()
    t.service.stop()
    expect(t.attached()).toBe(first)
    const other = await setup(new FakeObs(), 'ws://127.0.0.1:4456')
    expect(other.pins.protected(first)).toBe(true)
    other.service.stop()
    const restarted = await setup(t.obs)
    expect(restarted.pins.protected(first)).toBe(true)
    t.obs.inputs.add(input)
    t.obs.inputSettings.set(input, { local_file: '/obs/其他.mp4' })
    const before = t.obs.requests.length
    restarted.service.restart()
    await flush()
    expect(restarted.pins.protected(first)).toBe(false)
    expect(restarted.released).toHaveBeenCalledOnce()
    expect(t.obs.requests.slice(before).every((r) => r.type.startsWith('Get'))).toBe(true)
  })

  it('OBS 原来挂着另一个缓存文件，播放期间一起保留，换回后仍保留原文件', async () => {
    const t = await setup()
    t.obs.inputSettings.set(input, { local_file: first })
    await t.play(second)
    expect(t.pins.protected(first)).toBe(true)
    expect(t.pins.protected(second)).toBe(true)
    t.service.stopPlay()
    await flush()
    expect(t.attached()).toBe(first)
    expect(t.pins.protected(first)).toBe(true)
    expect(t.pins.protected(second)).toBe(false)
  })

  it('换入文件时接管，确认换回以前一直保留；OBS 明确拒绝换入则释放', async () => {
    for (const reject of [false, true]) {
      const t = await setup()
      t.obs.hold = true
      await t.play(first)
      for (let i = 0; i < 2; i++) {
        t.obs.held.shift()!()
        await flush()
      }
      t.service.stopPlay()
      if (reject) t.obs.inputs.delete(input)
      t.obs.held.shift()!()
      await flush()
      expect(t.pins.protected(first)).toBe(!reject)
      t.obs.release()
      await flush()
      expect(t.attached()).toBe('/obs/离开.mp4')
      expect(t.pins.protected(first)).toBe(false)
      expect(t.released).toHaveBeenCalledOnce()
    }
  })

  it('重连回话迟到，不再按较早读到的文件清理本次播放', async () => {
    const t = await setup()
    await t.play(first)
    t.obs.live()[0]!.drop()
    await flush()
    t.obs.operatorSwitch('直播')
    t.obs.inputSettings.set(input, { local_file: '/obs/已更换.mp4' })
    const handle = t.obs.handle.bind(t.obs)
    let late: (() => void) | undefined
    t.obs.handle = (socket, msg) => {
      if (msg.d['requestType'] === 'GetInputSettings' && !late) {
        late = () => socket.out(7, {
          requestId: msg.d['requestId'], requestStatus: { result: true, code: 100 },
          responseData: { inputKind: 'ffmpeg_source', inputSettings: { local_file: '/obs/已更换.mp4' } }
        })
      } else handle(socket, msg)
    }
    t.timers.advance(2000)
    await flush()
    await t.play(first)
    late!()
    await flush()
    expect(t.attached()).toBe(first)
    expect(t.pins.protected(first)).toBe(true)
  })

  it('重连和再次换片都读不到有效设置时，保留旧缓存，也不改来源', async () => {
    const t = await setup()
    await t.play(first)
    t.obs.live()[0]!.drop()
    t.obs.operatorSwitch('直播')
    const handle = t.obs.handle.bind(t.obs)
    t.obs.handle = (socket, msg) => {
      if (msg.d['requestType'] === 'GetInputSettings') {
        socket.out(7, { requestId: msg.d['requestId'], requestStatus: { result: true, code: 100 }, responseData: { inputKind: 'ffmpeg_source' } })
      } else handle(socket, msg)
    }
    t.timers.advance(2000)
    await flush()
    await t.play(second)
    expect(t.pins.protected(first)).toBe(true)
    expect(t.pins.protected(second)).toBe(false)
    expect(t.attached()).toBe(first)
    expect(t.obs.program).toBe('直播')
  })

  it.each(['损坏', '不可写'])('持久记录%s时不冒险把新缓存交给 OBS，普通文件照播', async (reason) => {
    const path = join(dir, 'media-pins.json')
    if (reason === '损坏') writeFileSync(path, '{')
    const t = await setup()
    if (reason === '不可写') mkdirSync(path)
    await t.play(first)
    expect(t.obs.program).toBe('直播')
    expect(t.obs.requests.some((r) => r.type === 'SetInputSettings')).toBe(false)
    expect(t.reports).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))
    if (reason === '损坏') expect(t.pins.protected(second)).toBe(true)
    await t.play('/obs/本机.mp4')
    expect(t.attached()).toBe('/obs/本机.mp4')
  })

  it('播放普通本机文件不创建持久记录、不通知清理', async () => {
    const t = await setup()
    await t.play(join(dir, '运营素材', '上脚.mp4'))
    t.service.stopPlay()
    await flush()
    expect(readdirSync(dir)).toEqual([])
    expect(t.released).not.toHaveBeenCalled()
  })
})
