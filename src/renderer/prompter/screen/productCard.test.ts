// @vitest-environment jsdom
/** 弹商品信息（RD-0103）：盖住整个提词屏，紧急消息和素材倒数还看得到，到点就没了；字号怎么挑。真的量位置在 layout/layout.test.ts */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProductCard } from '@shared/productCard'
import type { PrompterMessage } from '@shared/prompterMessage'
import { DEMO_CONFIG, demoProductCard, demoProductMetrics, demoPrompterScreen, demoState } from '../demo'
import { Prompter, type MediaEnding } from '../Prompter'
import { fitCard, largestFit } from './fitCard'
import { splitNumbers } from './ProductCardView'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock('./ObsView', () => ({ ObsView: () => h('div', { 'data-testid': 'prompter-obs' }) }))

const AT = 1_700_000_000_000
const CARD: ProductCard = {
  id: 'c1',
  cartIndex: 3,
  name: '小白鞋',
  styleNo: 'T03',
  key: [{ label: '跟高', value: '3.5 厘米' }, { label: '尺码建议', value: '<b>按平时的码拍</b>' }],
  more: [{ label: '大底材料', value: '橡胶' }],
  at: AT,
  until: AT + 5000
}
const URGENT: PrompterMessage = { id: 'u', text: '价格说错了，先更正', level: 'urgent', at: AT, until: AT + 60_000 }
const NORMAL: PrompterMessage = { id: 'n', text: '语速放慢一点', level: 'normal', at: AT, until: AT + 20_000 }
const MEDIA: MediaEnding = { playId: 'm', name: '上脚效果', endsAt: AT + 3000 }

const props = (over: { card?: ProductCard | null; old?: boolean; now?: number; messages?: PrompterMessage[]; media?: MediaEnding; onCardShown?(id: string): void } = {}): Parameters<typeof Prompter>[0] => {
  const now = over.now ?? AT + 1000
  return {
    state: demoState(AT, now),
    config: DEMO_CONFIG,
    comments: null,
    productMetrics: demoProductMetrics(AT, now),
    screen: over.old ? null : demoPrompterScreen(AT, now),
    messages: { screenOpen: true, messages: over.messages ?? [] },
    ...(over.media ? { mediaEnding: over.media } : {}),
    ...(over.card === undefined ? {} : { productCard: over.card && { screenOpen: true, card: over.card } }),
    ...(over.onCardShown ? { onCardShown: over.onCardShown } : {}),
    now
  }
}
const html = (over: Parameters<typeof props>[0]): string => renderToStaticMarkup(h(Prompter, props(over)))
const count = (text: string, part: string): number => text.split(part).length - 1
/** 商品信息那一块的 HTML */
const inCard = (text: string): string => text.slice(text.indexOf('data-testid="prompter-product-card"'))

describe('弹着商品信息的提词屏', () => {
  it('没弹、到点了、旧版主程序没有这个接口：和原来完全一样，两种排版都是', () => {
    for (const old of [false, true]) {
      const before = html({ old })
      expect(before).not.toContain('prompter-product-card')
      for (const card of [null, { ...CARD, until: AT + 1000 }]) expect(html({ old, card })).toBe(before)
    }
  })

  it('几号、名称、货号、资料都有，文字不当成网页代码；底下的 OBS 画面一直留着，不用重新接', () => {
    const card = inCard(html({ card: CARD }))
    for (const text of ['小白鞋', '货号 T03', '跟高', '3.5 厘米', '大底材料', '橡胶', '&lt;b&gt;按平时的码拍&lt;/b&gt;']) expect(card).toContain(text)
    expect(html({ card: CARD })).toContain('data-testid="prompter-obs"')
  })

  it('中控的话、素材最后几秒的倒数都挪到它上面，只有一份；收起来就回原位', () => {
    for (const old of [false, true]) {
      const up = html({ old, card: CARD, messages: [URGENT, NORMAL], media: MEDIA })
      const down = html({ old, messages: [URGENT, NORMAL], media: MEDIA })
      for (const part of [URGENT.text, NORMAL.text, 'class="pp-media-countdown"']) {
        expect(count(up, part), part).toBe(1)
        expect(count(inCard(up), part), part).toBe(1)
        expect(count(down, part), part).toBe(1)
      }
    }
  })

  it('演示：讲到 3 号时弹一次，正好 5 秒', () => {
    const at = (sec: number) => demoProductCard(AT, AT + sec * 1000).card?.cartIndex
    expect([0, 87, 88, 92, 93, 288].map(at)).toEqual([undefined, undefined, 3, 3, undefined, 3])
    expect(demoState(AT, AT + 90_000).currentExplain?.cartIndex).toBe(3)
  })
})

describe('画出来以后回报', () => {
  let frames: (() => void)[]
  let root: Root
  const onCardShown = vi.fn()
  const render = (card: ProductCard | null, now = AT) => act(() => root.render(h(Prompter, props({ card, now, onCardShown }))))
  const frame = () => act(() => frames.splice(0).forEach((f) => f()))
  beforeEach(() => {
    frames = []
    onCardShown.mockClear()
    vi.stubGlobal('requestAnimationFrame', (f: () => void) => (frames.push(f), f))
    vi.stubGlobal('cancelAnimationFrame', (f: () => void) => void (frames = frames.filter((x) => x !== f)))
    root = createRoot(document.createElement('div'))
  })
  afterEach(() => {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  })

  it('过两帧才报，只报一次；重新弹一次再报；没画出来就收起的不报', () => {
    render(CARD)
    frame()
    expect(onCardShown).not.toHaveBeenCalled()
    render(CARD, AT + 250)
    frame()
    expect(onCardShown.mock.calls).toEqual([['c1']])
    render({ ...CARD, shownAt: AT + 40 }, AT + 500)
    frame()
    frame()
    expect(onCardShown).toHaveBeenCalledTimes(1)
    render({ ...CARD, id: 'c2', at: AT + 600, until: AT + 5600 }, AT + 600)
    render(null, AT + 700)
    frame()
    frame()
    expect(onCardShown).toHaveBeenCalledTimes(1)
  })
})

describe('字号', () => {
  it('放得下就用最大的；放不下找最大的一档；最小的也放不下没有结果', () => {
    expect(largestFit(() => true, 10, 100)).toBe(100)
    const px = largestFit((p) => p <= 42, 10, 100)!
    expect(px).toBeGreaterThan(41)
    expect(px).toBeLessThanOrEqual(42)
    expect(largestFit(() => false, 10, 100)).toBeUndefined()
  })
  it('内容多就缩小；小到看不清还放不下，先少留其余的，重点列最后才继续缩', () => {
    // 屏幕短边 1000：最大 130，看得清的下限 46；每多一项其余的多占一份地方
    const room = (space: number) => fitCard((px, keep) => px * (4 + keep) <= space, 5, 1000)
    expect(room(10_000)).toEqual({ px: 130, keep: 5 })
    expect(room(500)).toMatchObject({ keep: 5 })
    expect(room(500).px).toBeGreaterThan(55)
    expect(room(500).px).toBeLessThanOrEqual(500 / 9)
    expect(room(300).keep).toBe(2)
    expect(room(300).px).toBeGreaterThanOrEqual(46)
    expect(room(100)).toMatchObject({ keep: 0 })
    expect(room(100).px).toBeGreaterThan(24.4)
    expect(room(100).px).toBeLessThanOrEqual(25)
  })
})

it('数字连着单位、范围算一块，不从中间折行', () => {
  const numbers = (text: string): string[] => splitNumbers(text).filter((_, i) => i % 2)
  expect(numbers('黑 3.5 厘米；棕 4 厘米')).toEqual(['3.5 厘米', '4 厘米'])
  expect(numbers('350g/㎡，毛高 8mm，羊毛 20%')).toEqual(['350g/㎡', '8mm', '20%'])
  expect(numbers('38-44，偏小的拍 41～42 码')).toEqual(['38-44', '41～42 码'])
  expect(numbers('35/36/37')).toEqual(['35', '36', '37'])
  for (const text of ['按平时的码拍', '3 厘米', '拍大 1 码，42 的拍 43']) expect(splitNumbers(text).join('')).toBe(text)
})
