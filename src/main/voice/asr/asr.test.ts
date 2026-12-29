import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import type { Engine } from '@shared/engine'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type EngineState } from '@shared/types'
import type { MicSource } from '../channels'
import { createVoice } from '../index'
import { createParaformerAsr, createParaformerFromEnv, DEFAULT_PARAFORMER_URL, type AsrUsage, type MiniSocket } from './paraformer'
import { createReplayAsr, parseReplayScript } from './replay'
import type { AsrError, AsrListeners, AsrResult, AsrState, Timers } from './types'

const fakeTimers: Timers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

function collect(): AsrListeners & { results: AsrResult[]; states: AsrState[]; errors: AsrError[] } {
  const results: AsrResult[] = []
  const states: AsrState[] = []
  const errors: AsrError[] = []
  return {
    results,
    states,
    errors,
    onResult: (r) => results.push(r),
    onState: (s) => states.push(s),
    onError: (e) => errors.push(e)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
})
afterEach(() => vi.useRealTimers())

describe('parseReplayScript', () => {
  it('认 分:秒、秒、不写时间、注释', () => {
    const lines = parseReplayScript(`
      # 注释
      00:05 讲解 3 号链接
      12.5 弹一下五号链接
      来看 9 号链接
      1:15 停一下
    `)
    expect(lines).toEqual([
      { at: 5000, text: '讲解 3 号链接' },
      { at: 12500, text: '弹一下五号链接' },
      { at: 15500, text: '来看 9 号链接' },
      { at: 75000, text: '停一下' }
    ])
  })
})

describe('createReplayAsr', () => {
  it('按时间吐中间结果再吐最终结果，同一句同一个 id，放完关闭', async () => {
    const asr = createReplayAsr({ script: '1 讲解三号链接\n3 停一下', timers: fakeTimers })
    const l = collect()
    await asr.start(l)
    expect(asr.needsAudio).toBe(false)
    vi.advanceTimersByTime(999)
    expect(l.results).toHaveLength(0)
    vi.advanceTimersByTime(1)
    expect(l.results[0]).toEqual({ sentenceId: 'replay-0', text: '讲解三', isFinal: false, at: 1000 })
    vi.advanceTimersByTime(5000)
    const first = l.results.filter((r) => r.sentenceId === 'replay-0')
    expect(first.map((r) => r.text)).toEqual(['讲解三', '讲解三号链接'])
    expect(first.at(-1)!.isFinal).toBe(true)
    expect(l.results.at(-1)).toMatchObject({ sentenceId: 'replay-1', text: '停一下', isFinal: true })
    expect(l.states).toEqual(['open', 'closed'])
  })

  it('写了语速的按真人的速度一个字一个字吐，说完之前只有中间结果', async () => {
    const text = '这双鞋里面是加厚的，就挂在七号链接'
    const asr = createReplayAsr({ script: `1 [5字/秒] ${text}`, timers: fakeTimers })
    const l = collect()
    await asr.start(l)
    vi.advanceTimersByTime(1000 + 9 * 200)
    expect(l.results).toHaveLength(10)
    expect(l.results.at(-1)).toMatchObject({ text: text.slice(0, 10), isFinal: false, at: 2800 })
    vi.advanceTimersByTime(20_000)
    expect(l.results.filter((r) => r.isFinal).map((r) => [r.text, r.at])).toEqual([[text, 1000 + (text.length - 1) * 200]])
  })

  it('stop 之后不再吐结果', async () => {
    const asr = createReplayAsr({ script: '1 讲解三号链接', timers: fakeTimers })
    const l = collect()
    await asr.start(l)
    await asr.stop()
    vi.advanceTimersByTime(10000)
    expect(l.results).toHaveLength(0)
  })
})

class FakeSocket implements MiniSocket {
  sent: Array<string | Uint8Array> = []
  closed = false
  /** 设成 true：发出去的都失败（连接已经断了） */
  broken = false
  private handlers: Record<string, Array<(...a: unknown[]) => void>> = {}
  constructor(
    public url: string,
    public headers: Record<string, string>
  ) {}
  on(event: string, fn: (...a: never[]) => void): this {
    ;(this.handlers[event] ??= []).push(fn as (...a: unknown[]) => void)
    return this
  }
  emit(event: string, ...args: unknown[]): void {
    this.handlers[event]?.forEach((h) => h(...args))
  }
  send(data: string | Uint8Array, cb?: (err?: Error) => void): void {
    this.sent.push(data)
    cb?.(this.broken ? new Error('连接断了') : undefined)
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    this.emit('close', 1000, '')
  }
  json(i: number): { header: Record<string, string>; payload: Record<string, unknown> } {
    return JSON.parse(this.sent[i] as string)
  }
  server(event: string, extra: Record<string, unknown> = {}): void {
    const { header, payload } = extra as { header?: object; payload?: object }
    this.emit('message', Buffer.from(JSON.stringify({ header: { event, ...header }, payload: payload ?? {} })), false)
  }
  sentence(text: string, end: boolean): void {
    this.server('result-generated', { payload: { output: { sentence: { text, sentence_end: end, heartbeat: false } } } })
  }
}

function makeParaformer(extra: Partial<Parameters<typeof createParaformerAsr>[0]> = {}) {
  const sockets: FakeSocket[] = []
  const asr = createParaformerAsr({
    apiKey: 'test-key',
    timers: fakeTimers,
    socketFactory: (url, headers) => {
      const s = new FakeSocket(url, headers)
      sockets.push(s)
      return s
    },
    ...extra
  })
  return { asr, sockets }
}

describe('createParaformerAsr', () => {
  it('握手带密钥，连上发 run-task，task-started 后才发音频', async () => {
    const { asr, sockets } = makeParaformer({ vocabularyId: 'vocab-x' })
    const l = collect()
    await asr.start(l)
    const s = sockets[0]!
    expect(s.headers['Authorization']).toBe('Bearer test-key')
    s.emit('open')
    const run = s.json(0)
    expect(run.header).toMatchObject({ action: 'run-task', streaming: 'duplex' })
    expect(run.payload).toMatchObject({
      task_group: 'audio',
      task: 'asr',
      function: 'recognition',
      model: 'paraformer-realtime-v2',
      parameters: { format: 'pcm', sample_rate: 16000, vocabulary_id: 'vocab-x', max_sentence_silence: 800, multi_threshold_mode_enabled: true }
    })
    asr.sendAudio(new Int16Array(160))
    expect(s.sent).toHaveLength(1) // 还没 task-started，丢弃
    s.server('task-started')
    expect(l.states.at(-1)).toBe('open')
    asr.sendAudio(new Int16Array(160))
    expect(s.sent[1]).toBeInstanceOf(Uint8Array)
    expect((s.sent[1] as Uint8Array).byteLength).toBe(320)
  })

  it('切换和断线重连都用所选模型，不串用热词表，旧连接迟到的消息不影响新任务', async () => {
    const { asr, sockets } = makeParaformer({ vocabularyId: 'vocab-x' })
    const l = collect()
    await asr.start(l, 'paraformer-realtime-v2')
    const old = sockets[0]!
    old.emit('open')
    await asr.stop()
    await asr.start(l, 'fun-asr-realtime')
    sockets[1]!.emit('open')
    const run = sockets[1]!.json(0)
    expect(run.payload).toMatchObject({ model: 'fun-asr-realtime', parameters: { sample_rate: 16000, format: 'pcm', multi_threshold_mode_enabled: true } })
    expect(run.payload.parameters).not.toHaveProperty('vocabulary_id')
    expect(run.payload.parameters).not.toHaveProperty('punctuation_prediction_enabled')
    old.server('task-finished')
    old.sentence('旧结果', true)
    expect(sockets[1]!.closed).toBe(false)
    expect(l.results).toHaveLength(0)
    sockets[1]!.close()
    await vi.advanceTimersByTimeAsync(1000)
    sockets[2]!.emit('open')
    expect(sockets[2]!.json(0).payload.model).toBe('fun-asr-realtime')
    await asr.stop()
  })

  it('中间结果和最终结果同一个 sentenceId，最终结果后换新 id，心跳忽略', async () => {
    const { asr, sockets } = makeParaformer()
    const l = collect()
    await asr.start(l)
    const s = sockets[0]!
    s.emit('open')
    s.server('task-started')
    s.sentence('讲解', false)
    s.sentence('讲解3号链接。', true)
    s.server('result-generated', { payload: { output: { sentence: { text: '', heartbeat: true } } } })
    s.sentence('停一下', true)
    expect(l.results.map((r) => [r.text, r.isFinal])).toEqual([
      ['讲解', false],
      ['讲解3号链接。', true],
      ['停一下', true]
    ])
    expect(l.results[0]!.sentenceId).toBe(l.results[1]!.sentenceId)
    expect(l.results[2]!.sentenceId).not.toBe(l.results[1]!.sentenceId)
  })

  it('意外断线按退避重连', async () => {
    const { asr, sockets } = makeParaformer({ reconnectBaseMs: 1000 })
    const l = collect()
    await asr.start(l)
    sockets[0]!.emit('open')
    sockets[0]!.server('task-started')
    sockets[0]!.close()
    expect(l.states.at(-1)).toBe('reconnecting')
    vi.advanceTimersByTime(999)
    expect(sockets).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(sockets).toHaveLength(2)
    sockets[1]!.close() // 第二次也失败：等 2 秒
    vi.advanceTimersByTime(1999)
    expect(sockets).toHaveLength(2)
    vi.advanceTimersByTime(1)
    expect(sockets).toHaveLength(3)
    sockets[2]!.emit('open')
    sockets[2]!.server('task-started')
    expect(l.states.at(-1)).toBe('open')
  })

  it('task-failed 普通错误：报错并重连', async () => {
    const { asr, sockets } = makeParaformer()
    const l = collect()
    await asr.start(l)
    sockets[0]!.emit('open')
    sockets[0]!.server('task-failed', { header: { error_code: 'ResponseTimeout', error_message: '超时' } })
    expect(l.errors[0]).toEqual({ code: 'ResponseTimeout', message: '超时', fatal: false })
    vi.advanceTimersByTime(1000)
    expect(sockets).toHaveLength(2)
  })

  it('密钥错误：fatal，不重连', async () => {
    const { asr, sockets } = makeParaformer()
    const l = collect()
    await asr.start(l)
    sockets[0]!.emit('open')
    sockets[0]!.server('task-failed', { header: { error_code: 'InvalidApiKey', error_message: 'key 不对' } })
    expect(l.errors[0]!.fatal).toBe(true)
    expect(l.states.at(-1)).toBe('closed')
    vi.advanceTimersByTime(60000)
    expect(sockets).toHaveLength(1)
  })

  it.each(['Arrearage', 'Unauthorized', 'AccessDenied'])('%s（欠费、没权限）：fatal，不重连', async (code) => {
    const { asr, sockets } = makeParaformer()
    const l = collect()
    await asr.start(l)
    sockets[0]!.emit('open')
    sockets[0]!.server('task-failed', { header: { error_code: code, error_message: 'x' } })
    expect(l.errors[0]!.fatal).toBe(true)
    vi.advanceTimersByTime(10 * 60_000)
    expect(sockets).toHaveLength(1)
  })

  it('握手 401：fatal，不重连', async () => {
    const { asr, sockets } = makeParaformer()
    const l = collect()
    await asr.start(l)
    sockets[0]!.emit('error', new Error('Unexpected server response: 401'))
    sockets[0]!.emit('close')
    expect(l.errors[0]).toMatchObject({ code: 'Unauthorized', fatal: true })
    vi.advanceTimersByTime(10 * 60_000)
    expect(sockets).toHaveLength(1)
  })

  it('fatal 之后再 start（运营点恢复）能重新连', async () => {
    const { asr, sockets } = makeParaformer()
    const l = collect()
    await asr.start(l)
    sockets[0]!.emit('open')
    sockets[0]!.server('task-failed', { header: { error_code: 'Arrearage', error_message: 'x' } })
    await asr.start(l)
    expect(sockets).toHaveLength(2)
  })

  it('stop 发 finish-task，等 task-finished 关闭，不再重连', async () => {
    const { asr, sockets } = makeParaformer()
    const l = collect()
    await asr.start(l)
    const s = sockets[0]!
    s.emit('open')
    s.server('task-started')
    const stopped = asr.stop()
    expect(s.json(1).header).toMatchObject({ action: 'finish-task' })
    s.server('task-finished')
    await stopped
    expect(s.closed).toBe(true)
    expect(l.states.at(-1)).toBe('closed')
    vi.advanceTimersByTime(60000)
    expect(sockets).toHaveLength(1)
  })

  it('stop 时服务端不回应，2 秒后强制关', async () => {
    const { asr, sockets } = makeParaformer()
    await asr.start(collect())
    sockets[0]!.emit('open')
    sockets[0]!.server('task-started')
    const stopped = asr.stop()
    vi.advanceTimersByTime(2000)
    await stopped
    expect(sockets[0]!.closed).toBe(true)
  })
})

describe('createParaformerFromEnv', () => {
  it('没有密钥返回 null', () => {
    expect(createParaformerFromEnv({})).toBeNull()
  })
  it('有密钥就建', () => {
    expect(createParaformerFromEnv({ DASHSCOPE_API_KEY: 'x' })?.name).toBe('paraformer')
  })
})

describe('createParaformerAsr 错误都被接住', () => {
  it('重连时建连接抛错：报错并排下一次重连，不留没人接的 Promise', async () => {
    let n = 0
    const sockets: FakeSocket[] = []
    const asr = createParaformerAsr({
      apiKey: 'k',
      timers: fakeTimers,
      socketFactory: (url, headers) => {
        n++
        if (n === 2) throw new Error('DNS 失败')
        const s = new FakeSocket(url, headers)
        sockets.push(s)
        return s
      }
    })
    const l = collect()
    await asr.start(l)
    sockets[0]!.close()
    await vi.advanceTimersByTimeAsync(1000) // 第 2 次：抛错
    expect(l.errors.at(-1)).toMatchObject({ code: 'ConnectFailed', fatal: false })
    expect(l.states.at(-1)).toBe('reconnecting')
    await vi.advanceTimersByTimeAsync(2000) // 第 3 次：成功
    expect(sockets).toHaveLength(2)
    await asr.stop()
  })

  it('上层回调抛错：WebSocket 事件回调不往外抛', async () => {
    const { asr, sockets } = makeParaformer()
    await asr.start({
      onResult: () => {
        throw new Error('上层坏了')
      },
      onError: () => {
        throw new Error('上层坏了')
      },
      onState: () => {
        throw new Error('上层坏了')
      }
    })
    const s = sockets[0]!
    expect(() => {
      s.emit('open')
      s.server('task-started')
      s.sentence('讲解3号链接', true)
      s.emit('error', new Error('boom'))
      s.server('task-failed', { header: { error_code: 'X' } })
    }).not.toThrow()
  })

  it('send 抛错（连接正在关）：报错，不往外抛', async () => {
    const { asr, sockets } = makeParaformer()
    const l = collect()
    await asr.start(l)
    const s = sockets[0]!
    s.emit('open')
    s.server('task-started')
    s.send = () => {
      throw new Error('WebSocket is not open')
    }
    expect(() => asr.sendAudio(new Int16Array(160))).not.toThrow()
    expect(l.errors.at(-1)).toMatchObject({ code: 'SendFailed' })
  })

  it('建连接的时候被 stop：不再连', async () => {
    const { asr, sockets } = makeParaformer()
    await asr.start(collect())
    sockets[0]!.close()
    await asr.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(sockets).toHaveLength(1)
  })
})

/** 发几秒静音，每帧 100 毫秒 */
const talk = (send: (pcm: Int16Array) => void, seconds: number): void => {
  for (let i = 0; i < seconds * 10; i++) send(new Int16Array(1600))
}
const total = (used: AsrUsage[]): number => used.reduce((sum, u) => sum + u.seconds, 0)
const accept = (s: FakeSocket): void => {
  s.emit('open')
  s.server('task-started')
}
/** 说完一句，服务端带回计费秒数 */
const billed = (s: FakeSocket, duration: number): void =>
  s.server('result-generated', { payload: { output: { sentence: { text: '你好', sentence_end: true } }, usage: { duration } } })

describe('语音识别用量', () => {
  async function connected() {
    const used: AsrUsage[] = []
    const { asr, sockets } = makeParaformer({ onUsage: (u) => used.push(u) })
    await asr.start(collect())
    return { asr, sockets, used, say: (seconds: number) => talk((pcm) => asr.sendAudio(pcm), seconds) }
  }

  it('没连上、连上了但没发音频：都不记', async () => {
    const { asr, sockets, used, say } = await connected()
    say(5) // 还没 task-started，音频是丢掉的
    accept(sockets[0]!)
    const stopped = asr.stop()
    sockets[0]!.close()
    await stopped
    expect(used).toEqual([])
  })

  it('一直没人说话也按发出去的时长记：每 10 秒一次，结束时补上零头，不足一秒进一', async () => {
    const { asr, sockets, used, say } = await connected()
    accept(sockets[0]!)
    say(20.5)
    expect(used.map((u) => u.seconds)).toEqual([10, 10])
    const stopped = asr.stop()
    sockets[0]!.close()
    await stopped
    expect(used.map((u) => u.seconds)).toEqual([10, 10, 1])
    expect(used[0]).toMatchObject({ model: 'paraformer-realtime-v2', url: DEFAULT_PARAFORMER_URL })
    expect(new Set(used.map((u) => u.task)).size).toBe(1)
  })

  it('服务端给的是整个任务累计的计费秒数，不和本机的相加，比本机多就补上差额', async () => {
    const { sockets, used, say } = await connected()
    accept(sockets[0]!)
    say(10)
    billed(sockets[0]!, 10)
    say(10)
    billed(sockets[0]!, 22)
    say(3)
    sockets[0]!.close()
    expect(total(used)).toBe(25)
  })

  it('服务端给的比本机少：以服务端的为准，先前多记的往回扣；最后一句之后发出去的照算', async () => {
    const { sockets, used, say } = await connected()
    accept(sockets[0]!)
    say(20)
    expect(total(used)).toBe(20)
    billed(sockets[0]!, 3)
    say(20)
    expect(total(used)).toBe(23)
    billed(sockets[0]!, 15)
    say(4)
    sockets[0]!.close()
    expect(total(used)).toBe(19)
    expect(used.some((u) => u.seconds < 0)).toBe(true)
  })

  it('服务端给的数变小、是 0、不是整数：不认，照本机的算', async () => {
    const { sockets, used, say } = await connected()
    accept(sockets[0]!)
    say(10)
    billed(sockets[0]!, 10)
    say(10)
    for (const bad of [4, 0, 1.5, -3, NaN]) billed(sockets[0]!, bad)
    sockets[0]!.close()
    expect(total(used)).toBe(20)
  })

  it('断线重连：每次连接各算各的，发送失败的、重连期间丢掉的不算', async () => {
    const { asr, sockets, used, say } = await connected()
    accept(sockets[0]!)
    say(7)
    sockets[0]!.broken = true
    say(30)
    sockets[0]!.close()
    expect(total(used)).toBe(7)
    say(20)
    await vi.advanceTimersByTimeAsync(1000)
    accept(sockets[1]!)
    say(4)
    sockets[1]!.close()
    expect(used.map((u) => u.seconds)).toEqual([7, 4])
    expect(used[0]!.task).not.toBe(used[1]!.task)
    await asr.stop()
    expect(total(used)).toBe(11)
  })

  it('服务端报错断开（task-failed）：已经发出去的照记', async () => {
    const { sockets, used, say } = await connected()
    accept(sockets[0]!)
    say(5)
    sockets[0]!.server('task-failed', { header: { error_code: 'Arrearage', error_message: 'x' } })
    expect(total(used)).toBe(5)
  })

  it('停止时服务端没回应，2 秒后先记上；之后连接才真的断开，不重复记', async () => {
    const { asr, sockets, used, say } = await connected()
    const s = sockets[0]!
    accept(s)
    say(7)
    const close = s.close.bind(s)
    s.close = () => undefined
    const stopped = asr.stop()
    await vi.advanceTimersByTimeAsync(2000)
    await stopped
    expect(total(used)).toBe(7)
    close()
    expect(total(used)).toBe(7)
  })

  it('记账回调抛错：识别照常，不报错误', async () => {
    const { asr, sockets } = makeParaformer({
      onUsage: () => {
        throw new Error('记账坏了')
      }
    })
    const l = collect()
    await asr.start(l)
    accept(sockets[0]!)
    talk((pcm) => asr.sendAudio(pcm), 61)
    sockets[0]!.sentence('讲解3号链接', true)
    sockets[0]!.close()
    expect(l.results.map((r) => r.text)).toEqual(['讲解3号链接'])
    expect(l.errors).toEqual([])
    expect(l.states.at(-1)).toBe('reconnecting')
    await asr.stop()
  })

  it('真的 ws 库：对方中途断开，记的不超过真正发出去的', async () => {
    vi.useRealTimers()
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise((resolve) => server.once('listening', resolve))
    let received = 0
    server.on('connection', (client) =>
      client.on('message', (data: Buffer, isBinary) => {
        if (!isBinary) return client.send(JSON.stringify({ header: { event: 'task-started' } }))
        received += data.length / 2
        if (received === 16000) client.terminate()
      })
    )
    const used: AsrUsage[] = []
    const l = collect()
    const asr = createParaformerAsr({
      apiKey: 'test-key',
      url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
      reconnectBaseMs: 60_000,
      onUsage: (u) => used.push(u)
    })
    try {
      await asr.start(l)
      await vi.waitFor(() => expect(l.states.at(-1)).toBe('open'))
      for (let i = 0; i < 40; i++) {
        asr.sendAudio(new Int16Array(1600))
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      await vi.waitFor(() => expect(l.states.at(-1)).toBe('reconnecting'))
      expect(total(used)).toBeGreaterThanOrEqual(1)
      expect(total(used)).toBeLessThanOrEqual(2)
    } finally {
      await asr.stop()
      server.close()
    }
  })
})

describe('语音识别用量：跟着开播、暂停、换模型走', () => {
  async function setup(live: boolean) {
    const state = { mode: 'running', levels: { F1: 'hint', F2: 'hint', F3: 'hint' } } as EngineState
    const engine = { getState: () => state, submit: vi.fn(), takeover: vi.fn(), reportMic: vi.fn(), raiseAlert: vi.fn(), clearAlert: vi.fn() } as unknown as Engine
    let push: (pcm: Int16Array) => void = () => undefined
    const mic: MicSource = {
      listDevices: async () => [],
      start: async () => undefined,
      stop: async () => undefined,
      onFrame: (fn) => {
        push = fn
        return () => undefined
      },
      onError: () => () => undefined
    }
    const used: AsrUsage[] = []
    const { asr, sockets } = makeParaformer({ onUsage: (u) => used.push(u) })
    const env = { live, state, used, sockets }
    const voice = createVoice({
      engine,
      getConfig: () => ({ products: [], voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'hint', F2: 'hint', F3: 'hint' }, limits: DEFAULT_LIMITS }),
      provider: asr,
      mic,
      timers: fakeTimers,
      isLive: () => env.live
    })
    await voice.start()
    return {
      ...env,
      voice,
      setLive: (on: boolean) => {
        env.live = on
      },
      /** 边走时间边从麦克风进声音 */
      async speak(seconds: number) {
        for (let i = 0; i < seconds * 10; i++) {
          push(Int16Array.from({ length: 1600 }, (_, k) => Math.round(8000 * Math.sin(k / 3))))
          await vi.advanceTimersByTimeAsync(100)
        }
      }
    }
  }

  it('没开播不连也不记；开播后开始记，下播断开时补齐，之后不再加', async () => {
    const v = await setup(false)
    await v.speak(120)
    expect(v.sockets).toHaveLength(0)
    v.setLive(true)
    await vi.advanceTimersByTimeAsync(1000)
    accept(v.sockets[0]!)
    // 开播前缓冲的一小段连上后会补发，也是真的发出去的
    const preroll = v.sockets[0]!.sent.filter((d) => typeof d !== 'string').length / 10
    await v.speak(30)
    v.setLive(false)
    await vi.advanceTimersByTimeAsync(1000)
    v.sockets[0]!.server('task-finished')
    await v.speak(120)
    expect(preroll).toBeLessThanOrEqual(1.5)
    expect(total(v.used)).toBe(Math.ceil(30 + preroll))
    expect(v.sockets).toHaveLength(1)
    await v.voice.stop()
  })

  it('暂停满 3 分钟断开：断开前的照算，断开后有人说话也不算', async () => {
    const v = await setup(true)
    accept(v.sockets[0]!)
    v.state.mode = 'paused'
    v.state.pausedAt = Date.now()
    await v.speak(180)
    await vi.advanceTimersByTimeAsync(3000)
    expect(v.sockets[0]!.closed).toBe(true)
    const atPause = total(v.used)
    expect(atPause).toBeGreaterThanOrEqual(179)
    expect(atPause).toBeLessThanOrEqual(181)
    await v.speak(120)
    expect(total(v.used)).toBe(atPause)
    await v.voice.stop()
  })

  it('换模型：前后两次连接分别记在各自的模型上', async () => {
    const v = await setup(true)
    accept(v.sockets[0]!)
    await v.speak(10)
    v.voice.setAsrModel('fun-asr-realtime')
    v.sockets[0]!.server('task-finished')
    await vi.advanceTimersByTimeAsync(1000)
    accept(v.sockets[1]!)
    await v.speak(5)
    const stopped = v.voice.stop()
    await vi.advanceTimersByTimeAsync(2000)
    await stopped
    expect(v.used.map((u) => [u.model, u.seconds])).toEqual([
      ['paraformer-realtime-v2', 10],
      ['fun-asr-realtime', 5]
    ])
  })
})
