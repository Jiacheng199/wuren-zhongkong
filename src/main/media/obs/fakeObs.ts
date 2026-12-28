/** 单元测试用的假 OBS：按 obs-websocket 5.x 协议回话（Hello → Identify → Identified、请求 / 应答、事件） */
import { createHash } from 'node:crypto'
import type { ObsSocket } from './connection'

type Handler = (...args: any[]) => void

/** 32×18 的纯蓝小图，GetSourceScreenshot 用 */
const TINY_JPEG =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAASACADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAUG/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AjAaBAAAAAAAf/9k='
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAASCAIAAAC1qksFAAAAKUlEQVR4nOzNQQ0AAAgDsYUgBKlIRBKZiP2uBtqzp6RSGAEBAQEBgT0AAAD//8XzSyoAAAAGSURBVAMAYPIBl0x0DHUAAAAASUVORK5CYII='

const tick = (fn: () => void): void => void setImmediate(fn)

export class FakeObsSocket implements ObsSocket {
  handlers = new Map<string, Handler[]>()
  identified = false
  closed = false
  /** 客户端发来的原始文本（检查密码没有明文出现） */
  raw: string[] = []
  constructor(
    readonly obs: FakeObs,
    readonly protocols: string[]
  ) {}
  on(event: string, fn: Handler) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn])
    return this
  }
  emit(event: string, ...args: unknown[]) {
    for (const h of this.handlers.get(event) ?? []) h(...args)
  }
  out(op: number, d: unknown) {
    if (this.closed) return
    this.emit('message', Buffer.from(JSON.stringify({ op, d })), false)
  }
  send(data: string) {
    this.raw.push(data)
    const msg = JSON.parse(data) as { op: number; d: Record<string, any> }
    tick(() => this.obs.handle(this, msg))
  }
  close(code = 1000) {
    if (this.closed) return
    this.closed = true
    tick(() => this.emit('close', code, ''))
  }
  /** 服务端主动断开 */
  drop(code = 1006) {
    if (this.closed) return
    this.closed = true
    this.emit('close', code, '')
  }
}

export class FakeObs {
  password: string | undefined
  scenes = ['离开画面', '直播']
  program = '直播'
  inputs = new Set(['离开视频'])
  /** 来源的种类（不在这里的按 ffmpeg_source 算） */
  inputKinds = new Map<string, string>()
  /** 来源的设置（GetInputSettings 只返回不是默认值的，和真 OBS 一样） */
  inputSettings = new Map<string, Record<string, unknown>>([['离开视频', { local_file: '/obs/离开.mp4', looping: true }]])
  mediaDuration: number | null = 8000
  /** 媒体源现在播到哪（毫秒）和状态：测倒计时用 */
  mediaCursor: number | null = 0
  mediaState = 'OBS_MEDIA_STATE_PLAYING'
  /** GetVersion 报的、GetSourceScreenshot 认的图片格式 */
  imageFormats = ['bmp', 'jpeg', 'jpg', 'png', 'webp']
  /** 某个场景或来源的截图（data:URL）；没填的给一张纯蓝小图，填空字符串 = 现在没有画面 */
  screenshots = new Map<string, string>()
  /** 在 OBS 里存在、但没在任何画面里显示的来源 */
  hidden = new Set<string>()
  /** 连不上（OBS 没开） */
  down = false
  sockets: FakeObsSocket[] = []
  requests: Array<{ type: string; data: any }> = []
  /** 请求先挂着，不回（测“切的过程中被停止”） */
  hold = false
  held: Array<() => void> = []
  readonly salt = 'c2FsdA=='
  readonly challenge = 'Y2hhbGxlbmdl'

  constructor(password?: string) {
    this.password = password
  }

  factory = (_url: string, protocols: string[]): ObsSocket => {
    const s = new FakeObsSocket(this, protocols)
    this.sockets.push(s)
    tick(() => {
      if (this.down) {
        s.emit('error', new Error('connect ECONNREFUSED 127.0.0.1:4455'))
        s.drop(1006)
        return
      }
      s.emit('open')
      s.out(0, { obsStudioVersion: '31.0.0', obsWebSocketVersion: '5.5.0', rpcVersion: 1, ...(this.password ? { authentication: { challenge: this.challenge, salt: this.salt } } : {}) })
    })
    return s
  }

  live(): FakeObsSocket[] {
    return this.sockets.filter((s) => s.identified && !s.closed)
  }

  event(eventType: string, eventData: Record<string, unknown>) {
    for (const s of this.live()) s.out(5, { eventType, eventIntent: 4, eventData })
  }

  /** 运营在 OBS 里自己切场景 */
  operatorSwitch(scene: string) {
    this.program = scene
    this.event('CurrentProgramSceneChanged', { sceneName: scene })
  }

  handle(s: FakeObsSocket, msg: { op: number; d: Record<string, any> }) {
    if (s.closed) return
    if (msg.op === 1) {
      if (this.password) {
        // 和软件里的实现分开写一遍，按文档算
        const secret = createHash('sha256').update(this.password + this.salt).digest('base64')
        const expect = createHash('sha256').update(secret + this.challenge).digest('base64')
        if (msg.d['authentication'] !== expect) return s.drop(4009)
      }
      s.identified = true
      s.out(2, { negotiatedRpcVersion: 1 })
      return
    }
    if (msg.op !== 6) return
    const { requestType: type, requestId, requestData: data } = msg.d
    const reply = () => {
      this.requests.push({ type, data })
      const ok = (responseData?: unknown) => s.out(7, { requestType: type, requestId, requestStatus: { result: true, code: 100 }, ...(responseData ? { responseData } : {}) })
      const fail = (code: number, comment: string) => s.out(7, { requestType: type, requestId, requestStatus: { result: false, code, comment } })
      const notFound = (comment: string) => fail(600, comment)
      switch (type) {
        case 'GetVersion':
          return ok({ obsVersion: '31.0.0', obsWebSocketVersion: '5.5.0', rpcVersion: 1, supportedImageFormats: this.imageFormats })
        case 'GetSceneList':
          return ok({ currentProgramSceneName: this.program, scenes: this.scenes.map((sceneName, i) => ({ sceneName, sceneIndex: i })) })
        case 'GetCurrentProgramScene':
          return ok({ sceneName: this.program, currentProgramSceneName: this.program })
        case 'SetCurrentProgramScene':
          if (!this.scenes.includes(data?.sceneName)) return notFound('No source was found by the name of `' + data?.sceneName + '`.')
          this.program = data.sceneName
          ok()
          this.event('CurrentProgramSceneChanged', { sceneName: this.program })
          return
        case 'TriggerMediaInputAction':
          if (!this.inputs.has(data?.inputName)) return notFound('No source was found')
          return ok()
        case 'GetInputSettings':
          if (!this.inputs.has(data?.inputName)) return notFound('No source was found')
          return ok({ inputSettings: { ...(this.inputSettings.get(data.inputName) ?? {}) }, inputKind: this.inputKinds.get(data.inputName) ?? 'ffmpeg_source' })
        case 'SetInputSettings': {
          if (!this.inputs.has(data?.inputName)) return notFound('No source was found')
          const before = data.overlay === false ? {} : (this.inputSettings.get(data.inputName) ?? {})
          this.inputSettings.set(data.inputName, { ...before, ...(data.inputSettings ?? {}) })
          return ok()
        }
        case 'GetMediaInputStatus':
          if (!this.inputs.has(data?.inputName)) return notFound('No source was found')
          return ok({ mediaState: this.mediaState, mediaDuration: this.mediaDuration, mediaCursor: this.mediaCursor })
        case 'GetInputList':
          return ok({
            inputs: [...this.inputs].map((inputName) => {
              const inputKind = this.inputKinds.get(inputName) ?? 'ffmpeg_source'
              return { inputName, inputKind, unversionedInputKind: inputKind }
            })
          })
        case 'GetSourceActive':
          if (!this.scenes.includes(data?.sourceName) && !this.inputs.has(data?.sourceName)) return notFound('No source was found')
          return ok({ videoActive: !this.hidden.has(data.sourceName), videoShowing: !this.hidden.has(data.sourceName) })
        case 'GetSourceScreenshot': {
          const name = data?.sourceName
          if (!this.scenes.includes(name) && !this.inputs.has(name)) return notFound('No source was found by the name of `' + name + '`.')
          if (!this.imageFormats.includes(data.imageFormat)) return fail(400, 'Your specified image format is invalid or not supported by this system.')
          if (data.imageWidth !== undefined && (data.imageWidth < 8 || data.imageWidth > 4096)) return fail(402, 'The field value of `imageWidth` is out of range.')
          const imageData = this.screenshots.get(name) ?? `data:image/${data.imageFormat};base64,${data.imageFormat === 'png' ? TINY_PNG : TINY_JPEG}`
          return imageData ? ok({ imageData }) : fail(702, 'Failed to render screenshot.')
        }
        default:
          return s.out(7, { requestType: type, requestId, requestStatus: { result: false, code: 204, comment: 'unknown' } })
      }
    }
    if (this.hold) this.held.push(reply)
    else reply()
  }

  release() {
    this.hold = false
    const h = this.held
    this.held = []
    for (const r of h) r()
  }
}

/** 等所有 setImmediate 链跑完 */
export async function flush(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise<void>((r) => setImmediate(r))
}
