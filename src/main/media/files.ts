/**
 * 素材文件管理：运营选的文件复制一份到用户数据目录的 media 文件夹，配置里只存文件名。
 * 路径一律用 node:path 拼（以 Windows 为准）。
 *
 * - 只认 mp3 / wav / m4a（音频）和 mp4 / webm（视频），按扩展名判断；格式真不支持时播放窗口会报错并告警。
 * - 大小上限：音频 20 MB、视频 200 MB（types.ts 的 CUE_LIMITS）。
 * - 复制后的文件名：<种类>-<时间>-<随机>.<扩展名>，不用原文件名（原文件名只用来显示），避免中文、空格、重名的麻烦。
 * - 合成的音频叫 tts-<指纹>.mp3，试听的叫 preview-<指纹>.mp3。
 * - 保存配置后，没被任何条目用到的素材文件删掉（试听文件只留最近的 20 个）。只删这个文件夹里、我们自己起名的文件。
 */
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { isSafeFileName } from './settings'
import { AUDIO_EXTS, CUE_LIMITS, VIDEO_EXTS, type ImportResult, type MediaCueSettings } from './types'

export const MEDIA_DIR_NAME = 'media'
const OWN_FILE = /^(audio|video|tts|preview)-[\w-]+\.(mp3|wav|m4a|mp4|webm)$/

export function kindOfFile(name: string): 'audio' | 'video' | null {
  const ext = extname(name).toLowerCase()
  if ((AUDIO_EXTS as readonly string[]).includes(ext)) return 'audio'
  if ((VIDEO_EXTS as readonly string[]).includes(ext)) return 'video'
  return null
}

const mb = (bytes: number): string => `${Math.round(bytes / 1024 / 1024)} MB`

export interface MediaFiles {
  readonly dir: string
  /** 文件存在时返回绝对路径，否则 null。只认 media 文件夹里的文件名，不许带目录 */
  resolve(name: string): string | null
  /** 把运营选的文件复制进来。expect 指定只收音频或视频 */
  importFile(sourcePath: string, expect?: 'audio' | 'video'): ImportResult
  /** 写一个合成出来的文件，返回文件名 */
  write(name: string, data: Uint8Array): string
  /** 删掉没被配置用到的素材文件 */
  cleanup(settings: MediaCueSettings): string[]
}

export function createMediaFiles(dir: string, deps: { now?: () => number } = {}): MediaFiles {
  const now = deps.now ?? (() => Date.now())
  const ensure = (): void => void mkdirSync(dir, { recursive: true })

  return {
    dir,
    resolve(name) {
      if (!isSafeFileName(name)) return null
      const p = join(dir, name)
      try {
        return existsSync(p) && statSync(p).isFile() ? p : null
      } catch {
        return null
      }
    },
    importFile(sourcePath, expect) {
      const kind = kindOfFile(sourcePath)
      if (!kind) return { ok: false, message: `不支持这种文件，只能用音频（${AUDIO_EXTS.join(' ')}）或视频（${VIDEO_EXTS.join(' ')}）` }
      if (expect && kind !== expect) return { ok: false, message: expect === 'audio' ? `请选音频文件（${AUDIO_EXTS.join(' ')}）` : `请选视频文件（${VIDEO_EXTS.join(' ')}）` }
      let size: number
      try {
        const st = statSync(sourcePath)
        if (!st.isFile()) return { ok: false, message: '选的不是文件' }
        size = st.size
      } catch (e) {
        return { ok: false, message: `文件读不了：${e instanceof Error ? e.message : String(e)}` }
      }
      const max = kind === 'audio' ? CUE_LIMITS.maxAudioBytes : CUE_LIMITS.maxVideoBytes
      if (size > max) return { ok: false, message: `文件太大（${mb(size)}），${kind === 'audio' ? '音频' : '视频'}最大 ${mb(max)}` }
      if (size === 0) return { ok: false, message: '文件是空的' }
      const name = `${kind}-${now().toString(36)}-${randomBytes(4).toString('hex')}${extname(sourcePath).toLowerCase()}`
      try {
        ensure()
        copyFileSync(sourcePath, join(dir, name))
      } catch (e) {
        return { ok: false, message: `复制文件失败：${e instanceof Error ? e.message : String(e)}` }
      }
      const originalName = sourcePath.split(/[\\/]/).pop() ?? name
      return { ok: true, file: name, originalName, kind }
    },
    write(name, data) {
      if (!isSafeFileName(name)) throw new Error(`文件名不对：${name}`)
      ensure()
      writeFileSync(join(dir, name), data)
      return name
    },
    cleanup(settings) {
      let names: string[]
      try {
        names = readdirSync(dir)
      } catch {
        return []
      }
      const used = new Set(settings.cues.map((c) => c.source.file).filter((f): f is string => !!f))
      const previews = names.filter((n) => n.startsWith('preview-') && OWN_FILE.test(n))
      const mtime = (n: string): number => {
        try {
          return statSync(join(dir, n)).mtimeMs
        } catch {
          return 0
        }
      }
      const keepPreviews = new Set(
        previews
          .map((n) => ({ n, t: mtime(n) }))
          .sort((a, b) => b.t - a.t)
          .slice(0, 20)
          .map((x) => x.n)
      )
      const removed: string[] = []
      for (const n of names) {
        if (!OWN_FILE.test(n) || used.has(n) || keepPreviews.has(n)) continue
        try {
          unlinkSync(join(dir, n))
          removed.push(n)
        } catch {
          // 正在被播放窗口占用（Windows 上会锁文件）就下次再删
        }
      }
      return removed
    }
  }
}
