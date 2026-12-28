// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { detectProductsLocked } from './productsLocked'
import { readLiveScreenSample } from './reader'

// 结构照达人版大屏的页面代码写：文字和按钮各自是一个 div，不是弹窗，也不是 button
const MASK = '<div class="mask"><div class="t">此处数据涉及敏感信息，需验证查看</div><div class="b"><div class="v">立即验证</div></div></div>'
const DATA = '<main><section>在线人数<strong>1,284</strong></section><section>成交订单<strong>206</strong></section></main>'

const show = (html: string): void => {
  document.body.innerHTML = html
}

describe('商品区要人工验证才能看', () => {
  beforeEach(() => show(''))

  it('0 行、两句话都看得到，才算被盖住', () => {
    show(DATA + MASK)
    expect(detectProductsLocked(document, 0)).toBe(true)
    // 读到了商品，说明没盖住
    expect(detectProductsLocked(document, 3)).toBe(false)
  })

  it('只有其中一句、藏着没显示、或别处的话里带着这几个字，都不算', () => {
    show('<div>此处数据涉及敏感信息，需验证查看</div>')
    expect(detectProductsLocked(document, 0)).toBe(false)
    show('<div>立即验证</div>')
    expect(detectProductsLocked(document, 0)).toBe(false)
    show(`<div hidden>${MASK}</div>`)
    expect(detectProductsLocked(document, 0)).toBe(false)
    show(`<div style="display:none">${MASK}</div>`)
    expect(detectProductsLocked(document, 0)).toBe(false)
    show('<div>需验证查看的话要等一下吗</div><div>点立即验证就行</div>')
    expect(detectProductsLocked(document, 0)).toBe(false)
  })

  it('盖住时大盘数字照样读，不当成整页被挡、也不当成没登录', () => {
    show(DATA + MASK)
    const sample = readLiveScreenSample(document)
    expect(sample.rows).toEqual([])
    expect(sample.blocked).toBeUndefined()
    expect(sample.overview).toMatchObject({ onlineCount: 1284, orderCount: 206 })
  })
})
