/**
 * 只允许开一个实例：避免两个软件同时操作同一个直播间。不 import electron，app 由调用方传进来。
 * 第二次打开时，新开的那个直接退出，已经开着的那个把窗口带到前面。
 */

export interface SingleInstanceApp {
  requestSingleInstanceLock(): boolean
  on(event: 'second-instance', listener: () => void): unknown
}

export interface FocusableWindow {
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
}

export function bringToFront(window: FocusableWindow | undefined): void {
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

/**
 * 返回 true：本实例是唯一的，可以继续启动。
 * 返回 false：已经有一个在运行了，调用方应当立刻 app.quit()，并且不要再做任何初始化（不写日志、不建引擎）。
 */
export function acquireSingleInstance(app: SingleInstanceApp, getWindow: () => FocusableWindow | undefined): boolean {
  if (!app.requestSingleInstanceLock()) return false
  app.on('second-instance', () => {
    try {
      bringToFront(getWindow())
    } catch {
      // 窗口正在关闭之类的情况，忽略
    }
  })
  return true
}
