/**
 * 界面里用的 window.wzkBackup。这里不引用 electron 的运行时代码，只要一个 ipcRenderer 形状的东西；
 * 集成会话在 src/preload/console.ts 里加一行就行：
 *   contextBridge.exposeInMainWorld('wzkBackup', createBackupApi(ipcRenderer))
 */
import { BACKUP_IPC, type BackupSettingsInput, type BackupSettingsStatus, type BackupStatus, type BackupTestResult } from './types'

export interface IpcRendererLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): unknown
  removeListener(channel: string, listener: (event: unknown, ...args: unknown[]) => void): unknown
}

export interface WzkBackupApi {
  /** 设置（密钥只知道填没填） */
  getSettings(): Promise<BackupSettingsStatus>
  /** 保存，改了马上生效。不合法时 reject，错误信息是给运营看的一句话 */
  setSettings(input: BackupSettingsInput): Promise<BackupSettingsStatus>
  /** 用已保存的设置往桶里写一行，看通不通、位置是不是私有的 */
  testUpload(): Promise<BackupTestResult>
  getStatus(): Promise<BackupStatus>
  /** 订阅备份状态：先回一次现在的，之后变了就回调。返回取消订阅的函数 */
  onStatus(listener: (status: BackupStatus) => void): () => void
}

export function createBackupApi(ipc: IpcRendererLike): WzkBackupApi {
  return {
    getSettings: () => ipc.invoke(BACKUP_IPC.getSettings) as Promise<BackupSettingsStatus>,
    setSettings: (input) => ipc.invoke(BACKUP_IPC.setSettings, input) as Promise<BackupSettingsStatus>,
    testUpload: () => ipc.invoke(BACKUP_IPC.test) as Promise<BackupTestResult>,
    getStatus: () => ipc.invoke(BACKUP_IPC.getStatus) as Promise<BackupStatus>,
    onStatus(listener) {
      const handler = (_e: unknown, payload: unknown): void => listener(payload as BackupStatus)
      ipc.on(BACKUP_IPC.statusChanged, handler)
      void (ipc.invoke(BACKUP_IPC.getStatus) as Promise<BackupStatus>).then(listener, () => undefined)
      return () => void ipc.removeListener(BACKUP_IPC.statusChanged, handler)
    }
  }
}
