import { describe, expect, it } from 'vitest'
import type { Product, TimelineRule } from '@shared/types'
import { defaultConfig } from '../../main/config/sanitize'
import { RULE_ACTIONS, applyTemplate, makeTemplate, moveProduct, nextCartIndex, parseOptionalNumber, parseTemplates, renumber, ruleProblem } from './logic'

const p = (id: string, cartIndex: number): Product => ({ id, cartIndex, title: id, aliases: [] })

describe('排品', () => {
  it('上移下移是和相邻商品互换序号', () => {
    const list = [p('a', 1), p('b', 3), p('c', 7)]
    expect(moveProduct(list, 'c', -1).map((x) => [x.id, x.cartIndex])).toEqual([
      ['a', 1],
      ['b', 7],
      ['c', 3]
    ])
    expect(moveProduct(list, 'a', -1)).toBe(list)
    expect(moveProduct(list, 'c', 1)).toBe(list)
  })
  it('重排成 1..N，保持顺序', () => {
    expect(renumber([p('c', 9), p('a', 2), p('b', 5)]).map((x) => [x.id, x.cartIndex])).toEqual([
      ['c', 3],
      ['a', 1],
      ['b', 2]
    ])
    expect(nextCartIndex([p('a', 4), p('b', 2)])).toBe(5)
    expect(nextCartIndex([])).toBe(1)
  })
})

describe('规则检查', () => {
  const config = { ...defaultConfig(), products: [{ ...p('a', 1), price: 100 }] }
  const rule = (action: TimelineRule['action']): TimelineRule => ({ id: 'r', name: 'r', enabled: true, trigger: { type: 'atMinute', minute: 1 }, action })
  it('说出配错的地方', () => {
    expect(ruleProblem(rule({ kind: 'grantLuckyBag' }), config)).toBe('没填要发的福袋名称')
    expect(ruleProblem(rule({ kind: 'grantLuckyBag', targetName: '福袋' }), config)).toBeUndefined()
    expect(ruleProblem(rule({ kind: 'flashStart', productId: 'a', toPrice: 50 }), config)).toContain('不会自动结束')
    expect(ruleProblem(rule({ kind: 'flashStart', productId: 'a', toPrice: 50, durationMinutes: 5 }), config)).toBeUndefined()
  })
})

describe('脚本模板', () => {
  const rules: TimelineRule[] = [
    { id: 'r1', name: '秒杀', enabled: true, trigger: { type: 'atMinute', minute: 10 }, action: { kind: 'flashStart', productId: 'old-shoe', durationMinutes: 5 } },
    { id: 'r2', name: '讲杯子提醒', enabled: true, trigger: { type: 'onProduct', productId: 'old-cup' }, action: { kind: 'prompterNotice', notice: '送杯套' } },
    { id: 'r3', name: '福袋', enabled: true, trigger: { type: 'everyMinutes', minutes: 15 }, action: { kind: 'grantLuckyBag', targetName: '福袋' } }
  ]
  it('存模板记下商品序号；下一场按序号对到新商品，换新的规则编号', () => {
    const tpl = makeTemplate('  周末专场 ', rules, [p('old-shoe', 1), p('old-cup', 3), p('other', 2)], 123)
    expect(tpl).toMatchObject({ name: '周末专场', savedAt: 123, productHints: { 'old-shoe': 1, 'old-cup': 3 } })

    const { rules: next, unresolved } = applyTemplate(tpl, [p('new-shoe', 1), p('new-x', 2)])
    expect(next[0]!.action.productId).toBe('new-shoe')
    expect(next[1]!.trigger).toEqual({ type: 'onProduct', productId: 'old-cup' })
    expect(unresolved).toEqual(['「讲杯子提醒」用到的商品 old-cup 本场没有'])
    expect(next.map((r) => r.id)).not.toContain('r1')
    // 不改到模板本身
    expect(tpl.rules[0]!.action.productId).toBe('old-shoe')
  })
  it('读模板容错', () => {
    expect(parseTemplates(null)).toEqual([])
    expect(parseTemplates('{坏的')).toEqual([])
    expect(parseTemplates(JSON.stringify([{ id: 't', name: 'x', rules: [] }, { name: '缺编号' }]))).toEqual([{ id: 't', name: 'x', rules: [], productHints: {} }])
  })
})

it('数字输入框', () => {
  expect(parseOptionalNumber(' ')).toBeUndefined()
  expect(parseOptionalNumber('12.5')).toBe(12.5)
  expect(parseOptionalNumber('abc')).toBeUndefined()
})

it('直播脚本的动作下拉里没有“续弹讲解卡”', () => {
  expect(RULE_ACTIONS.map((a) => a.kind)).not.toContain('explainPop')
  expect(RULE_ACTIONS).toHaveLength(6)
})
