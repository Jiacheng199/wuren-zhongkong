import type { WzkFeedbackApi } from '@shared/feedback'

declare global {
  interface Window {
    /** 反馈的接口；预加载脚本没接上时没有 */
    wzkFeedback?: WzkFeedbackApi
  }
}

export {}
