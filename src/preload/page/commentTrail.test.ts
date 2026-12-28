import { describe, expect, it } from 'vitest'
import { createCommentTrail } from './commentTrail'

const screen = (from: number, to: number): string[] => Array.from({ length: to - from }, (_, i) => String(from + i))
const read = { above: 0, below: 0 }

describe('读到过的评论排成一条', () => {
  it('翻回读过的地方认得出；两头多出来的是没读过的', () => {
    const t = createCommentTrail()
    expect(t.move(screen(10, 20), undefined, false, false)).toBeUndefined()
    expect(t.move(screen(12, 22), 2, false, false)).toEqual({ above: 0, below: 2 })
    expect(t.move(screen(8, 18), -4, true, true)).toEqual({ above: 2, below: 0 })
    expect(t.move(screen(13, 23), 5, true, true)).toEqual({ above: 0, below: 1 })
    expect(t.move(screen(8, 18), -5, true, true)).toEqual(read)
  })

  it('和上一屏对不上时在整条里找；满屏同文取最靠后的', () => {
    const t = createCommentTrail()
    t.move(screen(0, 10), undefined, false, false)
    t.move(screen(5, 15), 5, false, false)
    expect(t.move(screen(1, 4), undefined, false, false)).toEqual(read)
    expect(t.move(screen(13, 18), undefined, false, false)).toEqual({ above: 0, below: 3 })
    const same = createCommentTrail()
    same.move(['好', '好', '好'], undefined, false, false)
    expect(same.move(['好', '好', '好'], 1, false, false)).toEqual({ above: 0, below: 1 })
    expect(same.move(['好', '好', '好'], undefined, false, false)).toEqual(read)
  })

  it('只碰巧重合一行不算接上', () => {
    const t = createCommentTrail()
    t.move(['甲', '乙', '丙'], undefined, false, false)
    expect(t.move(['丙', '丁', '戊'], undefined, false, false)).toBeUndefined()
    expect(t.move(['丁', '戊', '己'], 1, false, false)).toEqual({ above: 0, below: 1 })
  })

  it('运营跳到没读过的一段：原来的不丢，接上了再合起来', () => {
    const t = createCommentTrail()
    t.move(screen(50, 60), undefined, false, false)
    expect(t.move(screen(0, 10), undefined, true, true)).toMatchObject({ adrift: true })
    expect(t.move(screen(20, 30), undefined, true, true)).toMatchObject({ adrift: true })
    expect(t.move(screen(45, 55), undefined, true, true)).toEqual({ above: 5, below: 0 })
    expect(t.move(screen(50, 60), 5, true, true)).toEqual(read)
    // 不是运营在翻：列表换了，从这一屏重新记
    expect(t.move(screen(100, 110), undefined, false, false)).toBeUndefined()
    expect(t.move(screen(50, 60), undefined, false, false)).toBeUndefined()
  })

  it('删掉几行后，被删的不再占位置，前面读过的还在', () => {
    const t = createCommentTrail()
    t.move(screen(0, 10), undefined, false, false)
    t.move(screen(5, 15), 5, false, false)
    t.replace(10, screen(5, 14))
    expect(t.move(screen(5, 14), 0, false, false)).toEqual(read)
    expect(t.move(screen(5, 15), 0, false, false)).toEqual({ above: 0, below: 1 })
    expect(t.move(screen(0, 10), -5, true, true)).toEqual(read)
  })

  it('读了几万条以后，近处的照样认得出', () => {
    const t = createCommentTrail()
    t.move(screen(0, 20), undefined, false, false)
    for (let i = 10; i <= 30_000; i += 10) expect(t.move(screen(i, i + 20), 10, false, false)).toEqual({ above: 0, below: 10 })
    for (let i = 29_990; i >= 28_000; i -= 10) expect(t.move(screen(i, i + 20), -10, true, true)).toEqual(read)
    expect(t.move(screen(30_000, 30_020), undefined, true, true)).toEqual(read)
  })
})
