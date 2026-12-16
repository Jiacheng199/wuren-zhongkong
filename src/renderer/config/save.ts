/**
 * 右上角那个“保存”：分别存开播配置、普通素材和货号素材。一项没存成不影响其余项。
 * 最后合成一句话，并说出该跳到哪一页去改。纯逻辑，不碰界面。
 */
import type { ConfigSection } from '@shared/ipc'

export type SideResult =
  /** note：顺带说一句（比如自动改好了几项）；warn：存下了，但有事要看一眼，是完整的一句话 */
  | { ok: true; note?: string; warn?: string }
  /** section：错在哪一页。没有就留在当前页（比如写盘失败，跟哪一页都没关系） */
  | { ok: false; section?: ConfigSection; message: string }

export interface SaveOutcome {
  kind: 'ok' | 'warn' | 'error'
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

/** 把每一项的结果说成一句话。只在要分开说的时候用 */
const sentence = (name: string, r: SideResult): string => (r.ok ? (r.warn ?? `${name}已保存${r.note ? `（${r.note}）` : ''}`) : `${name}没存成：${r.message}`)

type SaveSide = (() => Promise<SideResult>) | null

/** 没改动的项传 null。全部没改动返回 null。 */
export async function saveSections(sides: { config: SaveSide; media: SaveSide; product?: SaveSide }, time: () => string): Promise<SaveOutcome | null> {
  const [config, media, product] = await Promise.all([sides.config && run(sides.config), sides.media && run(sides.media), sides.product && run(sides.product)])
  const done = [
    ...(config ? [{ name: '开播配置', r: config }] : []),
    ...(media ? [{ name: '素材', r: media }] : []),
    ...(product ? [{ name: '货号素材', r: product }] : [])
  ]
  if (!done.length) return null
  const failed = done.flatMap(({ r }) => (r.ok ? [] : [r]))
  if (!failed.length && !done.some(({ r }) => r.ok && r.warn)) {
    const notes = done.flatMap(({ r }) => (r.ok && r.note ? [r.note] : []))
    return { kind: 'ok', text: `已保存 ${time()}${notes.length ? `（${notes.join('；')}）` : ''}` }
  }
  // 没存成的先说
  const text = [...done].sort((a, b) => Number(a.r.ok) - Number(b.r.ok)).map(({ name, r }) => sentence(name, r)).join('。')
  const goto = failed.find((r) => r.section)?.section
  return { kind: failed.length ? 'error' : 'warn', text, ...(goto ? { goto } : {}) }
}
