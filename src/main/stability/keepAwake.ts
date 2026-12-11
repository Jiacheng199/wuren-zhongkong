/**
 * 直播中防休眠：开播期间不让系统熄屏、休眠、挂起程序；下播后放开。
 * 不 import electron：preventSleep 由调用方传进来（powerSaveBlocker.start('prevent-display-sleep')），返回“放开”的函数。
 */

export interface KeepAwake {
  /** 告诉它现在是不是在直播；状态没变就什么都不做 */
  setLive(live: boolean): void
  isActive(): boolean
  dispose(): void
}

export function createKeepAwake(preventSleep: () => () => void): KeepAwake {
  let release: (() => void) | undefined
  const stop = (): void => {
    const fn = release
    release = undefined
    try {
      fn?.()
    } catch {
      // 放开失败不影响别的
    }
  }
  return {
    setLive(live) {
      if (live && !release) {
        try {
          release = preventSleep()
        } catch {
          // 系统不让拦休眠：不影响直播，下次状态变化再试
        }
      } else if (!live && release) {
        stop()
      }
    },
    isActive: () => release !== undefined,
    dispose: stop
  }
}
