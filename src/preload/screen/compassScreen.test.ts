/**
 * 照罗盘达人大屏页面代码（2026-12 的缓存）拼的结构：全场大卡的名字包了四层、大数字是滚动组件，
 * 旁边还有一张“正在讲解的商品”卡，里面的累计成交金额是那一个商品的，不能当成全场的。
 */
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import { readScreenOverview } from './reader'

const CSS = '<style>.fakeNumber--x,.odometer-digit-spacer{visibility:hidden}</style>'
const digit = (inner: string): string =>
  `<span class="odometer-digit"><span class="odometer-digit-spacer">8</span><span class="odometer-digit-inner"><span class="odometer-ribbon"><span class="odometer-ribbon-inner">${inner}</span></span></span></span>`
const huge = (state: string, digits: string): string =>
  `<div class="huge"><span>¥</span><div class="number"><div class="odometer ${state}"><div class="odometer-inside">${digits}</div></div><div class="fakeNumbers--x"><span class="fakeNumber--x">88</span><span>万</span><span class="fakeNumber--x">8,888</span></div></div></div>`
/** 停住时每一位只有一个数 */
const still = (n: number): string =>
  huge('', [...n.toLocaleString('en-US')].map((c) => (c === ',' ? '<span class="odometer-formatting-mark">,</span>' : digit(`<span class="odometer-value">${c}</span>`))).join(''))
/** 滚动的 2 秒里，每一位叠着从旧到新的一串数 */
const rolling = (from: string, to: string): string => {
  const up = Number(to) > Number(from)
  return huge(
    `odometer-animating-${up ? 'up' : 'down'} odometer-animating`,
    [...to].map((c, i) => digit((up ? [from[i]!, '5', c] : [c, '5', from[i]!]).map((x) => `<div class="odometer-value">${x}</div>`).join(''))).join('')
  )
}
const small = (name: string, value: string): string => `<div class="cell"><div><div><div><div><span>${name}</span></div><div>${value}</div></div></div></div></div>`
const total = (value: string): string =>
  `<div><div class="wrap"><div class="gmv"><div class="nameWrap"><div class="name"><div><span>直播间成交金额</span></div></div></div>${value}<div><div>创建目标</div></div></div></div><div class="right">${small('成交件数', '206')}${small('实时在线人数', '1,284')}${small('人均观看时长', '1分钟12秒')}</div></div>`
/** “正在讲解的商品”那张卡 */
const explaining = `<div class="now"><div><div><span>某一款鞋</span></div><div><span><span>购物车序号</span><span>3</span></span></div></div><div>${small('近5分钟成交金额', '¥597.00')}${small('累计成交金额', '¥3,980.00')}${small('累计成交件数', '21')}${small('未支付订单数', '3')}</div></div>`
const read = (...html: string[]) => readScreenOverview(new JSDOM(`<!doctype html><head>${CSS}</head><body><div>${html.join('')}</div></body>`).window.document)
const others = { orderCount: 206, onlineCount: 1284 }

describe('罗盘达人大屏的真实结构', () => {
  it.each([0, 899, 9_999, 12_345, 1_234_567])('全场 %i：不读成正在讲解那一款的 3,980', (yuan) => {
    expect(read(total(still(yuan)), explaining)).toEqual({ ...others, gmvYuan: yuan })
    expect(read(explaining, total(still(yuan)))).toEqual({ ...others, gmvYuan: yuan })
  })
  it('全场还是“-”：读不到，不拿那一款的、也不拿同行直播间的顶上', () => {
    const peer = '<div><div><div><div><span>成交金额</span></div></div></div><div><div><div>¥5.0万</div><div>-</div><div>¥10.0万</div></div></div></div>'
    expect(read(total('<div class="huge">-</div>'), explaining, peer)).toEqual(others)
  })
  it('只剩讲解商品卡：件数、金额都不当成全场的', () => {
    expect(read(explaining)).toBeUndefined()
  })
  it('数字正在滚：读新数，不把叠着的几个数连起来', () => {
    expect(read(total(rolling('23456', '23855')), explaining)).toEqual({ ...others, gmvYuan: 23855 })
    expect(read(total(rolling('23855', '23456')), explaining)).toEqual({ ...others, gmvYuan: 23456 })
  })
})
