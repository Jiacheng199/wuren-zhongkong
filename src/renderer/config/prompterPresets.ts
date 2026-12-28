/** “中控发给主播的话”的增、删、改、排序。没有变化时返回原来那一份，调用方靠这个判断要不要提交 */
import { PROMPTER_MESSAGE_MAX, PROMPTER_PRESETS_MAX, type PrompterPreset } from '@shared/prompterMessage'
import { clean } from '../../main/prompter/liveComments'
import { newId } from './logic'

type Presets = readonly PrompterPreset[]

/** 存之前收拾干净，和主进程存盘、发送时一样 */
export const cleanPresetText = (text: string): string => clean(text, PROMPTER_MESSAGE_MAX)

/** 超过字数时，把刚打进去（光标前面）多出来的去掉，原来后面的字不动。按字数算，一个表情算一个字 */
export function fitPresetText(text: string, caret: number): { text: string; caret: number; cut: boolean } {
  const over = [...text].length - PROMPTER_MESSAGE_MAX
  if (over <= 0) return { text, caret, cut: false }
  const before = [...text.slice(0, caret)]
  const kept = before.slice(0, Math.max(0, before.length - over)).join('')
  return { text: kept + text.slice(caret), caret: kept.length, cut: true }
}

export function addPreset(presets: Presets, text: string): Presets {
  const t = cleanPresetText(text)
  return t && presets.length < PROMPTER_PRESETS_MAX ? [...presets, { id: newId('msg'), text: t, level: 'normal' }] : presets
}

/** 文字清空等于删掉这一句 */
export function editPreset(presets: Presets, id: string, patch: Partial<Pick<PrompterPreset, 'text' | 'level'>>): Presets {
  const text = patch.text === undefined ? undefined : cleanPresetText(patch.text)
  if (text === '') return presets.filter((p) => p.id !== id)
  return presets.map((p) => (p.id === id ? { ...p, ...patch, ...(text ? { text } : {}) } : p))
}

export function movePreset(presets: Presets, id: string, dir: -1 | 1): Presets {
  const i = presets.findIndex((p) => p.id === id)
  const other = presets[i + dir]
  if (i < 0 || !other) return presets
  const out = [...presets]
  out[i + dir] = out[i]!
  out[i] = other
  return out
}
