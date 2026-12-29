/** window.wzkPrompter 的实现（预加载脚本用，只依赖 ipcRenderer） */
import type { IpcRenderer, IpcRendererEvent } from 'electron'
import { PRODUCT_CARD_IPC } from '@shared/productCard'
import { PROMPTER_MESSAGE_IPC } from '@shared/prompterMessage'
import { PROMPTER_SCREEN_IPC, type PrompterScreenApi } from '@shared/prompterScreen'

export function createPrompterScreenApi(ipc: Pick<IpcRenderer, 'invoke' | 'on' | 'removeListener' | 'send'>): PrompterScreenApi {
  const on = <T>(channel: string, listener: (payload: T) => void): (() => void) => {
    const handler = (_e: IpcRendererEvent, payload: T): void => listener(payload)
    ipc.on(channel, handler)
    return () => void ipc.removeListener(channel, handler)
  }
  return {
    subscribe: () => ipc.invoke(PROMPTER_SCREEN_IPC.subscribe),
    onOrders: (l) => on(PROMPTER_SCREEN_IPC.orders, l),
    onComments: (l) => on(PROMPTER_SCREEN_IPC.comments, l),
    onObsStatus: (l) => on(PROMPTER_SCREEN_IPC.obsStatus, l),
    onObsFrame: (l) => on(PROMPTER_SCREEN_IPC.obsFrame, l),
    watchObs: (yes) => ipc.send(PROMPTER_SCREEN_IPC.obsWatch, yes),
    toggleFullScreen: () => ipc.send(PROMPTER_SCREEN_IPC.toggleFullScreen),
    listObsSources: () => ipc.invoke(PROMPTER_SCREEN_IPC.obsSources),
    messages: {
      get: () => ipc.invoke(PROMPTER_MESSAGE_IPC.get),
      onChange: (l) => on(PROMPTER_MESSAGE_IPC.changed, l),
      send: (input) => ipc.invoke(PROMPTER_MESSAGE_IPC.send, input),
      withdraw: (id) => ipc.invoke(PROMPTER_MESSAGE_IPC.withdraw, id),
      shown: (ids) => ipc.send(PROMPTER_MESSAGE_IPC.shown, ids)
    },
    productCard: {
      get: () => ipc.invoke(PRODUCT_CARD_IPC.get),
      onChange: (l) => on(PRODUCT_CARD_IPC.changed, l),
      show: () => ipc.invoke(PRODUCT_CARD_IPC.show),
      hide: () => ipc.invoke(PRODUCT_CARD_IPC.hide),
      shown: (id) => ipc.send(PRODUCT_CARD_IPC.shown, id)
    }
  }
}
