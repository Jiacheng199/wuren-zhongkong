import { randomUUID } from 'node:crypto'
import { BrowserWindow, session, type Session } from 'electron'
import { sentinelOrigin } from '@shared/liveRoi'

const START = '/auth/feishu/start'
const CALLBACK = '/auth/feishu/callback'
const OVERVIEW = '/api/sentinel/dashboard?view=overview'
const FEISHU = 'https://accounts.feishu.cn'
const MAX_BYTES = 4 * 1024 * 1024

type Result = { status: 'ok'; payload: unknown } | { status: 'login' | 'forbidden' | 'offline' }
type Staff = { origin: string; ses: Session; abort: AbortController; win?: BrowserWindow; authorized: boolean }

function openSession(origin: string): Staff {
  const ses = session.fromPartition('sentinel-' + randomUUID(), { cache: false })
  const staff: Staff = { origin, ses, abort: new AbortController(), authorized: false }
  ses.setPermissionCheckHandler(() => false)
  ses.setPermissionRequestHandler((_wc, _permission, allow) => allow(false))
  ses.on('will-download', event => event.preventDefault())

  const filter = { urls: [origin + '/*'] }
  ses.webRequest.onBeforeRequest(filter, (req, next) => {
    const allowed = req.resourceType === 'mainFrame'
      ? req.url === origin + START || URL.parse(req.url)?.pathname === CALLBACK
      : !req.webContentsId && req.url === origin + OVERVIEW
    next({ cancel: req.method !== 'GET' || !allowed })
  })
  // 在 Chromium 打印失败网址前关窗。上次登录的迟到事件不能关掉重试窗口。
  const closeFailedLogin = (id?: number) => {
    const win = staff.win
    if (win && win.webContents.id === id) win.destroy()
  }
  ses.webRequest.onHeadersReceived(filter, (res, next) => {
    if (res.resourceType === 'mainFrame' && res.statusCode === 303 && staff.win && staff.win.webContents.id === res.webContentsId) {
      const url = URL.parse(res.url)
      if (url?.origin === origin && url.pathname === CALLBACK) staff.authorized = true
    }
    const cancel = res.resourceType === 'mainFrame' && ![301, 302, 303, 307, 308].includes(res.statusCode)
    if (cancel) closeFailedLogin(res.webContentsId)
    next({ cancel })
  })
  ses.webRequest.onErrorOccurred(req => {
    if (req.resourceType === 'mainFrame' && req.error !== 'net::ERR_ABORTED') closeFailedLogin(req.webContentsId)
  })
  return staff
}

async function readOverview(staff: Staff, signal: AbortSignal): Promise<Result> {
  const res = await staff.ses.fetch(staff.origin + OVERVIEW, {
    method: 'GET', credentials: 'include', redirect: 'error', cache: 'no-store', signal
  })
  if (!res.ok || !res.body || signal.aborted || Number(res.headers.get('content-length')) > MAX_BYTES) {
    void res.body?.cancel().catch(() => {})
    if (signal.aborted) return { status: 'offline' }
    if (res.status === 401) return { status: 'login' }
    if (res.status === 403) return { status: 'forbidden' }
    return { status: 'offline' }
  }
  const reader = res.body.getReader()
  const cancel = () => void reader.cancel().catch(() => {})
  signal.addEventListener('abort', cancel, { once: true })
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (signal.aborted) return { status: 'offline' }
      if (done) break
      total += value.byteLength
      if (total > MAX_BYTES) {
        cancel()
        return { status: 'offline' }
      }
      chunks.push(value)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
  }
  const { liveRooms, generatedAt } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  return { status: 'ok', payload: { liveRooms, generatedAt } }
}

function openLogin(staff: Staff, onDone: () => void): void {
  if (staff.win) return staff.win.focus()
  staff.authorized = false
  const win = new BrowserWindow({
    title: '员工登录', width: 600, height: 740, autoHideMenuBar: true, show: false,
    webPreferences: {
      session: staff.ses, sandbox: true, contextIsolation: true, nodeIntegration: false,
      devTools: false, disableDialogs: true
    }
  })
  staff.win = win
  win.once('closed', () => {
    staff.win = undefined
    if (!staff.abort.signal.aborted) onDone()
  })
  const close = () => { if (!win.isDestroyed()) win.destroy() }
  const wc = win.webContents
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.on('page-title-updated', event => event.preventDefault())
  const restrict = (event: Electron.Event<{ url: string; isMainFrame: boolean }>) => {
    const url = URL.parse(event.url)
    if (url?.protocol === 'https:' && !url.username && !url.password) {
      if (url.origin === staff.origin && url.pathname === CALLBACK) return
      if (url.origin === FEISHU && (url.pathname === '/open-apis/authen/v1/authorize' || url.pathname.startsWith('/accounts/'))) return
    }
    event.preventDefault()
    if (event.isMainFrame) close()
  }
  wc.on('will-frame-navigate', restrict)
  wc.on('will-redirect', restrict)
  wc.on('did-finish-load', () => {
    if (URL.parse(wc.getURL())?.origin === FEISHU) win.show()
    else close()
  })
  wc.on('did-fail-load', (_event, code, _reason, _url, mainFrame) => {
    if (mainFrame && code !== -3) close()
  })
  wc.once('render-process-gone', close)
  void win.loadURL(staff.origin + START).catch(close)
}

export function createSentinelSession() {
  let active: Staff | undefined
  function dispose(): void {
    if (!active) return
    active.abort.abort()
    active.win?.destroy()
    void active.ses.clearData().catch(() => {})
    active = undefined
  }
  return {
    get ready() { return !!active?.authorized && !active.win },
    login(raw: string, onDone: () => void): void {
      const origin = sentinelOrigin(raw)
      if (!origin) return onDone()
      try {
        if (active?.origin !== origin) {
          dispose()
          active = openSession(origin)
        }
        openLogin(active, onDone)
      } catch {
        if (active?.win) active.win.destroy()
        else onDone()
      }
    },
    async read(raw: string, signal: AbortSignal): Promise<Result> {
      const origin = sentinelOrigin(raw)
      if (!origin || signal.aborted) return { status: 'offline' }
      if (active?.origin !== origin || !active.authorized || active.win) return { status: 'login' }
      try {
        return await readOverview(active, AbortSignal.any([signal, active.abort.signal]))
      } catch {
        return { status: 'offline' }
      }
    },
    dispose
  }
}
