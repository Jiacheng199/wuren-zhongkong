/**
 * 阿里云 OSS Ed25519 签名热更新协调器（RD-0065）。
 *
 * 职责：
 * 1. 统一协调百应读取规则（rulesHotfix）与纯静态前端界面（uiHotfix）两条独立轨道；
 * 2. 管理本机灰度分组（<userData>/hotfix/channel.json，0600 原子写入）；
 * 3. 安装版严格锁定内置 Ed25519 公钥与 HTTPS 升级源（复用 updater/config.ts），严禁任何开发期环境变量覆写；
 * 4. 直播中严格隔离：仅下载、验签、暂存，绝不热替换规则或刷新前端页面；下播后（来不及就下次打开、确认没在直播后）自动换上暂存的规则；
 * 5. 对外暴露脱敏状态与受控操作供 IPC 与主窗口 UI 加载器使用。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PageRules } from '@shared/adapter'
import {
  HOTFIX_PUBLIC_KEY_PEM,
  type HotfixActionResult,
  type HotfixStatus,
  type HotfixTarget
} from '@shared/hotfix'
import { NOT_LIVE_GRACE_MS } from '../executor/wire'
import { resolveUpdateSource } from '../updater/config'
import { sanitizeChannel } from './crypto'
import { createRulesHotfixManager, type HotfixFetcher, type HotfixSource, type RulesHotfixManager } from './rulesHotfix'
import type { RulesFallback, RulesTrial } from './rulesWatch'
import { createUiHotfixManager, type UiHotfixManager } from './uiHotfix'

const CHANNEL_FILE_NAME = 'channel.json'
const CHANNEL_INPUT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/
const LOCAL_VIRTUAL_BASE = 'https://hotfix-local.invalid/'
const DEFAULT_FETCH_TIMEOUT_MS = 15_000
const INITIAL_BG_CHECK_DELAY_MS = 45_000
const DEFAULT_BG_CHECK_INTERVAL_MS = 30 * 60 * 1000

export interface HotfixControllerOptions {
  dir: string
  appVersion: string
  /** 内置界面在状态卡片里的展示版本号（开发版可传“开发版”，避免显示 Electron 版本号） */
  builtinUiVersion?: string
  isPackaged: boolean
  builtinRules: PageRules
  isLive: () => boolean
  /** 有动作等着处理或正在执行：先不自动换规则 */
  isBusy?: () => boolean
  onRulesApplied?: (rules: PageRules) => void
  onUiReloadNeeded?: () => void
  onAlert?: (message: string, about: 'ui' | 'rules') => void
  /** 规则换了一份：为什么、换成什么，给操作日志用 */
  onRulesNote?: (message: string) => void
  /** 仅用于测试或显式注入 */
  env?: Record<string, string | undefined>
  readUpdateConfigFile?: () => string | null
  readBakedUpdateConfig?: () => string | null
  readAdminIp?: () => string | null | undefined
  publicKeyPem?: string
  fetcher?: HotfixFetcher
  /** 安装版后台定时巡检间隔（毫秒）；传 0 禁用定时巡检 */
  checkIntervalMs?: number
  now?: () => number
  onLog?: (level: 'info' | 'warn', message: string) => void
}

export interface HotfixController {
  init(): void
  getActiveRules(): PageRules
  resolveUiEntry(name: string): { file: string; version: string } | null
  reportUiLoadFailure(version: string, reason: string): { blacklisted: boolean }
  markUiLoadHealthy(version: string): void
  getStatus(): HotfixStatus
  /** manual = 运营手动点的：退回过的规则也再装一次 */
  check(manual?: boolean): Promise<HotfixActionResult>
  apply(target?: HotfixTarget): HotfixActionResult
  rollback(target?: HotfixTarget): HotfixActionResult
  setChannel(channel: string): HotfixActionResult
  /** 引擎状态一变就叫它。下播（引擎已经过了宽限）而且没有动作在处理时，换上直播中下载好、验过签的规则 */
  noteState(): void
  /** 页面读到的是不是“没在直播的中控台”。上次下载好、没来得及换就关了软件的规则，靠它在重开后换上 */
  notePage(offAir: boolean): void
  getRulesTrial(): RulesTrial | undefined
  /** 生效中的热更规则读不到页面（./rulesWatch 判断的）：退回去并告警 */
  rejectRules(to: RulesFallback, lost: string[]): void
  dispose(): void
}

function readOptionalFile(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    return null
  }
}

function normalizePemInput(raw: string): string {
  return raw.includes('\\n') ? raw.replace(/\\n/g, '\n').trim() : raw.trim()
}

/** 仅在非打包模式允许 127.0.0.1 / localhost 本地测试热更新源，并通过虚拟 https 前缀映射到受限流式抓取器 */
function parseDevLoopbackUrl(raw: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:') return null
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return null
  return parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`
}

function createLoopbackFetcher(localBaseUrl: string): HotfixFetcher {
  return async (url: string, headers?: Record<string, string>, maxBytes = 8 * 1024 * 1024): Promise<Buffer> => {
    if (!url.startsWith(LOCAL_VIRTUAL_BASE)) {
      throw new Error('本地测试热更新抓取器拒绝非本机地址')
    }
    const rel = url.slice(LOCAL_VIRTUAL_BASE.length)
    const targetUrl = new URL(rel, localBaseUrl)
    if (!targetUrl.href.startsWith(localBaseUrl)) {
      throw new Error('本地测试热更新地址越界')
    }
    const res = await fetch(targetUrl.href, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS)
    })
    if (!res.ok) {
      throw new Error(`热更新下载失败（HTTP ${res.status}）`)
    }
    const contentLength = res.headers.get('content-length')
    if (contentLength !== null) {
      const declared = Number(contentLength)
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error('热更新响应超过体积上限')
      }
    }
    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.byteLength > maxBytes) throw new Error('热更新响应超过体积上限')
      return buf
    }
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error('热更新响应超过体积上限')
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks, total)
  }
}

function normalizeTarget(raw: unknown): HotfixTarget {
  return raw === 'rules' || raw === 'ui' || raw === 'all' ? raw : 'all'
}

function isNotFoundError(message: string | undefined): boolean {
  return typeof message === 'string' && /HTTP 404/.test(message)
}

export function createHotfixController(options: HotfixControllerOptions): HotfixController {
  const env = options.env ?? process.env
  const log = options.onLog ?? ((level, message) => {
    if (level === 'warn') console.warn(message)
    else if (!options.isPackaged) console.log(message)
  })
  const hotfixDir = join(options.dir, 'hotfix')
  const channelFilePath = join(hotfixDir, CHANNEL_FILE_NAME)

  // 安全红线：安装版严格锁定内置公钥与生产升级源，绝不认开发环境变量
  const publicKeyPem = options.isPackaged
    ? HOTFIX_PUBLIC_KEY_PEM
    : options.publicKeyPem
      ? normalizePemInput(options.publicKeyPem)
      : env['WZK_HOTFIX_PUBLIC_KEY']?.trim()
        ? normalizePemInput(env['WZK_HOTFIX_PUBLIC_KEY'])
        : HOTFIX_PUBLIC_KEY_PEM

  const devHotfixUrlRaw = options.isPackaged ? undefined : env['WZK_HOTFIX_URL']?.trim()
  const devLoopbackBase = devHotfixUrlRaw ? parseDevLoopbackUrl(devHotfixUrlRaw) : null

  const devHttpsSource = (() => {
    if (!devHotfixUrlRaw || devLoopbackBase) return null
    try {
      const u = new URL(devHotfixUrlRaw)
      if (u.protocol === 'https:') return { url: u.href.endsWith('/') ? u.href : `${u.href}/` }
    } catch {
      // 忽略无效开发地址
    }
    return null
  })()

  const effectiveFetcher: HotfixFetcher | undefined = options.fetcher ?? (devLoopbackBase ? createLoopbackFetcher(devLoopbackBase) : undefined)

  const readUpdateConfig = options.readUpdateConfigFile ?? (() => readOptionalFile(join(options.dir, 'update.json')))
  const readBakedConfig = options.readBakedUpdateConfig ?? (() => {
    if (!options.isPackaged) return null
    const resPath = typeof process.resourcesPath === 'string' ? process.resourcesPath : ''
    return resPath ? readOptionalFile(join(resPath, 'app-update.yml')) : null
  })

  const getSource = (): HotfixSource | null => {
    if (!options.isPackaged) {
      if (devLoopbackBase) return { url: LOCAL_VIRTUAL_BASE }
      if (devHttpsSource) return devHttpsSource
    }
    const resolved = resolveUpdateSource({
      env: options.isPackaged ? { ...env, WZK_UPDATE_URL: undefined } : env,
      readConfigFile: readUpdateConfig,
      readBakedConfig,
      readAdminIp: options.readAdminIp
    })
    if (!resolved) return null
    return resolved.headers ? { url: resolved.url, headers: resolved.headers } : { url: resolved.url }
  }

  const loadChannel = (): string => {
    try {
      if (!existsSync(channelFilePath)) return 'stable'
      const parsed = JSON.parse(readFileSync(channelFilePath, 'utf8')) as { channel?: unknown }
      return sanitizeChannel(parsed?.channel)
    } catch {
      return 'stable'
    }
  }

  const saveChannel = (next: string): void => {
    mkdirSync(hotfixDir, { recursive: true })
    const tmp = `${channelFilePath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify({ channel: next }, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, channelFilePath)
  }

  let channel = loadChannel()
  let checking = false
  let initialTimer: NodeJS.Timeout | undefined
  let repeatTimer: NodeJS.Timeout | undefined
  let disposed = false

  const rulesManager: RulesHotfixManager = createRulesHotfixManager({
    dir: options.dir,
    appVersion: options.appVersion,
    builtinRules: options.builtinRules,
    getSource,
    getChannel: () => channel,
    isLive: options.isLive,
    publicKeyPem,
    fetcher: effectiveFetcher,
    onRulesApplied: options.onRulesApplied,
    now: options.now
  })

  const uiManager: UiHotfixManager = createUiHotfixManager({
    dir: options.dir,
    appVersion: options.appVersion,
    builtinVersion: options.builtinUiVersion ?? options.appVersion,
    getSource,
    getChannel: () => channel,
    isLive: options.isLive,
    publicKeyPem,
    fetcher: effectiveFetcher,
    now: options.now,
    onLog: log
  })

  const getStatus = (): HotfixStatus => ({
    enabled: true,
    channel,
    sourceConfigured: getSource() !== null,
    rules: rulesManager.getStatus(),
    ui: uiManager.getStatus(),
    liveNow: options.isLive()
  })

  const init = (): void => {
    channel = loadChannel()
    rulesManager.loadInitialRules()
    leftover = rulesManager.getStatus().stagedVersion !== undefined
    uiManager.activateStagedOnBoot()

    const intervalMs = options.checkIntervalMs ?? (options.isPackaged ? DEFAULT_BG_CHECK_INTERVAL_MS : 0)
    if (options.isPackaged && intervalMs > 0 && !disposed) {
      const runSilentCheck = (): void => {
        if (disposed || !getSource()) return
        void check().catch(() => undefined)
      }
      initialTimer = setTimeout(runSilentCheck, INITIAL_BG_CHECK_DELAY_MS)
      initialTimer.unref()
      repeatTimer = setInterval(runSilentCheck, intervalMs)
      repeatTimer.unref()
    }
  }

  const check = async (manual = false): Promise<HotfixActionResult> => {
    if (checking) {
      return { ok: false, message: '正在检查热更新，请稍候', status: getStatus() }
    }
    if (!getSource()) {
      return { ok: false, message: '尚未配置热更新源地址', status: getStatus() }
    }
    checking = true
    try {
      const [rulesRes, uiRes] = await Promise.all([rulesManager.check(manual), uiManager.check()])
      if (rulesRes.changed) options.onRulesNote?.(`检查热更新：${rulesRes.message}`)
      if (uiRes.action === 'rollback' && !options.isLive()) {
        options.onUiReloadNeeded?.()
      }

      const rulesMissingOnly = !rulesRes.ok && isNotFoundError(rulesRes.message)
      const uiMissingOnly = !uiRes.ok && isNotFoundError(uiRes.message)

      if (rulesRes.ok && uiRes.ok) {
        return {
          ok: true,
          message: `规则：${rulesRes.message}；界面：${uiRes.message}`,
          status: getStatus()
        }
      }
      if (rulesRes.ok && uiMissingOnly) {
        return {
          ok: true,
          message: `规则：${rulesRes.message}；界面：暂无远端热更新清单`,
          status: getStatus()
        }
      }
      if (uiRes.ok && rulesMissingOnly) {
        return {
          ok: true,
          message: `规则：暂无远端热更新清单；界面：${uiRes.message}`,
          status: getStatus()
        }
      }
      if (rulesMissingOnly && uiMissingOnly) {
        return {
          ok: true,
          message: '远端尚未发布任何热更新清单，继续使用内置版',
          status: getStatus()
        }
      }

      const parts: string[] = []
      parts.push(`规则：${rulesRes.message}`)
      parts.push(`界面：${uiRes.message}`)
      return {
        ok: rulesRes.ok || uiRes.ok,
        message: parts.join('；'),
        status: getStatus()
      }
    } finally {
      checking = false
    }
  }

  const apply = (rawTarget: HotfixTarget = 'all'): HotfixActionResult => {
    const target = normalizeTarget(rawTarget)
    if (options.isLive()) {
      return {
        ok: false,
        message: '正在直播中，禁止应用热更新以免刷新页面或中断直播，请下播后再操作',
        status: getStatus()
      }
    }

    if (target === 'rules') {
      const r = rulesManager.apply()
      if (r.ok) options.onRulesNote?.(`运营点了应用热更新：${r.message}`)
      return { ok: r.ok, message: r.message, status: getStatus() }
    }
    if (target === 'ui') {
      const u = uiManager.apply()
      if (u.ok && u.applied) options.onUiReloadNeeded?.()
      return { ok: u.ok, message: u.message, status: getStatus() }
    }

    const appliedMessages: string[] = []
    const failureMessages: string[] = []
    const hasStagedRules = Boolean(rulesManager.getStatus().stagedVersion)
    if (hasStagedRules) {
      const r = rulesManager.apply()
      if (r.ok) {
        appliedMessages.push(r.message)
        options.onRulesNote?.(`运营点了应用热更新：${r.message}`)
      } else failureMessages.push(`规则：${r.message}`)
    }

    const uiAttempt = uiManager.apply()
    if (uiAttempt.ok && uiAttempt.applied) {
      appliedMessages.push(uiAttempt.message)
      options.onUiReloadNeeded?.()
    } else if (!hasStagedRules && !uiAttempt.ok) {
      failureMessages.push(uiAttempt.message)
    }

    if (appliedMessages.length > 0) {
      return {
        ok: true,
        message: appliedMessages.join('；'),
        status: getStatus()
      }
    }
    return {
      ok: false,
      message: failureMessages[0] ?? '当前没有待应用的暂存热更新',
      status: getStatus()
    }
  }

  const rollback = (rawTarget: HotfixTarget = 'all'): HotfixActionResult => {
    const target = normalizeTarget(rawTarget)
    if (target === 'rules') {
      const r = rulesManager.rollback()
      if (r.ok) options.onRulesNote?.(`运营点了回退：${r.message}`)
      return { ok: r.ok, message: r.message, status: getStatus() }
    }
    if (target === 'ui') {
      const u = uiManager.rollback()
      if (u.ok && !u.deferred) options.onUiReloadNeeded?.()
      return { ok: u.ok, message: u.message, status: getStatus() }
    }

    const live = options.isLive()
    if (live) {
      const u = uiManager.rollback()
      return {
        ok: false,
        message: `正在直播中，规则暂不立即回滚（请下播后再操作）；${u.message}`,
        status: getStatus()
      }
    }

    const r = rulesManager.rollback()
    if (r.ok) options.onRulesNote?.(`运营点了回退：${r.message}`)
    const u = uiManager.rollback()
    if (u.ok && !u.deferred) options.onUiReloadNeeded?.()
    return {
      ok: r.ok && u.ok,
      message: `${r.message}；${u.message}`,
      status: getStatus()
    }
  }

  const setChannel = (rawChannel: string): HotfixActionResult => {
    const trimmed = typeof rawChannel === 'string' ? rawChannel.trim() : ''
    if (!CHANNEL_INPUT_RE.test(trimmed)) {
      return {
        ok: false,
        message: '灰度分组名称无效：仅支持 1~32 位字母、数字、短横线或下划线，且需以字母或数字开头',
        status: getStatus()
      }
    }
    try {
      saveChannel(trimmed)
      channel = trimmed
      return {
        ok: true,
        message: `已切换灰度分组为 ${trimmed}`,
        status: getStatus()
      }
    } catch (err) {
      return {
        ok: false,
        message: `保存灰度分组失败：${err instanceof Error ? err.message : String(err)}`,
        status: getStatus()
      }
    }
  }

  const reportUiLoadFailure = (version: string, reason: string): { blacklisted: boolean } => {
    const res = uiManager.reportLoadFailure(version, reason)
    options.onAlert?.(`前端热更新 ${version} 加载异常（${reason}），已自动熔断拉黑并回退至内置界面`, 'ui')
    return { blacklisted: res.blacklisted }
  }

  /** 该看一眼有没有等着换的规则了，和为什么 */
  let due: '下播后' | '重开后' | undefined
  const noteState = (): void => {
    const live = options.isLive()
    if (live) due = '下播后'
    if (live || !due || options.isBusy?.()) return
    const why = due
    due = undefined
    if (rulesManager.getStatus().stagedVersion) options.onRulesNote?.(`${why}自动换百应规则：${rulesManager.apply().message}`)
  }

  /** 打开软件时就有一份等着换的 */
  let leftover = false
  let offAirTimer: NodeJS.Timeout | undefined
  const notePage = (offAir: boolean): void => {
    if (!offAir) {
      clearTimeout(offAirTimer)
      offAirTimer = undefined
      return
    }
    if (!leftover || disposed) return
    // 页面刚打开时读不到“直播中”，不能当成没在直播：和判断下播一样，连续这么久才算
    offAirTimer ??= setTimeout(() => {
      leftover = false
      due ??= '重开后'
      noteState()
    }, NOT_LIVE_GRACE_MS)
    offAirTimer.unref()
  }

  const dispose = (): void => {
    disposed = true
    if (initialTimer) clearTimeout(initialTimer)
    if (repeatTimer) clearInterval(repeatTimer)
    clearTimeout(offAirTimer)
    initialTimer = undefined
    repeatTimer = undefined
  }

  return {
    init,
    getActiveRules: () => rulesManager.getActiveRules(),
    resolveUiEntry: (name) => uiManager.resolveEntry(name),
    reportUiLoadFailure,
    markUiLoadHealthy: (version) => uiManager.markLoadHealthy(version),
    getStatus,
    check,
    apply,
    rollback,
    setChannel,
    noteState,
    notePage,
    getRulesTrial: () => rulesManager.getTrial(),
    rejectRules: (to, lost) => options.onAlert?.(rulesManager.reject(to, lost), 'rules'),
    dispose
  }
}
