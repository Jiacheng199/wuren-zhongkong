import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createSentinelSession } from './sentinel'
import { sentinelOrigin } from '@shared/liveRoi'

const electron = vi.hoisted(() => ({ fromPartition: vi.fn(), window: vi.fn() }))
vi.mock('electron', () => ({ session: electron, BrowserWindow: electron.window }))

const origin = 'https://staff.example.test'
const overview = origin + '/api/sentinel/dashboard?view=overview'
const signal = new AbortController().signal

function fakeSession() {
  return Object.assign(new EventEmitter(), {
    fetch: vi.fn<typeof fetch>(),
    clearData: vi.fn(async () => {}),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn(), onHeadersReceived: vi.fn(), onErrorOccurred: vi.fn() }
  })
}

let ses: ReturnType<typeof fakeSession>
beforeEach(() => {
  vi.resetAllMocks()
  ses = fakeSession()
  electron.fromPartition.mockReturnValue(ses)
})

describe('哨兵站点地址', () => {
  it('只保留小写的 HTTPS 域名', () => {
    expect(sentinelOrigin(' HTTPS://Staff.Example.Test/ ')).toBe(origin)
    expect(sentinelOrigin('https://staff-1.example.test')).toBe('https://staff-1.example.test')
  })

  it.each([
    '', 'staff.example.test', 'http://example.test', 'https:///example.test', 'https://example.test:443',
    'https://example.test:8080', 'https://@example.test', 'https://x:y@example.test', origin + '//',
    origin + '/.', origin + '/a/..', origin + '/%2e', origin + '?', origin + '/#', origin + '/?x=1',
    origin + '\\@example.test', 'https://exa\nmple.test', 'https://%65xample.test',
    'https://localhost', 'https://foo.localhost', 'https://foo.local', 'https://intranet',
    'https://127.0.0.1', 'https://127.1', 'https://[::1]', 'https://0x7f.0x1',
    'https://2130706433', 'https://a..test', 'https://a-.test', 'https://a.test.', 'https://Ａ.test'
  ])('拒绝 %s', raw => {
    expect(sentinelOrigin(raw)).toBeUndefined()
  })
})

function afterLogin() {
  const win = mockLoginWindow()
  const api = createSentinelSession()
  api.login(origin, vi.fn())
  const headers = ses.webRequest.onHeadersReceived.mock.calls[0]![1]
  headers({ webContentsId: win.webContents.id, resourceType: 'mainFrame', url: origin + '/auth/feishu/callback?code=mock', statusCode: 303 }, vi.fn())
  win.destroy()
  expect(api.ready).toBe(true)
  return api
}

describe('员工会话读取', () => {
  it.each([
    null,
    { webContentsId: 1, url: origin + '/auth/feishu/start', statusCode: 303 },
    { webContentsId: 1, url: origin + '/auth/feishu/callback', statusCode: 403 },
    { webContentsId: 9, url: origin + '/auth/feishu/callback', statusCode: 303 },
    { webContentsId: 1, url: 'https://other.example.test/auth/feishu/callback', statusCode: 303 }
  ])('关闭窗口、回调失败或其他窗口的响应均不算登录成功 %o', async (response) => {
    const win = mockLoginWindow()
    const api = createSentinelSession()
    api.login(origin, vi.fn())
    if (response) ses.webRequest.onHeadersReceived.mock.calls[0]![1]({ ...response, resourceType: 'mainFrame' }, vi.fn())
    win.destroy()
    expect(api.ready).toBe(false)
    expect(await api.read(origin, signal)).toEqual({ status: 'login' })
    expect(ses.fetch).not.toHaveBeenCalled()
  })

  it('只配置地址、仍在扫码或站点不一致时不联网', async () => {
    const api = createSentinelSession()
    expect(await api.read(origin, signal)).toEqual({ status: 'login' })
    expect(electron.fromPartition).not.toHaveBeenCalled()
    expect(electron.window).not.toHaveBeenCalled()
    const win = mockLoginWindow()
    api.login(origin, vi.fn())
    expect(await api.read(origin, signal)).toEqual({ status: 'login' })
    win.destroy()
    expect(await api.read('https://next.example.test', signal)).toEqual({ status: 'login' })
    expect(ses.fetch).not.toHaveBeenCalled()
    expect(electron.fromPartition).toHaveBeenCalledOnce()
  })

  it('固定同源 GET，只交给主进程场次和生成时间，不主动弹窗', async () => {
    const data = { liveRooms: [], generatedAt: '2026-12-01T00:00:00Z' }
    ses.fetch.mockResolvedValue(Response.json({ ...data, other: ['ignore'] }))
    const api = afterLogin()
    expect(await api.read(origin, signal)).toEqual({ status: 'ok', payload: data })
    expect(ses.fetch).toHaveBeenCalledWith(overview, expect.objectContaining({
      method: 'GET', redirect: 'error', cache: 'no-store', credentials: 'include'
    }))
    expect(electron.fromPartition.mock.calls[0]![0]).not.toMatch(/^persist:|^$/)
    expect(electron.window).toHaveBeenCalledOnce()
  })

  it.each([[401, 'login'], [403, 'forbidden'], [302, 'offline'], [500, 'offline']] as const)(
    'HTTP %i 只返回 %s', async (code, status) => {
      ses.fetch.mockResolvedValue(new Response('internal error', { status: code }))
      expect(await afterLogin().read(origin, signal)).toEqual({ status })
      expect(electron.window).toHaveBeenCalledOnce()
    }
  )

  it('拒绝非法站点和已取消的请求，不创建会话', async () => {
    const api = createSentinelSession()
    expect(await api.read(origin + '/other', signal)).toEqual({ status: 'offline' })
    expect(await api.read(origin, AbortSignal.abort())).toEqual({ status: 'offline' })
    api.login('http://example.test', vi.fn())
    expect(electron.fromPartition).not.toHaveBeenCalled()
    expect(electron.window).not.toHaveBeenCalled()
  })

  it('不透出网络错误、无效响应和超限的分块内容', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(4 * 1024 * 1024))
        controller.enqueue(new Uint8Array(1))
      },
      cancel
    })
    ses.fetch.mockRejectedValueOnce(new Error('internal error'))
      .mockResolvedValueOnce(new Response('<html>'))
      .mockResolvedValueOnce(new Response(body))
    const api = afterLogin()
    for (let i = 0; i < 3; i++) expect(await api.read(origin, signal)).toEqual({ status: 'offline' })
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('取消后不采纳迟到的登录结果', async () => {
    const controller = new AbortController()
    ses.fetch.mockResolvedValue(new Response(null, { status: 401 }))
    const pending = afterLogin().read(origin, controller.signal)
    controller.abort()
    expect(await pending).toEqual({ status: 'offline' })
  })

  it('断开时停止接收，重连换用全新会话', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream({ cancel })
    ses.fetch.mockResolvedValue(new Response(body))
    const api = afterLogin()
    const pending = api.read(origin, signal)
    await vi.waitFor(() => expect(body.locked).toBe(true), { interval: 1 })
    api.dispose()
    api.dispose()
    expect(await pending).toEqual({ status: 'offline' })
    expect(cancel).toHaveBeenCalledOnce()
    expect(ses.clearData).toHaveBeenCalledOnce()
    const fresh = fakeSession()
    electron.fromPartition.mockReturnValue(fresh)
    expect(await api.read(origin, signal)).toEqual({ status: 'login' })
    expect(electron.fromPartition).toHaveBeenCalledOnce()
    mockLoginWindow(2)
    api.login(origin, vi.fn())
    expect(electron.fromPartition.mock.calls[0]![0]).not.toEqual(electron.fromPartition.mock.calls[1]![0])
  })
})

function mockLoginWindow(id = 1) {
  const wc = Object.assign(new EventEmitter(), {
    id, setWindowOpenHandler: vi.fn(),
    getURL: () => 'https://accounts.feishu.cn/open-apis/authen/v1/authorize'
  })
  let destroyed = false
  const win = Object.assign(new EventEmitter(), {
    webContents: wc,
    loadURL: vi.fn(async () => {}),
    focus: vi.fn(), show: vi.fn(),
    isDestroyed: () => destroyed,
    destroy() {
      destroyed = true
      win.emit('closed')
    }
  })
  electron.window.mockImplementation(function () { return win })
  return win
}

describe('人工登录', () => {
  it('登录和总览共用独立分区，只显示飞书扫码，阻止弹窗、下载与授权', async () => {
    const win = mockLoginWindow()
    const wc = win.webContents
    const api = createSentinelSession()
    const done = vi.fn()
    api.login(origin, done)
    api.login(origin, done)
    expect(electron.window).toHaveBeenCalledOnce()
    const options = electron.window.mock.calls[0]![0]
    expect(options.show).toBe(false)
    expect(options.webPreferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false })
    expect(options.webPreferences.session).toBe(ses)
    expect(options.webPreferences.preload).toBeUndefined()
    expect(win.loadURL).toHaveBeenCalledWith(origin + '/auth/feishu/start')
    expect(wc.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: 'deny' })
    expect(ses.setPermissionCheckHandler.mock.calls[0]![0]()).toBe(false)
    const allow = vi.fn()
    ses.setPermissionRequestHandler.mock.calls[0]![0](wc, 'media', allow)
    expect(allow).toHaveBeenCalledWith(false)
    const preventDefault = vi.fn()
    ses.emit('will-download', { preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    preventDefault.mockClear()

    wc.emit('will-redirect', { url: wc.getURL(), isMainFrame: true, preventDefault })
    wc.emit('did-finish-load')
    expect(win.show).toHaveBeenCalledOnce()
    wc.emit('will-frame-navigate', { url: origin + '/auth/feishu/callback?ok', isMainFrame: true, preventDefault })
    expect(preventDefault).not.toHaveBeenCalled()
    expect(done).not.toHaveBeenCalled()
    ses.webRequest.onHeadersReceived.mock.calls[0]![1]({
      statusCode: 303, url: origin + '/auth/feishu/callback?ok', resourceType: 'mainFrame', webContentsId: wc.id
    }, vi.fn())
    wc.emit('will-redirect', { url: origin + '/', isMainFrame: true, preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(win.isDestroyed()).toBe(true)
    expect(done).toHaveBeenCalledOnce()
    ses.fetch.mockResolvedValue(Response.json({ liveRooms: [] }))
    expect(await api.read(origin, signal)).toMatchObject({ status: 'ok' })
    expect(electron.fromPartition).toHaveBeenCalledOnce()
  })

  it.each([
    'https://accounts.feishu.cn/unrelated', origin + '/api/self-hosted/session', origin + '/api/other', 'file:///local', 'custom://open',
    'https://accounts.feishu.cn.example.test/', 'https://x@accounts.feishu.cn/', 'https://other.example.test/auth/feishu/callback'
  ])('禁止登录窗口访问 %s', url => {
    const win = mockLoginWindow()
    const done = vi.fn()
    createSentinelSession().login(origin, done)
    const preventDefault = vi.fn()
    win.webContents.emit('will-frame-navigate', { url, isMainFrame: true, preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(win.isDestroyed()).toBe(true)
    expect(done).toHaveBeenCalledOnce()
  })

  it('站点只能响应登录跳转，网页不能访问员工接口', () => {
    mockLoginWindow()
    createSentinelSession().login(origin, vi.fn())
    const before = ses.webRequest.onBeforeRequest.mock.calls[0]![1]
    const headers = ses.webRequest.onHeadersReceived.mock.calls[0]![1]
    const next = vi.fn()
    const frame = { resourceType: 'mainFrame', method: 'GET', url: origin + '/auth/feishu/start' }
    before(frame, next)
    expect(next).toHaveBeenLastCalledWith({ cancel: false })
    before({ ...frame, method: 'POST' }, next)
    expect(next).toHaveBeenLastCalledWith({ cancel: true })
    before({ ...frame, url: overview, resourceType: 'xhr', webContentsId: 1 }, next)
    expect(next).toHaveBeenLastCalledWith({ cancel: true })
    headers({ ...frame, statusCode: 303 }, next)
    expect(next).toHaveBeenLastCalledWith({ cancel: false })
    headers({ ...frame, statusCode: 200 }, next)
    expect(next).toHaveBeenLastCalledWith({ cancel: true })
  })

  it('失败响应会关窗，迟到的报错不会关掉新开的登录窗', () => {
    const api = createSentinelSession()
    const done = vi.fn()
    const first = mockLoginWindow(1)
    api.login(origin, done)
    const frame = { resourceType: 'mainFrame', webContentsId: 1 }
    ses.webRequest.onHeadersReceived.mock.calls[0]![1]({ ...frame, statusCode: 403 }, () => {
      expect(first.isDestroyed()).toBe(true)
    })
    const second = mockLoginWindow(2)
    api.login(origin, done)
    const failed = ses.webRequest.onErrorOccurred.mock.calls[0]![0]
    failed({ ...frame, error: 'net::ERR_BLOCKED_BY_CLIENT' })
    expect(second.isDestroyed()).toBe(false)
    failed({ ...frame, webContentsId: 2, error: 'net::ERR_EMPTY_RESPONSE' })
    expect(second.isDestroyed()).toBe(true)
    expect(done).toHaveBeenCalledTimes(2)
  })

  it('窗口关闭后通知一次，换站不会让旧登录再次读数', () => {
    const api = createSentinelSession()
    const done = vi.fn()
    const first = mockLoginWindow()
    api.login(origin, done)
    first.destroy()
    expect(done).toHaveBeenCalledOnce()
    const retry = mockLoginWindow()
    api.login(origin, done)
    const fresh = fakeSession()
    electron.fromPartition.mockReturnValue(fresh)
    mockLoginWindow(2)
    api.login('https://next.example.test', done)
    expect(retry.isDestroyed()).toBe(true)
    expect(ses.clearData).toHaveBeenCalledOnce()
    expect(done).toHaveBeenCalledOnce()
  })
})
