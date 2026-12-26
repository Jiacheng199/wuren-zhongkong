/**
 * 在线升级（M 路）。只在正式包里工作；没有升级地址就完全不检查。
 *
 * 集成会话在 src/main/index.ts 里这样接（app ready 之后）：
 *
 *   updater = startUpdater({ isLive: () => engine.getState().liveStartedAt !== undefined, parent: () => main?.window })
 *
 * 总是返回一个句柄（UpdaterHandle）：开发版或没有升级地址时 phase 是 disabled，并说明原因。
 * 规则见 controller.ts（CLAUDE.md 第 12 条）：检查和下载不分是否直播；直播中不自己弹提示框；不经运营点击不安装。
 * 运行日志同时写进 userData\updater.log（最近约 200 行）。
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, dialog, net, type BaseWindow } from 'electron'
import { CancellationToken, autoUpdater } from 'electron-updater'
import { isLanHttpUrl, parseBakedUrl, resolveUpdateSourceWithReason, type UpdateSource } from './config'
import { verifyLanUpdateManifest } from './signature'
import { parsePolicy, required, startupPolicy, validTarget, type Policy } from './policy'
import { updatePrompt } from './prompt'
import { describeUpdateError } from './errors'
import { createDisabledHandle, createUpdateController, type UpdaterBackend, type UpdaterHandle } from './controller'
import { createUpdaterLog } from './logFile'

export type { UpdateStatus, UpdaterHandle, UpdateInfoView } from './controller'

export interface StartUpdaterOptions {
  /** 现在是不是在直播（引擎状态里有 liveStartedAt） */
  isLive: () => boolean
  /** 提示框挂在哪个窗口上；不给就是独立的提示框 */
  parent?: () => BaseWindow | undefined
  /** 当前已配对的 Mac mini 管理后台内网 IP（用于自动接入局域网签名升级源） */
  readAdminIp?: () => string | null | undefined
  /** 另外再打一份日志到哪（默认打到控制台） */
  log?: (message: string) => void
}

function readOptional(file: string): string | null {
  try {
    return readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

export function startUpdater(options: StartUpdaterOptions): UpdaterHandle {
  if (!app.isPackaged) return createDisabledHandle('开发版不在线升级')

  let secrets: string[] = []
  const logPath = join(app.getPath('userData'), 'updater.log')
  const echo = options.log ?? ((line: string) => console.log('[updater]', line))
  const log = createUpdaterLog({
    fs: { read: () => readOptional(logPath), write: (text) => writeFileSync(logPath, text, 'utf8') },
    secrets: () => secrets,
    echo
  })
  log(`—— 启动，现在的版本 ${app.getVersion()}`)

  const resolved = resolveUpdateSourceWithReason({
    env: process.env,
    readConfigFile: () => readOptional(join(app.getPath('userData'), 'update.json')),
    // electron-builder 把打包时的 UPDATE_BASE_URL 写进这里（没配时是占位地址，当作没有）
    readBakedConfig: () => readOptional(join(process.resourcesPath, 'app-update.yml')),
    readAdminIp: options.readAdminIp,
    warn: log
  })
  if (!('source' in resolved)) {
    log(`不在线升级：${resolved.reason}`)
    return createDisabledHandle(resolved.reason)
  }
  const source = resolved.source
  secrets = Object.values(source.headers ?? {})
  const backend = configureBackend(source, log)
  return startController(options, source, backend, log)
}

function configureBackend(source: UpdateSource, log: (line: string) => void) {
  autoUpdater.autoDownload = false
  // 不在退出时偷偷安装：只有运营点了“现在安装”才装（防止直播中误关软件、重开时卡在安装）
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.allowDowngrade = false
  autoUpdater.allowPrerelease = false
  // 不用网页安装包，关掉 electron-updater 每次下载都打的提醒
  autoUpdater.disableWebInstaller = true
  autoUpdater.logger = { info: (m) => log(String(m)), warn: (m) => log(`[警告] ${String(m)}`), error: (m) => log(`[错误] ${String(m)}`) }
  // 一定要有 error 监听：electron-updater 出错时会 emit('error')
  autoUpdater.on('error', (err) => log(`[错误] ${(err as Error)?.message ?? String(err)}`))
  let lastPct = -1
  autoUpdater.on('download-progress', (p) => {
    const pct = Math.floor((p.percent ?? 0) / 25) * 25
    if (pct !== lastPct) {
      lastPct = pct
      log(`下载进度 ${pct}%`)
    }
  })
  autoUpdater.setFeedURL({ provider: 'generic', url: source.url })
  if (source.headers) autoUpdater.requestHeaders = source.headers

  const requireLanSignature = isLanHttpUrl(source.url)
  const fetchLanText = async (url: string, headers?: Record<string, string>, maxBytes = 64 * 1024): Promise<string> => {
    const res = await net.fetch(url, {
      method: 'GET',
      headers,
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(10_000)
    })
    if (!res.ok) {
      throw Object.assign(new Error(`${res.status} 无法读取局域网升级文件`), { statusCode: res.status })
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw Object.assign(new Error('局域网升级清单体积超过安全上限'), { code: 'ERR_UPDATER_INVALID_SIGNATURE' })
    }
    return buf.toString('utf8')
  }

  return {
    async check() {
      let signedManifest: { version: string; file: string; sha512: string } | undefined
      if (requireLanSignature) {
        signedManifest = await verifyLanUpdateManifest({
          sourceUrl: source.url,
          headers: source.headers,
          fetchText: fetchLanText
        })
        log(`局域网升级清单 Ed25519 验签通过：${signedManifest.version}`)
      }
      const result = await autoUpdater.checkForUpdates()
      // 返回 null 只有一种情况：electron-updater 认为这不是安装版（不该发生）；别当成“已经最新”
      if (!result) throw Object.assign(new Error('升级模块没有在工作'), { code: 'ERR_UPDATER_INACTIVE' })
      if (requireLanSignature && signedManifest) {
        const fileSha = result.updateInfo.files?.[0]?.sha512
        if (result.updateInfo.version !== signedManifest.version || (fileSha && fileSha !== signedManifest.sha512)) {
          throw Object.assign(new Error('局域网升级清单与验签结果不一致'), { code: 'ERR_UPDATER_INVALID_SIGNATURE' })
        }
      }
      log(`升级清单里的版本 ${result.updateInfo.version}，现在 ${app.getVersion()}`)
      return result.isUpdateAvailable ? result.updateInfo : null
    },
    async download(signal) {
      const token = new CancellationToken()
      signal.addEventListener('abort', () => token.cancel(), { once: true })
      lastPct = -1
      await autoUpdater.downloadUpdate(token)
    },
    install() {
      // 静默安装（装到原来的目录），装完自动重新打开
      autoUpdater.quitAndInstall(true, true)
    }
  } satisfies UpdaterBackend
}

/** 只在安装版冷启动调用一次。调试地址不能下发、替换或撤销正式门槛。 */
export async function blockForImportantUpdate(): Promise<boolean> {
  const current = app.getVersion()
  const file = join(app.getPath('userData'), 'important-update.json')
  let cached: Policy | undefined
  let url: string | null = null
  try {
    cached = parsePolicy(readOptional(file) ?? '')
  } catch {
    console.warn('[updater] 无法读取重要更新缓存')
  }
  try {
    const parsedBaked = parseBakedUrl(readOptional(join(process.resourcesPath, 'app-update.yml')) ?? '')
    // 重要更新门槛仅信任 HTTPS 内置源，避免明文源触发强制弹窗
    url = parsedBaked && !isLanHttpUrl(parsedBaked) ? parsedBaked : null
  } catch {
    console.warn('[updater] 无法读取内置升级地址')
  }
  const refresh = async () => {
    if (!url) return cached
    const signal = AbortSignal.timeout(4000)
    const policy = await startupPolicy(current, cached, async (name, method) => {
      const res = await net.fetch(url + name, { method, signal, cache: 'no-store', redirect: 'error', credentials: 'omit' })
      if (!res.ok) throw new Error('无法读取升级信息')
      if (method === 'HEAD' && !(Number(res.headers.get('content-length')) > 0)) throw new Error('安装包不可用')
      return res.text()
    })
    if (policy && policy !== cached) {
      cached = policy
      try {
        writeFileSync(file + '.tmp', JSON.stringify(policy), 'utf8')
        renameSync(file + '.tmp', file)
      } catch {
        console.warn('[updater] 无法保存重要更新缓存')
      }
    }
    return policy
  }
  const initial = await refresh()
  if (!required(current, initial)) return false
  const prompt = await updatePrompt(current, initial.minimum)
  const backend = url ? configureBackend({ url, from: 'baked' }, () => {}) : null
  const abort = new AbortController()
  prompt.win.once('closed', () => abort.abort())
  let error = ''
  while (!abort.signal.aborted) {
    try {
      await prompt.wait(error)
    } catch {
      app.quit()
      return true
    }
    let stage: 'check' | 'download' | 'install' = 'check'
    try {
      prompt.status('正在检查更新…')
      const policy = await refresh()
      if (abort.signal.aborted) break
      if (!required(current, policy)) {
        app.relaunch()
        app.quit()
        return true
      }
      const info = backend && await backend.check()
      const target = info?.files[0]
      if (!backend || !info || !target || info.files.length !== 1 || !validTarget(policy, info.version, target.url, target.sha512)) {
        error = '没有找到符合要求的安装包，请稍后重试。'
        continue
      }
      if (abort.signal.aborted) break
      stage = 'download'
      prompt.status('正在下载并校验 ' + info.version + '…')
      await backend.download(abort.signal)
      if (abort.signal.aborted) break
      stage = 'install'
      prompt.status('正在安装，完成后将自动重新打开软件。')
      // quitAndInstall 没有返回值，启动安装器失败时通过 error 事件通知。
      await new Promise<void>((resolve, reject) => {
        const fail = () => reject(new Error('安装器启动失败'))
        autoUpdater.once('error', fail)
        abort.signal.addEventListener('abort', () => { autoUpdater.off('error', fail); resolve() }, { once: true })
        backend.install()
      })
    } catch (err) {
      error = stage === 'install' ? '安装未能启动，请重试。' : describeUpdateError(err, stage)
    }
  }
  return true
}

function startController(options: StartUpdaterOptions, source: UpdateSource, backend: UpdaterBackend, log: (line: string) => void): UpdaterHandle {
  const controller = createUpdateController({
    backend,
    isLive: options.isLive,
    log,
    async prompt(version, signal) {
      const parent = options.parent?.()
      const box = {
        type: 'info' as const,
        title: '无人中控台有新版本',
        message: `新版本 ${version} 已经下载好了。`,
        detail: '安装需要关掉软件，大约半分钟后自动重新打开。重新打开后是“已暂停”状态，内置浏览器的登录不受影响。\n\n直播中不要点“现在安装”。',
        buttons: ['现在安装', '以后再说'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        signal
      }
      const { response } = parent && !parent.isDestroyed() ? await dialog.showMessageBox(parent, box) : await dialog.showMessageBox(box)
      return response === 0 ? 'install' : 'later'
    }
  })
  controller.start()
  log(`升级地址（来自 ${source.from}）：${source.url}`)
  return {
    getInfo: () => controller.getInfo(),
    checkNow: () => controller.checkNow(),
    installNow: () => controller.installNow()
  }
}
