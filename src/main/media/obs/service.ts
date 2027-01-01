/**
 * 一个 OBS（一个连接对象 + 一份设置 + 切场景）打包在一起，给 app.ts 用。
 * 以后多个直播间各连一个 OBS：每个直播间建一个 service，各自的设置和密码（密码按 id 存）。
 *
 * - 连上后读一次场景列表（界面里选场景用），场景列表变了（SceneListChanged）再读；节目场景变了跟着更新。
 * - 连接从“已连上”变成别的（断线、OBS 退出）时，正在用 OBS 播的那条报“中途停止”并告警。
 * - 测试连接：用当前填的地址（可以是还没保存的）和已存的密码另开一个临时连接，读版本和场景列表后断开。
 */
import type { Timers } from '../controller'
import { realTimers } from '../controller'
import type { ObsSettings, ObsStatusView, ObsTestResult, PlayCommand, PlayerReport } from '../types'
import { createObsConnection, withoutRetry, type ObsConnection, type ObsSocketFactory, type ObsStatus } from './connection'
import type { ObsSecretStore } from './secret'
import { createObsSwitcher, type ObsSwitchLog, type ObsSwitcher, type ObsSwitcherOptions } from './switcher'

export interface ObsServiceOptions {
  /** 这个连接用哪份设置（以后每个直播间一份） */
  getSettings(): ObsSettings
  secret: ObsSecretStore
  /** 密码按这个 id 存，默认 'default' */
  id?: string
  socketFactory?: ObsSocketFactory
  mediaPins?: ObsSwitcherOptions['mediaPins']
  timers?: Timers
  onChange?(): void
  onReport(report: PlayerReport): void
  onSwitchLog?(entry: ObsSwitchLog): void
  onAlert?(message: string): void
  /** 见 switcher：上面那条告警可以收掉了 */
  onAlertSettled?(): void
}

export interface ObsService {
  readonly connection: ObsConnection
  readonly switcher: ObsSwitcher
  start(): void
  /** 设置（开关、地址）或密码改了 */
  restart(): void
  stop(): void
  view(): ObsStatusView
  /** 填 / 清空密码（空字符串清空）。不合法时抛出给运营看的话 */
  setPassword(password: string): void
  test(url?: string): Promise<ObsTestResult>
  play(command: PlayCommand): void
  stopPlay(playId?: string): void
}

interface SceneList {
  currentProgramSceneName?: string
  scenes?: Array<{ sceneName?: string; sceneIndex?: number }>
}

/** OBS 给的场景列表是倒序的（sceneIndex 大的在界面最上面），按 OBS 界面里的顺序排 */
export function sceneNames(list: SceneList): string[] {
  return [...(list.scenes ?? [])]
    .filter((s): s is { sceneName: string; sceneIndex?: number } => typeof s.sceneName === 'string')
    .sort((a, b) => (b.sceneIndex ?? 0) - (a.sceneIndex ?? 0))
    .map((s) => s.sceneName)
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export function createObsService(options: ObsServiceOptions): ObsService {
  const id = options.id ?? 'default'
  const timers = options.timers ?? realTimers
  let scenes: string[] | undefined
  let currentScene: string | undefined
  let hasPassword: boolean | undefined
  let lastState: ObsStatus['state'] = 'off'

  const changed = (): void => {
    try {
      options.onChange?.()
    } catch (e) {
      console.error('[obs] 通知出错:', errText(e))
    }
  }

  const refreshScenes = (): void => {
    connection
      .request<SceneList>('GetSceneList')
      .then((r) => {
        scenes = sceneNames(r)
        currentScene = r.currentProgramSceneName
        changed()
      })
      .catch(() => undefined)
  }

  const connection = createObsConnection({
    getSettings: options.getSettings,
    getPassword: () => options.secret.get(id),
    ...(options.socketFactory ? { socketFactory: options.socketFactory } : {}),
    timers,
    onStatus: (s) => {
      if (lastState === 'connected' && s.state !== 'connected') {
        scenes = undefined
        currentScene = undefined
        switcher.connectionLost()
      }
      lastState = s.state
      changed()
    }
  })
  const switcher = createObsSwitcher({
    connection,
    timers,
    mediaPins: options.mediaPins,
    onReport: options.onReport,
    ...(options.onSwitchLog ? { onSwitchLog: options.onSwitchLog } : {}),
    ...(options.onAlert ? { onAlert: options.onAlert } : {}),
    ...(options.onAlertSettled ? { onAlertSettled: options.onAlertSettled } : {})
  })
  connection.onConnected(refreshScenes)
  connection.onEvent((type, data) => {
    if (type === 'SceneListChanged') refreshScenes()
    else if (type === 'CurrentProgramSceneChanged' && typeof data['sceneName'] === 'string') {
      currentScene = data['sceneName']
      changed()
    }
  })

  return {
    connection,
    switcher,
    start: () => connection.start(),
    restart: () => connection.restart(),
    stop() {
      switcher.dispose()
      connection.stop()
    },
    view() {
      const s = connection.status()
      if (hasPassword === undefined) hasPassword = options.secret.has(id)
      const settings = options.getSettings()
      return {
        enabled: settings.enabled,
        state: s.state,
        url: settings.url,
        ...(s.message ? { message: s.message } : {}),
        ...(s.obsVersion ? { obsVersion: s.obsVersion } : {}),
        ...(s.wsVersion ? { wsVersion: s.wsVersion } : {}),
        hasPassword,
        canStorePassword: options.secret.canStore(),
        ...(scenes ? { scenes } : {}),
        ...(currentScene ? { currentScene } : {})
      }
    },
    setPassword(password) {
      options.secret.set(password, id)
      hasPassword = options.secret.has(id)
      connection.restart()
      changed()
    },
    async test(url) {
      const target = url?.trim() || options.getSettings().url
      let settle: ((s: ObsStatus) => void) | undefined
      const temp = createObsConnection({
        getSettings: () => ({ enabled: true, url: target }),
        getPassword: () => options.secret.get(id),
        ...(options.socketFactory ? { socketFactory: options.socketFactory } : {}),
        timers,
        // 测试只连一次：第一次失败就算结果，不重连
        reconnectBaseMs: 60_000,
        onStatus: (s) => {
          if (s.state === 'connected' || s.state === 'authFailed' || s.state === 'reconnecting') settle?.(s)
        }
      })
      try {
        const result = await new Promise<ObsStatus>((resolve) => {
          const timer = timers.setTimeout(() => settle?.({ state: 'reconnecting', url: target, message: `连 OBS 超过 6 秒没连上（${target}）` }), 6000)
          settle = (s) => {
            settle = undefined
            timers.clearTimeout(timer)
            resolve(s)
          }
          temp.start()
        })
        if (result.state !== 'connected') return { ok: false, message: withoutRetry(result.message ?? '没连上') }
        const version = await temp.request<{ obsVersion?: string; obsWebSocketVersion?: string }>('GetVersion').catch(() => ({}) as { obsVersion?: string; obsWebSocketVersion?: string })
        const list = await temp.request<SceneList>('GetSceneList')
        const names = sceneNames(list)
        return {
          ok: true,
          message: `连上了，读到 ${names.length} 个场景`,
          ...(version.obsVersion ? { obsVersion: version.obsVersion } : {}),
          ...(version.obsWebSocketVersion ? { wsVersion: version.obsWebSocketVersion } : {}),
          scenes: names,
          ...(list.currentProgramSceneName ? { currentScene: list.currentProgramSceneName } : {})
        }
      } catch (e) {
        return { ok: false, message: `连上了但读不到场景列表：${errText(e)}` }
      } finally {
        temp.stop()
      }
    },
    play: (command) => switcher.play(command),
    stopPlay: (playId) => switcher.stop(playId)
  }
}
