/** “中控发给主播的话”的增删改排序，和输入框的字数上限 */
import { describe, expect, it } from 'vitest'
import { PROMPTER_MESSAGE_MAX, PROMPTER_PRESETS_MAX, type PrompterPreset } from '@shared/prompterMessage'
import { addPreset, editPreset, fitPresetText, movePreset } from './prompterPresets'

const A: PrompterPreset = { id: 'a', text: '慢一点', level: 'normal' }
const B: PrompterPreset = { id: 'b', text: '先别讲', level: 'urgent' }
const list = Object.freeze([A, B])

describe('增删改排序：不改传进来的那份，没变化就原样返回', () => {
  it('加：去掉首尾空白，默认普通，编号不重复；空的、满了不加', () => {
    const two = addPreset(addPreset(list, ' 声音大点 '), '看镜头')
    expect(two.map((p) => [p.text, p.level])).toEqual([['慢一点', 'normal'], ['先别讲', 'urgent'], ['声音大点', 'normal'], ['看镜头', 'normal']])
    expect(new Set(two.map((p) => p.id)).size).toBe(4)
    expect(addPreset(list, ' \u202e ')).toBe(list)
    const full = Array.from({ length: PROMPTER_PRESETS_MAX }, (_, i) => ({ ...A, id: `${i}` }))
    expect(addPreset(full, '再来')).toBe(full)
  })
  it('改：只动那一条；清空等于删掉', () => {
    expect(editPreset(list, 'a', { text: ' 快一点 ' })).toEqual([{ ...A, text: '快一点' }, B])
    expect(editPreset(list, 'b', { level: 'normal' })).toEqual([A, { ...B, level: 'normal' }])
    expect(editPreset(list, 'a', { text: '  ' })).toEqual([B])
    expect(editPreset(list, '没有', { text: '' })).toEqual(list)
  })
  it('移：到头了、没这一条都不动', () => {
    expect(movePreset(list, 'b', -1)).toEqual([B, A])
    expect(movePreset(list, 'a', 1)).toEqual([B, A])
    expect(movePreset(list, 'a', -1)).toBe(list)
    expect(movePreset(list, 'b', 1)).toBe(list)
    expect(movePreset(list, '没有', 1)).toBe(list)
  })
})

describe('字数上限', () => {
  it('没超就不动', () => {
    const text = '😀'.repeat(PROMPTER_MESSAGE_MAX)
    expect(fitPresetText(text, 4)).toEqual({ text, caret: 4, cut: false })
  })
  it('在中间插字：去掉的是刚插进去的，原来后面的字还在，光标停在插的地方', () => {
    // 原来是 20 个“前”加 19 个“后”，在中间粘贴 3 个表情，只放得下 1 个
    const head = '前'.repeat(20)
    const tail = '后'.repeat(PROMPTER_MESSAGE_MAX - 21)
    expect(fitPresetText(`${head}😀😀😀${tail}`, head.length + 6)).toEqual({ text: `${head}😀${tail}`, caret: head.length + 2, cut: true })
  })
})
