/**
 * 稳定性兜底（K 路）：断网暂停、异常退出后保持暂停、崩溃后重启 / 重新加载、改价未恢复检查、单实例、直播中防休眠。
 * 主进程入口只需要 bootStability 和 installStability 两个函数。
 */
export { bootStability, installStability, createElectronPlatform, type BootStabilityOptions, type InstallOptions, type StabilityBoot } from './electron'
export { installStabilityCore, type InstallStabilityOptions, type MainWindowLike, type StabilityHandle, type StabilityPlatform } from './install'
export { findUnrestoredFlash, formatUnrestoredFlash, type UnrestoredFlash } from './flashCheck'
