import type { WzkBackupApi } from '../../main/backup/preloadApi'

declare global {
  interface Window {
    /** 云端备份的接口；预加载脚本没接上时没有 */
    wzkBackup?: WzkBackupApi
  }
}

export {}
