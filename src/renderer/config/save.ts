/**
 * 顶上那个“保存”：同时存开播配置和素材。两边各存各的，一边没存成不影响另一边；
 * 最后合成一句话，并说出该跳到哪一页去改。纯逻辑，不碰界面。
 */
import type { ConfigSection } from '@shared/ipc'

export type SideResult =
  | { ok: true; note?: string }
  /** section：错在哪一页。没有就留在当前页（比如写盘失败，跟哪一页都没关系） */
  | { ok: false; section?: ConfigSection; message: string }

export interface SaveOutcome {
  kind: 'ok' | 'error'
  text: string
  goto?: ConfigSection
}

const run = async (side: () => Promise<SideResult>): Promise<SideResult> => {
  try {
    return await side()
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}

/** 没改动的那一边传 null。两边都没改动返回 null，什么都不做 */
export async function saveBoth(sides: { config: (() => Promise<SideResult>) | null; media: (() => Promise<SideResult>) | null }, time: () => string): Promise<SaveOutcome | null> {
  const [config, media] = await Promise.all([sides.config && run(sides.config), sides.media && run(sides.media)])
  if (!config && !media) return null
  const configFailed = config && !config.ok ? config : null
  const mediaFailed = media && !media.ok ? media : null
  const goto = configFailed?.section ?? mediaFailed?.section
  const failed = (text: string): SaveOutcome => ({ kind: 'error', text, ...(goto ? { goto } : {}) })
  if (configFailed && mediaFailed) return failed(`都没存成。开播配置：${configFailed.message}。素材：${mediaFailed.message}`)
  if (configFailed) return failed(`${media ? '素材已保存；' : ''}开播配置没存成：${configFailed.message}`)
  if (mediaFailed) return failed(`${config ? '开播配置已保存；' : ''}素材没存成：${mediaFailed.message}`)
  const notes = [config, media].flatMap((r) => (r?.ok && r.note ? [r.note] : []))
  return { kind: 'ok', text: `已保存 ${time()}${notes.length ? `（${notes.join('；')}）` : ''}` }
}
