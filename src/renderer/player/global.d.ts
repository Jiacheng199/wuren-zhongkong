import type { WzkMediaApi, WzkPlayerApi } from '../../main/media/preloadApi'

declare global {
  interface Window {
    wzkMedia: WzkMediaApi
    wzkPlayer: WzkPlayerApi
  }
}

export {}
