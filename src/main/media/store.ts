/**
 * 素材配置的读写：用户数据目录下的 media-cues.json，自己读、自己校验。
 * 以后并进 SessionConfig 时，字段原样搬过去（见交接说明）。
 *
 * 保存流程（save）：
 * 1. 整理（sanitizeSettings）、校验（checkSettings）。有错就不保存，原样返回错误。
 * 2. 文字合成的条目：指纹（模型 + 音色 + 文字）变了、或者合成的文件不在了，就重新合成一次，存成 media 里的 mp3。
 *    合成失败不挡保存：这条照常保存，但没有音频文件，播放时会提示“还没合成”，下次保存再试；返回一条提醒。
 *    没有密钥时同样处理，提醒里写明原因。
 * 3. 写文件（先写临时文件再改名，断电不会留下半截 JSON），清理没人用的素材文件。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { MediaFiles } from './files'
import { checkSettings, sanitizeSettings } from './settings'
import { ttsKey, type TtsEnvConfig } from './tts'
import { defaultMediaSettings, type CueIssue, type MediaCueSettings, type SaveResult } from './types'

export const SETTINGS_FILE = 'media-cues.json'

export type Synthesize = (text: string, voice: string) => Promise<Uint8Array>

export interface MediaStoreOptions {
  /** 用户数据目录 */
  dir: string
  files: MediaFiles
  tts: () => TtsEnvConfig
  synthesize: Synthesize
}

export interface MediaStore {
  get(): MediaCueSettings
  save(raw: unknown): Promise<SaveResult>
  subscribe(listener: (settings: MediaCueSettings) => void): () => void
}

export function createMediaStore(options: MediaStoreOptions): MediaStore {
  const path = join(options.dir, SETTINGS_FILE)
  const listeners = new Set<(s: MediaCueSettings) => void>()

  const load = (): MediaCueSettings => {
    if (!existsSync(path)) return defaultMediaSettings()
    try {
      return sanitizeSettings(JSON.parse(readFileSync(path, 'utf8')))
    } catch (e) {
      console.warn('[media] 素材配置读不了，用默认配置:', e instanceof Error ? e.message : e)
      return defaultMediaSettings()
    }
  }
  let current = load()
  let saving: Promise<unknown> = Promise.resolve()

  const write = (s: MediaCueSettings): void => {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp`
    writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf8')
    renameSync(tmp, path)
  }

  const doSave = async (raw: unknown): Promise<SaveResult> => {
    const next = sanitizeSettings(raw)
    const { errors, warnings } = checkSettings(next)
    if (errors.length) return { ok: false, settings: next, errors, warnings }
    const extra: CueIssue[] = []
    const tts = options.tts()
    for (const cue of next.cues) {
      const s = cue.source
      // OBS 切场景的条目不用合成（素材在 OBS 里）
      if (s.type !== 'tts' || cue.playMode === 'obs') continue
      const key = ttsKey(tts.model, s.voice, s.text)
      if (s.key === key && s.file && options.files.resolve(s.file)) continue
      delete s.file
      delete s.key
      // 同样的文字和音色以前合成过（文件按指纹起名），直接用
      const name = `tts-${key}.mp3`
      if (options.files.resolve(name)) {
        s.file = name
        s.key = key
        continue
      }
      if (!tts.available) {
        extra.push({ cueId: cue.id, message: `${cue.name}：${tts.reason ?? '文字合成不可用'}` })
        continue
      }
      try {
        const audio = await options.synthesize(s.text, s.voice)
        s.file = options.files.write(name, audio)
        s.key = key
      } catch (e) {
        extra.push({ cueId: cue.id, message: `${cue.name}：文字没合成成功（${e instanceof Error ? e.message : String(e)}），这条暂时播不了，检查网络后再点一次保存` })
      }
    }
    write(next)
    current = next
    try {
      options.files.cleanup(next)
    } catch {
      // 清理失败不影响保存
    }
    for (const l of listeners) {
      try {
        l(next)
      } catch (e) {
        console.error('[media] 配置监听出错:', e)
      }
    }
    return { ok: true, settings: next, errors: [], warnings: [...warnings, ...extra] }
  }

  return {
    get: () => current,
    save(raw) {
      // 一次只保存一份，后来的排在后面（合成要几百毫秒，运营可能连点保存）
      const run = saving.then(() => doSave(raw))
      saving = run.catch(() => undefined)
      return run
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}
