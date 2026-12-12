import type { WzkMediaApi } from '../../main/media/preloadApi'

declare global {
  interface Window {
    wzkMedia: WzkMediaApi
  }
}

export {}
