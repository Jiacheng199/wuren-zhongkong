/**
 * 主进程和提词屏各有一份状态类型（约定还没进 src/shared）。这里核对两份是互相兼容的：
 * 哪边改了字段没同步，npm run typecheck 就会报错。
 */
import { describe, expect, it } from 'vitest'
import type * as Ui from '../../renderer/prompter/comments/types'
import { CATEGORY_LABELS, type CommentAssistantState, type CommentCategory } from './types'

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const stateSame: Same<CommentAssistantState, Ui.CommentAssistantState> = true
const categorySame: Same<CommentCategory, Ui.CommentCategory> = true

describe('主进程和提词屏的状态类型', () => {
  it('一致', () => {
    expect(stateSame && categorySame).toBe(true)
    expect(Object.keys(CATEGORY_LABELS)).toHaveLength(6)
  })
})
