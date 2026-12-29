// @vitest-environment jsdom
/** 控制台“最近评论”：看原话、手动回复（RD-0026） */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConsoleComment, ManualReplyInput, ManualReplyResult } from '@shared/consoleComments'
import { CommentActivity } from './CommentActivity'

const T = new Date('2026-12-29T20:00:00+08:00').getTime()
const comment = (n: number, extra: Partial<ConsoleComment> = {}): ConsoleComment => ({ id: `c${n}`, at: T + n * 1000, user: `观众${n}`, text: `第${n}句`, status: '未识别为问题', mention: `观众${n}`, ...extra })

let host: HTMLDivElement
let root: Root
let push: (rows: ConsoleComment[]) => void
let sent: { input: ManualReplyInput; done(r: ManualReplyResult): void }[]
const props = { live: true, paused: false, stalled: false, mentionAuthor: false }

async function mount(rows: ConsoleComment[], over: Partial<typeof props> = {}): Promise<void> {
  await act(async () => root.render(createElement(CommentActivity, { ...props, ...over })))
  await act(async () => push(rows))
}
const $ = <E extends Element = HTMLElement>(selector: string): E => host.querySelector<E>(selector)!
const button = (label: string, within: Element = host): HTMLButtonElement => [...within.querySelectorAll('button')].find((b) => b.textContent === label)!
const rowOf = (text: string): Element => [...host.querySelectorAll('.ca-row')].find((r) => r.textContent!.includes(text))!
const click = (el: Element): Promise<void> => act(async () => (el as HTMLElement).click())
const expand = (open = true): Promise<void> =>
  act(async () => {
    $<HTMLDetailsElement>('details').open = open
    $('details').dispatchEvent(new Event('toggle'))
  })
const type = (text: string): Promise<void> =>
  act(async () => {
    const box = $<HTMLTextAreaElement>('textarea')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text)
    box.dispatchEvent(new Event('input', { bubbles: true }))
  })
const enter = (extra: KeyboardEventInit = {}): Promise<void> =>
  act(async () => void $('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...extra })))

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  sent = []
  vi.stubGlobal('wzk', {
    getComments: async () => ({ record: { path: 'x', count: 3, failing: false }, replyModel: 'unused', activity: [{ at: T, status: '未识别为问题' }] }),
    onComments: () => () => {},
    getConsoleComments: async () => [],
    onConsoleComments: (l: (rows: ConsoleComment[]) => void) => {
      push = l
      return () => {}
    },
    replyComment: (input: ManualReplyInput) => new Promise<ManualReplyResult>((done) => sent.push({ input, done }))
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe('最近评论', () => {
  it('收着只有一行摘要，不带原话和昵称；展开看时间、昵称、原话、处理结果，新的在上', async () => {
    await mount([comment(2), comment(1, { status: '已回复', replied: true })])
    expect(host.textContent).not.toMatch(/第\d句|观众\d/)
    await expand()
    const rows = [...host.querySelectorAll('.ca-row')].map((r) => r.textContent!)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatch(/20:00:02.*观众2.*第2句.*未识别为问题/)
    expect(rows[1]).toMatch(/观众1.*第1句.*已回复/)
  })

  it('没有评论、没开播时不列', async () => {
    await mount([])
    expect(host.querySelector('details')).toBeNull()
    await mount([comment(1)], { live: false })
    expect(host.textContent).toContain('未开播')
    expect(host.textContent).not.toContain('第1句')
  })
})

describe('手动回复', () => {
  it('原地展开，实时数字数，“@昵称 ”算在内，默认跟着配置，超过 50 字发不了', async () => {
    await mount([comment(2), comment(1)], { mentionAuthor: true })
    await expand()
    await click(button('回复', rowOf('第1句')))
    expect(rowOf('第1句').querySelector('textarea')).toBe(document.activeElement)
    expect($<HTMLInputElement>('input[type=checkbox]').checked).toBe(true)
    // “@观众1 ”占 5 个字
    await type('有的')
    expect($('.ca-count').textContent).toBe('7 / 50 字')
    await type('字'.repeat(46))
    expect($('.ca-count').textContent).toBe('51 / 50 字')
    expect(button('发送').disabled).toBe(true)
    await enter()
    expect(sent).toEqual([])
    await click($('input[type=checkbox]'))
    expect($('.ca-count').textContent).toBe('46 / 50 字')
    await click(button('发送'))
    expect(sent.map((s) => s.input)).toEqual([{ id: 'c1', text: '字'.repeat(46), mention: false }])
  })

  it('昵称 @ 不了的不能勾', async () => {
    await mount([comment(1, { mention: undefined })], { mentionAuthor: true })
    await expand()
    await click(button('回复'))
    expect($<HTMLInputElement>('input[type=checkbox]')).toMatchObject({ checked: false, disabled: true })
  })

  it('回车就发；输入法选词时的回车不发；发送中再点、再回车都不重复发，发成了收起来', async () => {
    await mount([comment(1)])
    await expand()
    await click(button('回复'))
    await enter()
    expect(sent).toHaveLength(0)
    await type('有的')
    await enter({ isComposing: true })
    await enter({ keyCode: 229 } as KeyboardEventInit)
    expect(sent).toHaveLength(0)
    await enter()
    await enter()
    await click(button('发送中…'))
    expect(sent).toHaveLength(1)
    await act(async () => sent[0]!.done({ ok: true }))
    expect(host.querySelector('textarea')).toBeNull()
  })

  it('没发成：原因写在这条下面，写的字还在，可以接着改', async () => {
    await mount([comment(2), comment(1)])
    await expand()
    await click(button('回复', rowOf('第1句')))
    await type('有的')
    await enter()
    await act(async () => sent[0]!.done({ ok: false, message: '已暂停，先点恢复再发' }))
    expect(rowOf('第1句').querySelector('[role=alert]')!.textContent).toBe('已暂停，先点恢复再发')
    expect($<HTMLTextAreaElement>('textarea').value).toBe('有的')
    await enter()
    expect(sent).toHaveLength(2)
  })

  it('RD-0104：昵称里有一长串数字：默认不勾 @，写明为什么；要带可以自己勾', async () => {
    await mount([comment(2, { mention: '用户1234567890123', mentionRisky: true }), comment(1)], { mentionAuthor: true })
    await expand()
    await click(button('回复', rowOf('第2句')))
    expect($<HTMLInputElement>('input[type=checkbox]').checked).toBe(false)
    expect($('.ca-form').textContent).toContain('昵称里有一长串数字，带 @ 可能发不出去，默认不带')
    await click($('input[type=checkbox]'))
    await type('有的')
    await click(button('发送'))
    expect(sent[0]!.input).toEqual({ id: 'c2', text: '有的', mention: true })
    await mount([comment(1)], { mentionAuthor: true })
    await click(button('收起'))
    await click(button('回复', rowOf('第1句')))
    expect($<HTMLInputElement>('input[type=checkbox]').checked).toBe(true)
    expect($('.ca-form').textContent).not.toContain('一长串数字')
  })

  it('RD-0104：按了回车没看到：原因跟着后来的结论变；后来看到了就收起来，免得再发一遍', async () => {
    const send = async (n: number): Promise<void> => {
      await click(button('回复', rowOf(`第${n}句`)))
      await type('有的')
      await enter()
      await act(async () => push([comment(2), comment(1, { status: '还在接着看', problem: '不确定，再接着看 15 秒' })]))
      await act(async () => sent.at(-1)!.done({ ok: false, tried: true, message: '不确定，再接着看 15 秒' }))
      expect($('.ca-problem').textContent).toBe('不确定，再接着看 15 秒')
    }
    await mount([comment(2), comment(1)])
    await expand()
    await send(1)
    await act(async () => push([comment(2), comment(1, { status: '没发出去', problem: '没发出去：原因不知道' })]))
    expect($('.ca-problem').textContent).toBe('没发出去：原因不知道')
    expect($<HTMLTextAreaElement>('textarea').value).toBe('有的')
    await click(button('收起'))

    await send(1)
    await act(async () => push([comment(2), comment(1, { status: '已回复（运营手动）', replied: true })]))
    expect($('.ca-problem')).toBeNull()
    expect($('textarea')).toBeNull()
    // 草稿也没了，再点“回复”是空的
    await click(button('回复', rowOf('第1句')))
    expect($<HTMLTextAreaElement>('textarea').value).toBe('')
    await click(button('收起'))

    // 等的时候已经在改成别的话了：不收，写的字留着
    await send(1)
    await type('换一句')
    await act(async () => push([comment(2), comment(1, { status: '已回复（运营手动）', replied: true })]))
    expect($('.ca-problem')).toBeNull()
    expect($<HTMLTextAreaElement>('textarea').value).toBe('换一句')
  })

  it('RD-0104：还在接着看时又按了一次回车、被拦下：写拦下的原因；有了结论换成结论，看到了照样收起来', async () => {
    const watching = comment(1, { status: '还在接着看', problem: '不确定，再接着看 15 秒' })
    const twice = async (): Promise<void> => {
      await enter()
      await act(async () => push([watching]))
      await act(async () => sent.at(-1)!.done({ ok: false, tried: true, message: '不确定，再接着看 15 秒' }))
      await enter()
      await act(async () => sent.at(-1)!.done({ ok: false, message: '这句刚发过，还在看有没有发出去，等结果出来再说' }))
      expect($('.ca-problem').textContent).toBe('这句刚发过，还在看有没有发出去，等结果出来再说')
    }
    await mount([comment(1)])
    await expand()
    await click(button('回复'))
    await type('有的')
    await twice()
    await act(async () => push([comment(1, { status: '没发出去', problem: '没发出去：原因不知道' })]))
    expect($('.ca-problem').textContent).toBe('没发出去：原因不知道')
    // 有了结论以后再按被拦下：写这次的原因，不拿结论盖掉
    await enter()
    await act(async () => sent.at(-1)!.done({ ok: false, message: '同一句话 60 秒内刚发过，没有再发' }))
    expect($('.ca-problem').textContent).toBe('同一句话 60 秒内刚发过，没有再发')

    await twice()
    await act(async () => push([comment(1, { status: '已回复（运营手动）', replied: true })]))
    expect($('.ca-problem')).toBeNull()
    expect($('textarea')).toBeNull()
    await click(button('回复'))
    expect($<HTMLTextAreaElement>('textarea').value).toBe('')
  })

  it('RD-0104：还在接着看时去写别的那条：先发的看到了就清掉它的草稿，正在写的不动', async () => {
    await mount([comment(2), comment(1)])
    await expand()
    await click(button('回复', rowOf('第1句')))
    await type('有的')
    await enter()
    await act(async () => sent[0]!.done({ ok: false, tried: true, message: '不确定，再接着看 15 秒' }))
    await click(button('收起'))
    await click(button('回复', rowOf('第2句')))
    await type('写到一')
    await act(async () => push([comment(2), comment(1, { status: '已回复（运营手动）', replied: true })]))
    expect($<HTMLTextAreaElement>('textarea').value).toBe('写到一')
    await click(button('收起'))
    await click(button('回复', rowOf('第1句')))
    expect($<HTMLTextAreaElement>('textarea').value).toBe('')
    await click(button('收起'))
    await click(button('回复', rowOf('第2句')))
    expect($<HTMLTextAreaElement>('textarea').value).toBe('写到一')
  })

  it('以前回过的评论再回一句、还没发就被拦下：原因照样看得到', async () => {
    await mount([comment(1, { status: '已回复', replied: true })])
    await expand()
    await click(button('回复', rowOf('第1句')))
    await type('再补一句')
    await enter()
    await act(async () => sent[0]!.done({ ok: false, message: '百应页面正在前面显示着' }))
    expect($('.ca-problem').textContent).toBe('百应页面正在前面显示着')
    expect($<HTMLTextAreaElement>('textarea').value).toBe('再补一句')
  })

  it('打字时来了新评论：列表不动，写的字、焦点、输入框都还是原来那个，处理结果照常更新；收起后再显示新的', async () => {
    await mount([comment(2), comment(1)])
    await expand()
    await click(button('回复', rowOf('第1句')))
    await type('写到一')
    const box = $('textarea')
    // 新来的 40 条把原来两条都挤出了列表
    await act(async () => push(Array.from({ length: 30 }, (_, i) => comment(42 - i))))
    await act(async () => push([comment(43), comment(2, { status: '已回复', replied: true }), comment(1)]))
    expect($('textarea')).toBe(box)
    expect(document.activeElement).toBe(box)
    expect((box as HTMLTextAreaElement).value).toBe('写到一')
    expect([...host.querySelectorAll('.ca-row')].map((r) => /第\d+句/.exec(r.textContent!)![0])).toEqual(['第2句', '第1句'])
    expect(rowOf('第2句').textContent).toContain('已回复')
    expect($('summary').textContent).toMatch(/又来了 1 条/)
    await click(button('收起'))
    expect(host.textContent).toContain('第43句')
    // 没发的字留着
    await click(button('回复', rowOf('第1句')))
    expect($<HTMLTextAreaElement>('textarea').value).toBe('写到一')
  })

  it('鼠标在列表上动的时候先停住，点“回复”不会点成别人的；停下不动 3 秒、移开都接着更新', async () => {
    vi.useFakeTimers()
    try {
      await mount([comment(1)])
      await expand()
      const move = (type: string): Promise<void> => act(async () => void $('.ca-list').dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget: document.body })))
      const texts = (): string[] => [...host.querySelectorAll('.ca-text')].map((x) => x.textContent!)
      await move('pointermove')
      await act(async () => push([comment(2), comment(1)]))
      expect(texts()).toEqual(['第1句'])
      expect($('summary').textContent).toContain('又来了 1 条')
      await act(async () => vi.advanceTimersByTime(3000))
      expect(texts()).toEqual(['第2句', '第1句'])

      await move('pointermove')
      await act(async () => push([comment(3), comment(2), comment(1)]))
      expect(texts()).toEqual(['第2句', '第1句'])
      await move('pointerout')
      expect(texts()).toEqual(['第3句', '第2句', '第1句'])

      // 点开写回复以后，鼠标停多久、移开都不放
      await move('pointermove')
      await click(button('回复', rowOf('第1句')))
      await act(async () => push([comment(4), comment(3), comment(2), comment(1)]))
      await act(async () => vi.advanceTimersByTime(10_000))
      await move('pointerout')
      expect(texts()).toEqual(['第3句', '第2句', '第1句'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('发到一半被暂停：原因一直留着，点了“恢复”也还在；暂停着点的“已暂停”，恢复后就收掉', async () => {
    await mount([comment(1)])
    await expand()
    await click(button('回复', rowOf('第1句')))
    await type('有的')
    await enter()
    const show = (paused: boolean): Promise<void> => act(async () => root.render(createElement(CommentActivity, { ...props, paused })))
    await show(true)
    await act(async () => sent[0]!.done({ ok: false, message: '一键接管，已取消。有没有发出去，到百应评论区看一眼' }))
    expect($('.ca-problem').textContent).toContain('有没有发出去')
    await show(false)
    expect($('.ca-problem').textContent).toContain('有没有发出去')

    await show(true)
    await enter()
    await act(async () => sent[1]!.done({ ok: false, message: '已暂停，先点恢复再发' }))
    expect($('.ca-problem').textContent).toContain('先点恢复')
    await show(false)
    expect($('.ca-problem')).toBeNull()
  })

  it('写到一半上面出了确认卡片、留给评论的地方变小：把正在写的滚回看得见的地方；没在写就不动', async () => {
    let resized!: () => void
    vi.stubGlobal('ResizeObserver', class { constructor(fn: () => void) { resized = fn } observe() {} disconnect() {} })
    const shown: string[] = []
    Element.prototype.scrollIntoView = function () { shown.push(this.className) }
    host.className = 'wzk-scroll'
    try {
      await mount([comment(1)])
      await expand()
      await click(button('回复'))
      shown.length = 0
      resized()
      expect(shown).toEqual(['ca-form', 'op-input'])
      $<HTMLTextAreaElement>('textarea').blur()
      resized()
      expect(shown).toHaveLength(2)
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView
    }
  })

  it('写到一半把“最近评论”收起来再展开，写的字还在', async () => {
    await mount([comment(1)])
    await expand()
    await click(button('回复'))
    await type('写到一')
    await expand(false)
    await act(async () => push([comment(2), comment(1)]))
    await expand()
    expect($<HTMLTextAreaElement>('textarea').value).toBe('写到一')
    await click(button('收起'))
    expect(host.querySelectorAll('.ca-row')).toHaveLength(2)
  })

  it('下播就收起来，不留着上一场的评论', async () => {
    await mount([comment(1)])
    await expand()
    await click(button('回复'))
    await act(async () => root.render(createElement(CommentActivity, { ...props, live: false })))
    await act(async () => push([]))
    await act(async () => root.render(createElement(CommentActivity, props)))
    await act(async () => push([comment(9)]))
    expect(host.textContent).not.toContain('第1句')
    expect(host.querySelector('textarea')).toBeNull()
  })
})
