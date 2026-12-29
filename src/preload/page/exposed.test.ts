import { describe, expect, it } from 'vitest'
import { exposedPart } from './exposed'

const BOX = { x: 25, y: 486, width: 366, height: 72 }
/** 除了 covers 里的几块，框里都露着 */
const hit = (...covers: { x: number; y: number; width: number; height: number }[]) => (p: { x: number; y: number }): boolean =>
  !covers.some((c) => p.x >= c.x && p.x < c.x + c.width && p.y >= c.y && p.y < c.y + c.height)

describe('RD-0104：输入框露着的那一块', () => {
  it('什么都没挡：就是整个框（四边各往里 1 像素）', () => {
    expect(exposedPart(BOX, hit())).toEqual({ x: 26, y: 487, width: 364, height: 70 })
  })

  it('左半截被菜单盖住：给出右边露着的那一块，和菜单的边最多差一格，整块都露着', () => {
    const menu = { x: 10, y: 42, width: 192, height: 650 }
    const part = exposedPart(BOX, hit(menu))!
    expect(part.x).toBeGreaterThanOrEqual(202)
    expect(part.x).toBeLessThan(210)
    expect(part.x + part.width).toBeCloseTo(390)
    expect(part.height).toBeCloseTo(70)
    // 位置没变时每次算出来都一样，点之前才能拿来核对
    expect(exposedPart(BOX, hit(menu))).toEqual(part)
  })

  it('中间横着一条、右上角一块：取面积最大的那一块', () => {
    const part = exposedPart(BOX, hit({ x: 0, y: 500, width: 1000, height: 10 }, { x: 300, y: 480, width: 200, height: 20 }))!
    expect(part.y).toBeGreaterThanOrEqual(510)
    expect(part.width).toBeCloseTo(364)
  })

  it('全盖住、只露出窄窄一条、框本身就很小：没有能点的', () => {
    expect(exposedPart(BOX, () => false)).toBeUndefined()
    expect(exposedPart(BOX, hit({ x: 0, y: 0, width: 360, height: 2000 }))).toBeUndefined()
    expect(exposedPart(BOX, hit({ x: 0, y: 0, width: 2000, height: 550 }))).toBeUndefined()
    expect(exposedPart({ ...BOX, width: 30 }, hit())).toBeUndefined()
  })
})
