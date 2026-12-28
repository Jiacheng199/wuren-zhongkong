import { describe, expect, it } from 'vitest'
import { takeoverHint } from './takeoverKey'

describe('一键接管按钮上写哪个键', () => {
  it('两个都管用：都写上，不用另外提醒', () => {
    expect(takeoverHint({ active: ['F12', 'Ctrl + F12'], failed: [] })).toEqual({ main: 'F12 或 Ctrl + F12（笔记本可能还要按 Fn）· 立刻停下全部自动操作' })
  })
  it('只有 Ctrl + F12：不写 F12 能用，提醒要连 Ctrl 一起按', () => {
    const h = takeoverHint({ active: ['Ctrl + F12'], failed: ['F12'] })
    expect(h.main).toMatch(/^Ctrl \+ F12（/)
    expect(h.note).toContain('只按 F12 没反应')
  })
  it('一个都没有：不写键名，叫运营点按钮', () => {
    const h = takeoverHint({ active: [], failed: ['F12', 'Ctrl + F12'] })
    expect(h.main).toBe('立刻停下全部自动操作')
    expect(h.note).toContain('请点这个按钮')
  })
  it('不知道（旧版主程序、演示）：不说哪个键能用', () => {
    expect(takeoverHint(undefined)).toEqual({ main: '立刻停下全部自动操作' })
  })
})
