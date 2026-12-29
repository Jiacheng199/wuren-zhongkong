/** 留意平台提示（RD-0104）：用假页面跑整个页面代理，从主进程问的那两句话看结果 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PAGE_CHANNELS } from '@shared/adapter'
import { createPageAgent, type PageAgent } from './agent'
import { BAIYING_RULES, MOCK_RULES } from './defaultRules'
import { PAGE_CHANNELS_EX } from './protocol'
import { loadMock, type MockPage } from './testkit'

let page: MockPage
let agent: PageAgent

function start(search = '', real = false): void {
  page = loadMock(search)
  agent = createPageAgent({
    window: page.window,
    document: page.document,
    geometry: page.geometry,
    send: () => undefined,
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>), now: () => Date.now() },
    animationFrame: null
  })
  agent.start()
  agent.handle(PAGE_CHANNELS.setRules, real ? { ...BAIYING_RULES, urlPatterns: MOCK_RULES.urlPatterns } : MOCK_RULES)
}
const watch = (watchMs = 10_000): unknown => agent.handle(PAGE_CHANNELS_EX.tips, { watchMs })
const tips = (): unknown => agent.handle(PAGE_CHANNELS_EX.tips, null)
/** 让页面变化的通知送到 */
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0)
const add = (html: string, to: Element = page.document.body): Element => {
  const box = page.document.createElement('div')
  box.innerHTML = html
  return to.appendChild(box.firstElementChild!)
}
const notice = (text: string): string => `<div class="auxo-message-notice"><div class="auxo-message-notice-content"><span></span><span>${text}</span></div></div>`

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
})
afterEach(() => {
  agent.stop()
  page.close()
  vi.useRealTimers()
})

describe('留意平台提示', () => {
  it('一闪而过的也记得下来：假页面“平台不让发”，1 秒后提示没了，5 秒后再问', async () => {
    start('fault=replyblocked')
    // 假页面的定时器是页面自己的，不跟着假时钟走，这里一个一个手动触发
    const later: (() => void)[] = []
    page.window.setTimeout = ((fn: () => void) => later.push(fn)) as never
    watch()
    page.mock.replyBox()!.value = '亲，有货的'
    page.mock.replyBox()!.dispatchEvent(new (page.window as Window & typeof globalThis).KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await vi.advanceTimersByTimeAsync(500)
    expect(page.document.querySelector('.auxo-message-notice')).toBeNull()
    later.shift()!()
    await vi.advanceTimersByTimeAsync(1000)
    expect(page.document.querySelector('.auxo-message-notice')).not.toBeNull()
    later.shift()!()
    expect(page.document.querySelector('.auxo-message-notice')).toBeNull()
    await vi.advanceTimersByTimeAsync(5000)
    expect(tips()).toEqual(['评论发送失败，内容包含敏感信息'])
  })

  it.each([
    ['message', notice('发送太频繁')],
    ['整个容器一起出来', `<div class="auxo-message"><div>${notice('发送太频繁')}</div></div>`],
    ['notification', '<div class="auxo-notification-notice"><div class="auxo-notification-notice-message">发送太频繁</div></div>'],
    ['表单错误', '<div class="auxo-form-item-explain"><div class="auxo-form-item-explain-error">发送太频繁</div></div>'],
    ['toast', '<div class="semi-Toast-wrapper"><div>发送太频繁</div></div>'],
    ['只有 role=alert', '<div role="alert" class="x8Kq">发送太频繁</div>']
  ])('认得出：%s', async (_name, html) => {
    start()
    watch()
    add(html)
    await settle()
    expect(tips()).toEqual(['发送太频繁'])
  })

  it('先出来一个空壳、再填字、再改字：记填好的；标题和说明分两段的连起来', async () => {
    start()
    watch()
    const el = add('<div role="alert"><b></b><p></p></div>')
    await settle()
    expect(tips()).toEqual([])
    el.querySelector('b')!.textContent = '评论失败'
    await settle()
    el.querySelector('p')!.textContent = '内容不合规'
    await settle()
    expect(tips()).toEqual(['评论失败 内容不合规'])
  })

  it('没要求留意时不记；要求之前就挂着的不算，它消失、只有数字在变也不算；过了时间不再记', async () => {
    start()
    add(notice('上一条的提示'))
    const banner = add('<div role="alert">直播已进行 10 分钟</div>')
    await settle()
    expect(tips()).toEqual([])
    watch(5000)
    page.document.querySelector('.auxo-message-notice')!.className = 'auxo-message-notice move-up-leave'
    banner.textContent = '直播已进行 11 分钟'
    await settle()
    expect(tips()).toEqual([])
    await vi.advanceTimersByTimeAsync(5000)
    add(notice('太晚了'))
    await settle()
    expect(tips()).toEqual([])
    // 下一条回复重新开始记
    watch()
    add(notice('第二条'))
    await settle()
    expect(tips()).toEqual(['第二条'])
    watch()
    expect(tips()).toEqual([])
  })

  it.each([['', false], ['variant=real&live=1', true]] as const)('商品、评论区里的字不当成提示（%s）', async (search, real) => {
    start(search, real)
    watch()
    const s = page.document
    const rows = agent.reader.listRows()
    expect(rows.length).toBeGreaterThan(5)
    // 商品行里冒出来的、评论里写着“失败”的
    add('<span role="alert">库存告急，下单失败</span>', rows[0]!)
    page.mock.addComment('观众', '我发送失败了')
    const comment = [...s.querySelectorAll('*')].filter((el) => el.textContent?.includes('我发送失败了')).at(-1)!
    comment.setAttribute('role', 'alert')
    comment.textContent = '我又发送失败了'
    // 整个列表外面套着的
    add('<div role="alert">真的提示</div>')
    await settle()
    expect(tips()).toEqual(['真的提示'])
  })

  it('不留意的时候不多干活：不去翻新加进来的东西', async () => {
    start()
    const el = page.document.createElement('div')
    const look = vi.spyOn(el, 'querySelectorAll')
    page.document.body.appendChild(el)
    await settle()
    expect(look).not.toHaveBeenCalled()
    watch()
    page.document.body.appendChild(el)
    await settle()
    expect(look).toHaveBeenCalled()
  })
})
