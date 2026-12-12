/** 语音触发播放预留素材（P 路）。主进程入口只需要 app.ts 的 installMediaCues */
export { installMediaCues, type InstallMediaOptions, type MediaCues } from './app'
export { createMediaController, type MediaController, type MediaLogEntry } from './controller'
export { matchCue, normalizeCueText, triggerProblem } from './match'
export { checkSettings, sanitizeSettings } from './settings'
export * from './types'
