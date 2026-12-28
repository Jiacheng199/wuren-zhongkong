import { describe, expect, it } from 'vitest'
import { DEFAULT_TTS_MODEL, DEFAULT_TTS_URL, describeTtsError, isTrustedTtsUrl, synthesizeSpeech, ttsConfigFromEnv, ttsKey, type TtsSocket } from './tts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (...args: any[]) => void

/** 假的合成服务：按官方文档的事件顺序回话 */
function fakeServer(script: (sock: FakeSock, msg: Record<string, any>) => void) {
  const made: { url: string; headers: Record<string, string>; sock: FakeSock }[] = []
  const factory = (url: string, headers: Record<string, string>): TtsSocket => {
    const sock = new FakeSock(script)
    made.push({ url, headers, sock })
    setTimeout(() => sock.emit('open'), 0)
    return sock
  }
  return { factory, made }
}

class FakeSock implements TtsSocket {
  handlers = new Map<string, Handler[]>()
  sent: Record<string, any>[] = []
  closed = false
  constructor(private script: (sock: FakeSock, msg: Record<string, any>) => void) {}
  on(event: string, fn: Handler) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn])
    return this
  }
  emit(event: string, ...args: unknown[]) {
    for (const h of this.handlers.get(event) ?? []) h(...args)
  }
  send(data: string) {
    const msg = JSON.parse(data)
    this.sent.push(msg)
    queueMicrotask(() => this.script(this, msg))
  }
  close() {
    this.closed = true
  }
  event(name: string, extra: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) {
    this.emit('message', Buffer.from(JSON.stringify({ header: { event: name, ...extra }, payload })), false)
  }
}

const happy = (sock: FakeSock, msg: Record<string, any>) => {
  const action = msg['header']['action']
  if (action === 'run-task') sock.event('task-started')
  if (action === 'finish-task') {
    sock.emit('message', Buffer.from('ID3'), true)
    sock.emit('message', Buffer.from('mp3data'), true)
    sock.event('task-finished')
  }
}

describe('语音合成（CosyVoice WebSocket）', () => {
  it('按文档的顺序发 run-task → continue-task → finish-task，拼起二进制音频', async () => {
    const srv = fakeServer(happy)
    const audio = await synthesizeSpeech({ apiKey: 'sk-test', text: ' 已备注加急 ', voice: 'longanwen_v3', socketFactory: srv.factory })
    expect(audio.toString()).toBe('ID3mp3data')
    const { url, headers, sock } = srv.made[0]!
    expect(url).toBe(DEFAULT_TTS_URL)
    expect(headers).toEqual({ Authorization: 'Bearer sk-test' })
    const [run, cont, fin] = sock.sent
    expect(run).toMatchObject({
      header: { action: 'run-task', streaming: 'duplex' },
      payload: { task_group: 'audio', task: 'tts', function: 'SpeechSynthesizer', model: DEFAULT_TTS_MODEL, parameters: { text_type: 'PlainText', voice: 'longanwen_v3', format: 'mp3' }, input: {} }
    })
    expect(cont).toMatchObject({ header: { action: 'continue-task', task_id: run!['header']['task_id'] }, payload: { input: { text: '已备注加急' } } })
    expect(fin).toMatchObject({ header: { action: 'finish-task', task_id: run!['header']['task_id'] }, payload: { input: {} } })
    expect(sock.closed).toBe(true)
  })
  it('task-failed：把错误码翻成中文', async () => {
    const srv = fakeServer((sock, msg) => {
      if (msg['header']['action'] === 'run-task') sock.event('task-failed', { error_code: 'InvalidApiKey', error_message: 'Invalid API-key provided.' })
    })
    await expect(synthesizeSpeech({ apiKey: 'x', text: '你好', voice: 'longanwen_v3', socketFactory: srv.factory })).rejects.toThrow('密钥不对')
  })
  it('完成了但没有音频算失败', async () => {
    const srv = fakeServer((sock, msg) => {
      if (msg['header']['action'] === 'run-task') sock.event('task-started')
      if (msg['header']['action'] === 'finish-task') sock.event('task-finished')
    })
    await expect(synthesizeSpeech({ apiKey: 'x', text: '你好', voice: 'longanwen_v3', socketFactory: srv.factory })).rejects.toThrow('没有返回音频')
  })
  it('连接中途断了', async () => {
    const srv = fakeServer((sock) => sock.emit('close', 1006, ''))
    await expect(synthesizeSpeech({ apiKey: 'x', text: '你好', voice: 'longanwen_v3', socketFactory: srv.factory })).rejects.toThrow('断开')
  })
  it('超时', async () => {
    const srv = fakeServer(() => undefined)
    await expect(synthesizeSpeech({ apiKey: 'x', text: '你好', voice: 'longanwen_v3', socketFactory: srv.factory, timeoutMs: 20 })).rejects.toThrow('没完成')
  })
  it('只认阿里云地址；空文字不发请求', async () => {
    const srv = fakeServer(happy)
    await expect(synthesizeSpeech({ apiKey: 'x', text: '你好', voice: 'v', url: 'wss://evil.example.com/x', socketFactory: srv.factory })).rejects.toThrow('不是阿里云')
    await expect(synthesizeSpeech({ apiKey: 'x', text: '  ', voice: 'v', socketFactory: srv.factory })).rejects.toThrow('空的')
    expect(srv.made).toHaveLength(0)
    expect(isTrustedTtsUrl('wss://ws-abc.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference')).toBe(true)
    expect(isTrustedTtsUrl('wss://aliyuncs.com.evil.com/')).toBe(false)
    expect(isTrustedTtsUrl('ws://dashscope.aliyuncs.com/')).toBe(false)
  })
})

describe('语音合成用量', () => {
  type Usage = { task: string; model: string; url: string; characters?: number }
  async function usageOf(script: Parameters<typeof fakeServer>[0], timeoutMs?: number) {
    const used: Usage[] = []
    const error = await synthesizeSpeech({ apiKey: 'x', text: '你好', voice: 'longanwen_v3', socketFactory: fakeServer(script).factory, timeoutMs, onUsage: (u) => used.push(u) }).then(
      () => undefined,
      (e: Error) => e.message
    )
    return { used, error }
  }
  const started = (sock: FakeSock, msg: Record<string, any>): boolean => {
    if (msg['header']['action'] === 'run-task') sock.event('task-started')
    return msg['header']['action'] === 'finish-task'
  }

  it('服务端给的是累计字符数，只取最后一次', async () => {
    const { used, error } = await usageOf((sock, msg) => {
      if (!started(sock, msg)) return
      sock.event('result-generated', {}, { usage: { characters: 2 } })
      sock.emit('message', Buffer.from('mp3'), true)
      sock.event('task-finished', {}, { usage: { characters: 4 } })
    })
    expect(error).toBeUndefined()
    expect(used).toEqual([{ task: expect.any(String), model: DEFAULT_TTS_MODEL, url: DEFAULT_TTS_URL, characters: 4 }])
  })
  it('文字发出去以后失败、超时：也记一次，服务端报过多少算多少，没报就不填', async () => {
    const failed = await usageOf((sock, msg) => {
      if (started(sock, msg)) sock.event('task-failed', { error_code: 'X' })
    })
    expect(failed.used.map((u) => u.characters)).toEqual([undefined])
    const timeout = await usageOf((sock, msg) => {
      if (started(sock, msg)) sock.event('result-generated', {}, { usage: { characters: 4 } })
    }, 20)
    expect(timeout.error).toMatch('没完成')
    expect(timeout.used.map((u) => u.characters)).toEqual([4])
  })
  it('文字没发出去就失败：不记', async () => {
    const refused = await usageOf((sock, msg) => {
      if (msg['header']['action'] === 'run-task') sock.event('task-failed', { error_code: 'InvalidApiKey' })
    })
    const broken = await usageOf((sock) => {
      sock.send = () => {
        throw new Error('连接断了')
      }
      sock.event('task-started')
    })
    expect(broken.error).toMatch('发送失败')
    expect([...refused.used, ...broken.used]).toEqual([])
  })
  it('记账回调抛错：合成照常成功', async () => {
    const onUsage = () => {
      throw new Error('记账坏了')
    }
    const audio = await synthesizeSpeech({ apiKey: 'x', text: '你好', voice: 'longanwen_v3', socketFactory: fakeServer(happy).factory, onUsage })
    expect(audio.toString()).toBe('ID3mp3data')
  })
})

describe('合成配置', () => {
  it('没有密钥：不可用，说明原因', () => {
    const c = ttsConfigFromEnv({})
    expect(c.available).toBe(false)
    expect(c.reason).toMatch(/DASHSCOPE_API_KEY/)
  })
  it('有密钥：可用，默认地址和模型；可以换模型', () => {
    expect(ttsConfigFromEnv({ DASHSCOPE_API_KEY: 'k' })).toEqual({ available: true, apiKey: 'k', url: DEFAULT_TTS_URL, model: DEFAULT_TTS_MODEL })
    expect(ttsConfigFromEnv({ DASHSCOPE_API_KEY: 'k', WZK_TTS_MODEL: 'cosyvoice-v2' }).model).toBe('cosyvoice-v2')
  })
  it('WZK_TTS_URL 不是阿里云的：不可用（密钥不能发到别处）', () => {
    const c = ttsConfigFromEnv({ DASHSCOPE_API_KEY: 'k', WZK_TTS_URL: 'wss://example.com/x' })
    expect(c.available).toBe(false)
    expect(c).not.toHaveProperty('apiKey')
  })
  it('指纹随模型、音色、文字变', () => {
    const k = ttsKey('m', 'v', '你好')
    expect(k).toMatch(/^[0-9a-f]{16}$/)
    expect(ttsKey('m', 'v', '你好')).toBe(k)
    expect(ttsKey('m', 'v2', '你好')).not.toBe(k)
    expect(ttsKey('m2', 'v', '你好')).not.toBe(k)
    expect(ttsKey('m', 'v', '你好啊')).not.toBe(k)
  })
  it('错误翻译', () => {
    expect(describeTtsError('Arrearage', '')).toMatch(/欠费/)
    expect(describeTtsError('', '')).toMatch(/未知错误/)
  })
})
