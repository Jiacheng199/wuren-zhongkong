/**
 * 云端备份（R 路）。不依赖 Electron 的部分从这里导出；接 Electron 的那一层在 ./electron（installCloudBackup）。
 * 界面用的 window.wzkBackup 在 ./preloadApi；设置面板和状态小组件在 src/renderer/backup-config/。
 */
export { createCloudBackup, localTime, type BackupErrorInput, type CloudBackup, type CloudBackupOptions } from './backup'
export { createBackupSettingsStore, DEFAULT_PREFIX, type BackupSettingsStore } from './settings'
export { createOssClient, parseEndpoint, signV4, type FetchLike, type OssClient, type OssCredentials } from './oss'
export { registerBackupIpc } from './ipc'
export { createBackupApi, type WzkBackupApi } from './preloadApi'
export { BACKUP_IPC, type BackupPhase, type BackupSettingsInput, type BackupSettingsStatus, type BackupStatus, type BackupTestResult } from './types'
