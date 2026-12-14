/** 云端备份和界面之间的通道。密钥只进不出：getSettings 返回的东西里没有密钥原文 */
import type { CloudBackup } from './backup'
import type { BackupSettingsStore } from './settings'
import { BACKUP_IPC, type BackupSettingsInput } from './types'

export interface IpcMainLike {
  handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void
}

export interface RegisterBackupIpcOptions {
  ipcMain: IpcMainLike
  settings: BackupSettingsStore
  backup: CloudBackup
  /** 开关打开、关闭时留一条记录（可追溯） */
  onSwitch?: (enabled: boolean) => void
}

/** 只认这几项，别的字段一概不收 */
export function readSettingsInput(input: unknown): BackupSettingsInput {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const out: BackupSettingsInput = {}
  if (typeof raw['enabled'] === 'boolean') out.enabled = raw['enabled']
  for (const k of ['endpoint', 'bucket', 'prefix', 'deviceName', 'accessKeyId', 'accessKeySecret'] as const) {
    const v = raw[k]
    if (typeof v === 'string') out[k] = v
  }
  return out
}

export function registerBackupIpc(options: RegisterBackupIpcOptions): void {
  const { ipcMain, settings, backup } = options
  ipcMain.handle(BACKUP_IPC.getSettings, () => settings.getStatus())
  ipcMain.handle(BACKUP_IPC.setSettings, (_e, input) => {
    const before = settings.getStatus().enabled
    // 不合法时抛出一句给运营看的话（不含密钥），界面直接显示
    const status = settings.set(readSettingsInput(input))
    if (status.enabled !== before) {
      try {
        options.onSwitch?.(status.enabled)
      } catch {
        // 留痕失败不影响保存
      }
    }
    backup.settingsChanged()
    return status
  })
  ipcMain.handle(BACKUP_IPC.test, () => backup.testUpload())
  ipcMain.handle(BACKUP_IPC.getStatus, () => backup.getStatus())
}
