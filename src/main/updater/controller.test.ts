import { describe, expect, it, vi } from 'vitest'
import { createDisabledHandle, createUpdateController, type PromptAnswer, type UpdaterBackend } from './controller'

const MIN = 60_000

/** 让排队的 Promise 回调都跑完 */
async function flush(n = 10): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

function setup(opts: { found?: string | null; answer?: PromptAnswer } = {}) {
  let t = 0
  let live = false
  let found: string | null = opts.found === undefined ? '0.2.0' : opts.found
  let downloadSignal: AbortSignal | null = null
  let finishDownload: (() => void) | null = null
  let failDownload: ((e: unknown) => void) | null = null
  let manualDownload = false
  const backend = {
    check: vi.fn(async () => (found === null ? null : { version: found })),
    download: vi.fn(
      (signal: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          downloadSignal = signal
          signal.addEventListener('abort', () => reject(new Error('cancelled')))
          failDownload = reject
          if (manualDownload) finishDownload = resolve
          else resolve()
        })
    ),
    install: vi.fn()
  } satisfies UpdaterBackend
  let promptSignal: AbortSignal | null = null
  let answerPrompt: ((a: PromptAnswer) => void) | null = null
  let manualPrompt = false
  let answer: PromptAnswer = opts.answer ?? 'install'
  const prompt = vi.fn(
    (_v: string, signal: AbortSignal) =>
      new Promise<PromptAnswer>((resolve) => {
        promptSignal = signal
        signal.addEventListener('abort', () => resolve('later'))
        if (manualPrompt) answerPrompt = resolve
        else resolve(answer)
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
    setFound: (v: string | null) => (found = v),
    setAnswer: (a: PromptAnswer) => (answer = a),
    manualDownload: () => (manualDownload = true),
    finishDownload: () => finishDownload?.(),
    failDownload: (e: unknown) => failDownload?.(e),
    downloadSignal: () => downloadSignal,
    manualPrompt: () => (manualPrompt = true),
    answer: (a: PromptAnswer) => answerPrompt?.(a),
    promptSignal: () => promptSignal,
    now: () => t
  }
}

describe('自动升级', () => {
  it('没开播：到点检查、下载、提示、安装', async () => {
    const s = setup()
    await s.c.tick()
    expect(s.backend.check).not.toHaveBeenCalled() // 启动后 1 分钟才查
    s.advance(MIN)
    await s.c.tick()
    await s.c.settled()
    expect(s.backend.check).toHaveBeenCalledTimes(1)
    expect(s.backend.download).toHaveBeenCalledTimes(1)
    expect(s.prompt).toHaveBeenCalledWith('0.2.0', expect.anything())
    expect(s.backend.install).toHaveBeenCalledTimes(1)
    expect(s.c.getStatus()).toEqual({ phase: 'installing', version: '0.2.0' })
  })

  it('直播中：照常检查和下载，但不自己弹提示；下播满安静期后再弹', async () => {
    const s = setup()
    s.setLive(true)
    s.advance(MIN)
    await s.c.tick()
    await s.c.settled()
    expect(s.backend.check).toHaveBeenCalledTimes(1)
    expect(s.backend.download).toHaveBeenCalledTimes(1)
    expect(s.prompt).not.toHaveBeenCalled()
    expect(s.c.getStatus()).toEqual({ phase: 'ready', version: '0.2.0' })
    expect(s.c.getInfo()).toMatchObject({ phase: 'ready', newVersion: '0.2.0', liveNow: true, blockedByLive: false })

    s.setLive(false)
    s.advance(9 * MIN)
    await s.c.tick()
    expect(s.prompt).not.toHaveBeenCalled()
    expect(s.c.getInfo().liveNow).toBe(false)
    s.advance(MIN)
    await s.c.tick()
    await s.c.settled()
    expect(s.prompt).toHaveBeenCalledTimes(1)
    expect(s.backend.install).toHaveBeenCalledTimes(1)
  })
  it('刚下播的安静期内也照常检查', async () => {
    const s = setup({ found: null })
    s.setLive(true)
    await s.c.tick()
    s.setLive(false)
    s.advance(MIN)
    await s.c.tick()
    expect(s.backend.check).toHaveBeenCalledTimes(1)
  })
  it('下载中开播：不取消下载，下完不弹提示，停在 ready', async () => {
    const s = setup()
    s.manualDownload()
    s.advance(MIN)
    await s.c.tick()
    expect(s.c.getStatus().phase).toBe('downloading')
    s.setLive(true)
    await s.c.tick()
    expect(s.downloadSignal()?.aborted).toBe(false)
    s.finishDownload()
    await s.c.settled()
    expect(s.prompt).not.toHaveBeenCalled()
    expect(s.c.getStatus()).toEqual({ phase: 'ready', version: '0.2.0' })
    expect(s.c.getInfo().lastError).toBeUndefined()
  })
  it('提示框开着时开播：关掉提示，不安装，下播后再问', async () => {
    const s = setup()
    s.manualPrompt()
    s.advance(MIN)
    await s.c.tick()
    await flush()
    expect(s.c.getStatus().phase).toBe('prompting')
    s.setLive(true)
    await s.c.tick()
    expect(s.promptSignal()?.aborted).toBe(true)
    await s.c.settled()
    expect(s.backend.install).not.toHaveBeenCalled()
    expect(s.c.getStatus()).toEqual({ phase: 'ready', version: '0.2.0' })

    s.setLive(false)
    s.advance(10 * MIN)
    const again = s.c.tick()
    await flush()
    expect(s.prompt).toHaveBeenCalledTimes(2)
    s.answer('install')
    await again
    expect(s.backend.install).toHaveBeenCalledTimes(1)
  })

  it('点“现在安装”时已经开播：不安装', async () => {
    const s = setup()
    s.manualPrompt()
    s.advance(MIN)
    await s.c.tick()
    await flush()
    s.setLive(true)
    s.answer('install')
    await s.c.settled()
    expect(s.backend.install).not.toHaveBeenCalled()
    expect(s.c.getStatus().phase).toBe('ready')
  })

  it('以后再说：自动的不再问', async () => {
    const s = setup({ answer: 'later' })
    s.advance(MIN)
    await s.c.tick()
    await s.c.settled()
    expect(s.c.getStatus()).toEqual({ phase: 'postponed', version: '0.2.0' })
    s.advance(10 * 60 * MIN)
    await s.c.tick()
    await s.c.settled()
    expect(s.prompt).toHaveBeenCalledTimes(1)
    expect(s.backend.check).toHaveBeenCalledTimes(1)
  })

  it('没新版：隔一段时间再查', async () => {
    const s = setup({ found: null })
    s.advance(MIN)
    await s.c.tick()
    expect(s.c.getStatus()).toEqual({ phase: 'idle' })
    expect(s.c.getInfo()).toMatchObject({ phase: 'idle', upToDate: true, lastCheckedAt: MIN })
    s.advance(59 * MIN)
    await s.c.tick()
    expect(s.backend.check).toHaveBeenCalledTimes(1)
    s.advance(MIN)
    await s.c.tick()
    expect(s.backend.check).toHaveBeenCalledTimes(2)
  })

  it('检查失败：记下原因，30 分钟后重试，成功后清掉', async () => {
    const s = setup()
    s.backend.check.mockRejectedValueOnce(new Error('net::ERR_NAME_NOT_RESOLVED https://secret.example/u-abc/latest.yml'))
    s.advance(MIN)
    await s.c.tick()
    expect(s.c.getStatus()).toEqual({ phase: 'idle' })
    const err = s.c.getInfo().lastError
    expect(err).toBe('连不上升级服务器（ERR_NAME_NOT_RESOLVED），检查网络')
    expect(err).not.toContain('secret')
    s.advance(29 * MIN)
    await s.c.tick()
    expect(s.backend.check).toHaveBeenCalledTimes(1)
    s.advance(MIN)
    await s.c.tick()
    await s.c.settled()
    expect(s.backend.check).toHaveBeenCalledTimes(2)
    expect(s.c.getInfo().lastError).toBeUndefined()
    expect(s.backend.install).toHaveBeenCalledTimes(1)
  })

  it('下载失败：记下原因，回到 idle', async () => {
    const s = setup()
    s.manualDownload()
    s.advance(MIN)
    await s.c.tick()
    s.failDownload(Object.assign(new Error('sha512 checksum mismatch'), { code: 'ERR_CHECKSUM_MISMATCH' }))
    await s.c.settled()
    expect(s.c.getInfo()).toMatchObject({ phase: 'idle', lastError: '下载的新版安装包校验不一致，已丢弃，稍后会重新下载' })
    expect(s.prompt).not.toHaveBeenCalled()
  })

  it('查的时候开播：照常下载，下完不弹提示', async () => {
    const s = setup()
    s.backend.check.mockImplementationOnce(async () => {
      s.setLive(true)
      return { version: '0.2.0' }
    })
    s.advance(MIN)
    await s.c.tick()
    await s.c.settled()
    expect(s.backend.download).toHaveBeenCalledTimes(1)
    expect(s.prompt).not.toHaveBeenCalled()
    expect(s.c.getStatus()).toEqual({ phase: 'ready', version: '0.2.0' })
  })
  it('状态变化会通知订阅者', async () => {
    const s = setup()
    const phases: string[] = []
    s.c.subscribe((st) => phases.push(st.phase))
    s.advance(MIN)
    await s.c.tick()
    await s.c.settled()
    expect(phases).toEqual(['checking', 'downloading', 'ready', 'prompting', 'installing'])
  })
})

describe('手动检查更新', () => {
  it('不受“启动 1 分钟”“4 小时一次”限制：已经是最新', async () => {
    const s = setup({ found: null })
    expect(await s.c.checkNow()).toEqual({ ok: true, message: '已经是最新版本' })
    expect(await s.c.checkNow()).toEqual({ ok: true, message: '已经是最新版本' })
    expect(s.backend.check).toHaveBeenCalledTimes(2)
    expect(s.c.getInfo()).toMatchObject({ phase: 'idle', upToDate: true, lastCheckedAt: 0 })
  })

  it('发现新版：查完就返回，下载在后台，下完弹提示', async () => {
    const s = setup({ answer: 'later' })
    s.manualDownload()
    const r = await s.c.checkNow()
    expect(r).toEqual({ ok: true, message: '发现新版 0.2.0，正在后台下载，下载好会弹出提示' })
    expect(s.c.getInfo()).toMatchObject({ phase: 'downloading', newVersion: '0.2.0', upToDate: false })
    expect(await s.c.checkNow()).toEqual({ ok: true, message: '正在后台下载新版 0.2.0' })
    s.finishDownload()
    await s.c.settled()
    expect(s.prompt).toHaveBeenCalledTimes(1)
    expect(s.c.getStatus()).toEqual({ phase: 'postponed', version: '0.2.0' })
  })

  it('正在检查时再点：返回“正在检查”，不重复查', async () => {
    const s = setup()
    let release: (v: { version: string } | null) => void = () => {}
    s.backend.check.mockImplementationOnce(() => new Promise((r) => (release = r)))
    const first = s.c.checkNow()
    expect(await s.c.checkNow()).toEqual({ ok: true, message: '正在检查更新' })
    release(null)
    expect(await first).toEqual({ ok: true, message: '已经是最新版本' })
    expect(s.backend.check).toHaveBeenCalledTimes(1)
  })

  it('直播中也能手动检查：发现新版后台下载，下完不弹提示', async () => {
    const s = setup()
    s.setLive(true)
    expect(await s.c.checkNow()).toEqual({ ok: true, message: '发现新版 0.2.0，正在后台下载；直播中不弹提示，下载好后可以点“现在安装”' })
    await s.c.settled()
    expect(s.prompt).not.toHaveBeenCalled()
    expect(s.c.getStatus().phase).toBe('ready')
    // 直播中再点检查：不弹提示，提示可以点“现在安装”
    expect(await s.c.checkNow()).toEqual({ ok: true, message: '新版 0.2.0 已经下载好，可以点“现在安装”' })
    expect(s.prompt).not.toHaveBeenCalled()
  })

  it('直播中手动检查：已经是最新', async () => {
    const s = setup({ found: null })
    s.setLive(true)
    expect(await s.c.checkNow()).toEqual({ ok: true, message: '已经是最新版本' })
  })
  it('检查失败：返回原因，lastError 记下；下次成功清掉', async () => {
    const s = setup({ found: null })
    s.backend.check.mockRejectedValueOnce(Object.assign(new Error('HttpError: 403 Forbidden'), { statusCode: 403 }))
    const r = await s.c.checkNow()
    expect(r).toEqual({ ok: false, message: '升级服务器拒绝读取升级清单（403），可能文件没设成公开读' })
    expect(s.c.getInfo().lastError).toBe(r.message)
    expect(s.c.getInfo().upToDate).toBeUndefined()
    expect(await s.c.checkNow()).toEqual({ ok: true, message: '已经是最新版本' })
    expect(s.c.getInfo().lastError).toBeUndefined()
  })

  it('选过“以后再说”，手动再点检查：重新弹提示，可以装', async () => {
    const s = setup({ answer: 'later' })
    await s.c.checkNow()
    await s.c.settled()
    expect(s.c.getStatus().phase).toBe('postponed')
    s.setAnswer('install')
    expect(await s.c.checkNow()).toEqual({ ok: true, message: '新版 0.2.0 已经下载好，请在弹出的提示里选择' })
    await s.c.settled()
    expect(s.prompt).toHaveBeenCalledTimes(2)
    expect(s.backend.install).toHaveBeenCalledTimes(1)
    expect(s.backend.check).toHaveBeenCalledTimes(1) // 已经下载好了，不用再查
  })

  it('提示框开着时点检查：说明在等选择', async () => {
    const s = setup()
    s.manualPrompt()
    await s.c.checkNow()
    await flush()
    expect(s.c.getStatus().phase).toBe('prompting')
    expect(await s.c.checkNow()).toEqual({ ok: true, message: '新版 0.2.0 已经下载好，请在弹出的提示里选择' })
    expect(s.prompt).toHaveBeenCalledTimes(1)
  })

  it('刚下播的安静期内手动检查：照常检查，下完自己不弹提示', async () => {
    const s = setup()
    s.setLive(true)
    await s.c.tick()
    s.setLive(false)
    s.advance(3 * MIN)
    expect((await s.c.checkNow()).ok).toBe(true)
    await s.c.settled()
    expect(s.prompt).not.toHaveBeenCalled()
    expect(s.c.getStatus().phase).toBe('ready')
    // 运营在安静期内手动点检查：不是直播中，重新弹提示
    await s.c.checkNow()
    await s.c.settled()
    expect(s.prompt).toHaveBeenCalledTimes(1)
  })
})

describe('手动安装', () => {
  it('还没下载好：说明原因', async () => {
    const s = setup()
    expect(s.c.installNow()).toEqual({ ok: false, message: '还没有下载好的新版，先点“检查更新”' })
    s.manualDownload()
    await s.c.checkNow()
    expect(s.c.installNow()).toEqual({ ok: false, message: '新版 0.2.0 还在下载，下载好再装' })
    expect(s.backend.install).not.toHaveBeenCalled()
  })

  it('选过“以后再说”后：可以直接装', async () => {
    const s = setup({ answer: 'later' })
    await s.c.checkNow()
    await s.c.settled()
    expect(s.c.installNow()).toEqual({ ok: true, message: '正在退出并安装新版 0.2.0，大约半分钟后自动重新打开' })
    expect(s.backend.install).toHaveBeenCalledTimes(1)
    expect(s.c.installNow()).toEqual({ ok: false, message: '已经在安装了' })
  })

  it('直播中手动安装：照装（界面已经二次确认过）', async () => {
    const s = setup()
    s.manualPrompt()
    await s.c.checkNow()
    await flush()
    s.setLive(true)
    await s.c.tick()
    await s.c.settled()
    expect(s.c.getStatus().phase).toBe('ready') // 提示框因开播被关掉
    expect(s.c.installNow()).toEqual({ ok: true, message: '正在退出并安装新版 0.2.0，大约半分钟后自动重新打开' })
    expect(s.backend.install).toHaveBeenCalledTimes(1)
  })
  it('提示框开着、正在检查时：说明原因', async () => {
    const s = setup()
    s.manualPrompt()
    await s.c.checkNow()
    await flush()
    expect(s.c.installNow()).toEqual({ ok: false, message: '升级提示已经弹出来了，请在提示里选择' })
    const s2 = setup()
    s2.backend.check.mockImplementationOnce(() => new Promise(() => {}))
    void s2.c.checkNow()
    expect(s2.c.installNow()).toEqual({ ok: false, message: '正在检查更新，稍等' })
  })
})

describe('不能在线升级时的句柄', () => {
  it('说明原因', async () => {
    const h = createDisabledHandle('开发版不在线升级')
    expect(h.getInfo()).toEqual({ phase: 'disabled', disabledReason: '开发版不在线升级', blockedByLive: false })
    expect(await h.checkNow()).toEqual({ ok: false, message: '开发版不在线升级' })
    expect(h.installNow()).toEqual({ ok: false, message: '开发版不在线升级' })
  })
})
