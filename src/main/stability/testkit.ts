/** 测试用的假平台（代替 electron）。只给本目录的测试用。 */
import type { CrashedPage, RenderGoneDetails } from './crash'
import type { MainWindowLike, StabilityPlatform } from './install'

export interface FakePlatform {
  platform: StabilityPlatform
  setOnline(online: boolean): void
  /** 模拟 app ready */
  ready(): Promise<void>
  /** 当前有几个“防休眠”没放开 */
  blockers(): number
  steps: string[]
  errors: string[]
  emitUncaught(error: unknown): void
  emitRejection(reason: unknown): void
  emitRenderGone(page: CrashedPage, details: RenderGoneDetails): void
  emitWillQuit(): void
}

export function createFakePlatform(): FakePlatform {
  let online = true
  let blockers = 0
  let resolveReady: () => void = () => {}
  const whenReady = new Promise<void>((resolve) => {
    resolveReady = resolve
  })
  const steps: string[] = []
  const errors: string[] = []
  const handlers: {
    uncaught?: (error: unknown) => void
    rejection?: (reason: unknown) => void
    renderGone?: (page: CrashedPage, details: RenderGoneDetails) => void
    willQuit?: () => void
  } = {}

  return {
    platform: {
      whenReady: () => whenReady,
      isOnline: () => online,
      preventSleep() {
        blockers++
        let released = false
        return () => {
          if (released) return
          released = true
          blockers--
        }
      },
      relaunch: () => void steps.push('relaunch'),
      exit: (code) => void steps.push(`exit:${code}`),
      showError: (_title, message) => {
        steps.push('dialog')
        errors.push(message)
      },
      onUncaughtException: (h) => void (handlers.uncaught = h),
      onUnhandledRejection: (h) => void (handlers.rejection = h),
      onRenderGone: (h) => void (handlers.renderGone = h),
      onChildGone: () => {},
      onWillQuit: (h) => void (handlers.willQuit = h)
    },
    setOnline: (v) => void (online = v),
    async ready() {
      resolveReady()
      await whenReady
      // 让 install 里挂在 whenReady 后面的那一步跑完
      await Promise.resolve()
    },
    blockers: () => blockers,
    steps,
    errors,
    emitUncaught: (error) => handlers.uncaught?.(error),
    emitRejection: (reason) => handlers.rejection?.(reason),
    emitRenderGone: (page, details) => handlers.renderGone?.(page, details),
    emitWillQuit: () => handlers.willQuit?.()
  }
}

export function fakeMainWindow(): MainWindowLike {
  return {
    window: { isDestroyed: () => false, isMinimized: () => false, restore: () => {}, show: () => {}, focus: () => {} },
    page: { webContents: { id: 1 } },
    console: { webContents: { id: 2 } }
  }
}

export function fakePage(id: number): CrashedPage & { reloads: number } {
  const page = { id, reloads: 0, isDestroyed: () => false, reload: () => void page.reloads++ }
  return page
}
