/** 界面里用的 window.wzkFeedback（src/preload/console.ts 暴露） */
import { FEEDBACK_IPC as C, type FeedbackRecord, type WzkFeedbackApi } from '@shared/feedback'
import type { IpcRendererLike } from '../backup/preloadApi'

export function createFeedbackApi(ipc: IpcRendererLike): WzkFeedbackApi {
  const call = <T>(channel: string, ...args: unknown[]): Promise<T> => ipc.invoke(channel, ...args) as Promise<T>
  return {
    preview: (happenedAt) => call(C.preview, happenedAt),
    pickImages: () => call(C.pickImages),
    pasteImage: () => call(C.pasteImage),
    removeImage: (id) => call(C.removeImage, id),
    submit: (input) => call(C.submit, input),
    list: () => call(C.list),
    retry: (id) => call(C.retry, id),
    text: (id) => call(C.text, id),
    exportTo: (id) => call(C.export, id),
    onChange(listener) {
      const handler = (_e: unknown, payload: unknown): void => listener(payload as FeedbackRecord[])
      ipc.on(C.changed, handler)
      return () => void ipc.removeListener(C.changed, handler)
    },
    getSettings: () => call(C.getSettings),
    setWebhook: (url) => call(C.setWebhook, url),
    testWebhook: () => call(C.testWebhook)
  }
}
