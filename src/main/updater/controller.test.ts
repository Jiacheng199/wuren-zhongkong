import { describe, expect, it, vi } from 'vitest'
import { createUpdateController, type PromptAnswer, type UpdaterBackend } from './controller'

const MIN = 60_000

function setup(opts: { found?: string | null; answer?: PromptAnswer } = {}) {
  let t = 0
  let live = false
  let downloadSignal: AbortSignal | null = null
  let finishDownload: (() => void) | null = null
  let manualDownload = false
  const backend = {
    check: vi.fn(async () => (opts.found === null ? null : { version: opts.found ?? '0.2.0' })),
    download: vi.fn(
      (signal: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          downloadSignal = signal
          signal.addEventListener('abort', () => reject(new Error('cancelled')))
          if (manualDownload) finishDownload = resolve
          else resolve()
        })
    ),
    install: vi.fn()
  } satisfies UpdaterBackend
  let promptSignal: AbortSignal | null = null
  let answerPrompt: ((a: PromptAnswer) => void) | null = null
  let manualPrompt = false
  const prompt = vi.fn(
    (_v: string, signal: AbortSignal) =>
      new Promise<PromptAnswer>((resolve) => {
        promptSignal = signal
        signal.addEventListener('abort', () => resolve('later'))
        if (manualPrompt) answerPrompt = resolve
        else resolve(opts.answer ?? 'install')
      })
  )
  const c = createUpdateController({
    backend,
    prompt,
    isLive: () => live,
    now: () => t,
    timers: { setInterval: () => 1, clearInterval: () => {} },
    firstCheckDelayMs: MIN,
    checkIntervalMs: 60 * MIN,
    quietAfterLiveMs: 10 * MIN,
    retryAfterErrorMs: 30 * MIN
  })
  return {
    c,
    backend,
    prompt,
    advance: (ms: number) => (t += ms),
    setLive: (v: boolean) => (live = v),
    manualDownload: () => (manualDownload = true),
    finishDownload: () => finishDownload?.(),
    downloadSignal: () => downloadSignal,
    manualPrompt: () => (manualPrompt = true),
    answer: (a: PromptAnswer) => answerPrompt?.(a),
    promptSignal: () => promptSignal
  }
}

describe('在线升级调度', () => {
  it('没开播：到点检查、下载、提示、安装', async () => {
    const s = setup()
    await s.c.tick()
    expect(s.backend.check).not.toHaveBeenCalled() // 启动后 1 分钟才查
    s.advance(MIN)
    await s.c.tick()
    expect(s.backend.check).toHaveBeenCalledTimes(1)
    expect(s.backend.download).toHaveBeenCalledTimes(1)
    expect(s.prompt).toHaveBeenCalledWith('0.2.0', expect.anything())
    expect(s.backend.install).toHaveBeenCalledTimes(1)
    expect(s.c.getStatus()).toEqual({ phase: 'installing', version: '0.2.0' })
  })

  it('直播中：不检查、不下载、不提示', async () => {
    const s = setup()
    s.setLive(true)
    s.advance(5 * 60 * MIN)
    await s.c.tick()
    expect(s.backend.check).not.toHaveBeenCalled()
    expect(s.prompt).not.toHaveBeenCalled()
  })

  it('下播后等满安静期才动', async () => {
    const s = setup()
    s.setLive(true)
    s.advance(MIN)
    await s.c.tick()
    s.setLive(false)
    s.advance(9 * MIN)
    await s.c.tick()
    expect(s.backend.check).not.toHaveBeenCalled()
    s.advance(MIN)
    await s.c.tick()
    expect(s.backend.check).toHaveBeenCalledTimes(1)
  })

  it('下载中开播：立刻取消下载，不提示', async () => {
    const s = setup()
    s.manualDownload()
    s.advance(MIN)
    const running = s.c.tick()
    await Promise.resolve()
    await Promise.resolve()
    expect(s.c.getStatus().phase).toBe('downloading')
    s.setLive(true)
    await s.c.tick()
    expect(s.downloadSignal()?.aborted).toBe(true)
    await running
    expect(s.prompt).not.toHaveBeenCalled()
    expect(s.c.getStatus()).toEqual({ phase: 'idle' })
  })

  it('提示框开着时开播：关掉提示，不安装，下播后再问', async () => {
    const s = setup()
    s.manualPrompt()
    s.advance(MIN)
    const running = s.c.tick()
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(s.c.getStatus().phase).toBe('prompting')
    s.setLive(true)
    await s.c.tick()
    expect(s.promptSignal()?.aborted).toBe(true)
    await running
    expect(s.backend.install).not.toHaveBeenCalled()
    expect(s.c.getStatus()).toEqual({ phase: 'ready', version: '0.2.0' })

    s.setLive(false)
    s.advance(10 * MIN)
    const again = s.c.tick()
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(s.prompt).toHaveBeenCalledTimes(2)
    s.answer('install')
    await again
    expect(s.backend.install).toHaveBeenCalledTimes(1)
  })

  it('点“现在安装”时已经开播：不安装', async () => {
    const s = setup()
    s.manualPrompt()
    s.advance(MIN)
    const running = s.c.tick()
    for (let i = 0; i < 5; i++) await Promise.resolve()
    // 开播了但定时器还没来得及跑，运营正好点了安装
    s.setLive(true)
    s.answer('install')
    await running
    expect(s.backend.install).not.toHaveBeenCalled()
    expect(s.c.getStatus().phase).toBe('ready')
  })

  it('以后再说：这次运行不再问', async () => {
    const s = setup({ answer: 'later' })
    s.advance(MIN)
    await s.c.tick()
    expect(s.c.getStatus()).toEqual({ phase: 'postponed', version: '0.2.0' })
    s.advance(10 * 60 * MIN)
    await s.c.tick()
    expect(s.prompt).toHaveBeenCalledTimes(1)
    expect(s.backend.check).toHaveBeenCalledTimes(1)
  })

  it('没新版：隔一段时间再查', async () => {
    const s = setup({ found: null })
    s.advance(MIN)
    await s.c.tick()
    expect(s.c.getStatus()).toEqual({ phase: 'idle' })
    s.advance(59 * MIN)
    await s.c.tick()
    expect(s.backend.check).toHaveBeenCalledTimes(1)
    s.advance(MIN)
    await s.c.tick()
    expect(s.backend.check).toHaveBeenCalledTimes(2)
  })

  it('检查失败：30 分钟后重试', async () => {
    const s = setup()
    s.backend.check.mockRejectedValueOnce(new Error('网络不通'))
    s.advance(MIN)
    await s.c.tick()
    expect(s.c.getStatus()).toEqual({ phase: 'idle' })
    s.advance(29 * MIN)
    await s.c.tick()
    expect(s.backend.check).toHaveBeenCalledTimes(1)
    s.advance(MIN)
    await s.c.tick()
    expect(s.backend.check).toHaveBeenCalledTimes(2)
    expect(s.backend.install).toHaveBeenCalledTimes(1)
  })

  it('查的时候开播：不下载', async () => {
    const s = setup()
    s.backend.check.mockImplementationOnce(async () => {
      s.setLive(true)
      return { version: '0.2.0' }
    })
    s.advance(MIN)
    await s.c.tick()
    expect(s.backend.download).not.toHaveBeenCalled()
    expect(s.c.getStatus()).toEqual({ phase: 'idle' })
  })

  it('状态变化会通知订阅者', async () => {
    const s = setup()
    const phases: string[] = []
    s.c.subscribe((st) => phases.push(st.phase))
    s.advance(MIN)
    await s.c.tick()
    expect(phases).toEqual(['checking', 'downloading', 'ready', 'prompting', 'installing'])
  })
})
