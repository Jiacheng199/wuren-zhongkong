import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createParaformerAsr, createParaformerFromEnv, type MiniSocket } from './paraformer'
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
  send(data: string | Uint8Array): void {
    this.sent.push(data)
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
      parameters: { format: 'pcm', sample_rate: 16000, vocabulary_id: 'vocab-x' }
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
    expect(run.payload).toMatchObject({ model: 'fun-asr-realtime', parameters: { sample_rate: 16000, format: 'pcm' } })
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
