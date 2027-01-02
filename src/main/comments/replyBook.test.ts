import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageComment } from '@shared/adapter'
import { makeReplySnapshot, type ReplyBook, type ReplySnapshot } from '@shared/replyBook'
import { DEFAULT_LIMITS, DEFAULT_VOICE, type CartRow, type SessionConfig } from '@shared/types'
import { COUNTDOWN_MS, createEngine } from '../engine'
import { createCommentAssistant } from './assistant'
import { buildReplyMessages, createLimitedModel, type ReplyModelInput } from './model'
import { createReplyProposer } from './replies'
import { buildSessionProducts } from './sessionProducts'

const A = '3800000000000000001'
const B = '3800000000000000002'
const C = '3800000000000000003'
const shops = { [A]: 'one', [B]: 'two', [C]: 'two' } as const
const book: ReplyBook = {
  text: '满额可用券\n不能说：终身退货',
  answers: [
    { keywords: ['材质'], answer: '详情里有款式表' },
    { keywords: ['发货'], answer: '隔天发', one: '当天发', two: '三天内发' },
    { keywords: ['颜色'], answer: '', two: '有红色' }
  ],
  entries: [
    { one: A, two: B, knowledge: { material: '织物', avoid: '真丝' }, answers: [
      { keywords: ['材质'], answer: '棉布', two: '细棉布' }
    ] },
    { two: C, knowledge: { material: '亚麻' }, answers: [{ keywords: ['材质'], answer: '亚麻鞋面' }] }
  ]
}
const row = (cartIndex: number, pageRowId?: string): CartRow => ({ cartIndex, title: '同名商品', pageRowId, explaining: false })
const localAnswers = [{ id: 'old', keywords: ['材质'], answer: '旧标准答案' }]

function setup(source: 'answers' | 'model' = 'answers', level: 'confirm' | 'auto' = 'confirm') {
  const execute = vi.fn().mockResolvedValue({ ok: true, verified: true })
  const engine = createEngine({ executor: { execute } })
  const config: SessionConfig = {
    products: [
      { id: A, cartIndex: 1, title: '同名商品', aliases: ['白鞋'], shortName: '布鞋', price: 99, knowledge: { material: '旧材质', avoid: '防水' } },
      { id: C, cartIndex: 3, title: '同名商品', aliases: ['皮鞋'] }
    ],
    voice: DEFAULT_VOICE, timeline: [], levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' },
    limits: { ...DEFAULT_LIMITS, autoCountdownSec: 3 },
    commentReply: { enabled: true, level, minIntervalSec: 10, maxPerSession: 60, source }
  }
  engine.setConfig(config)
  engine.reportPage({ liveStartedAt: Date.now(), cart: [row(1, A), row(2, B), row(3, C)], currentExplain: row(3, C) })
  engine.resume()
  const state: { snapshot?: ReplySnapshot; draft: string; delay: number; complete: boolean } = {
    snapshot: makeReplySnapshot(book, shops, 1), draft: '面料是织物', delay: 0, complete: false
  }
  const inputs: ReplyModelInput[] = []
  const replier = createReplyProposer({
    engine, getConfig: () => config.commentReply, getReplyBook: () => state.snapshot,
    getContext: () => {
      const { cart, currentExplain } = engine.getState()
      const products = buildSessionProducts({ cart, explain: currentExplain, products: config.products })
      return {
        knowledge: '旧店铺规则\n禁用词：免运费',
        manualProducts: config.products,
        productsComplete: state.complete,
        products: products.map(p => ({ ...p, facts: [{ label: '内里', value: p.cartIndex === 1 ? '加绒' : '其他商品内里' }] }))
      }
    },
    model: createLimitedModel({ configured: true, draft: async input => {
      inputs.push(input)
      if (state.delay) await new Promise(resolve => setTimeout(resolve, state.delay))
      return { reply: true, text: state.draft }
    } })
  })
  const ask = (text: string) => replier.consider({ text, user: '测试观众甲', category: 'other', flagged: false }, localAnswers, 0)
  return { engine, execute, ask, state, inputs, config, replier }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('共享回复库', () => {
  it.each([
    ['1号材质是什么', '棉布'], ['2号材质是什么', '细棉布'], ['布鞋材质是什么', '棉布'],
    ['白鞋材质是什么', '棉布'], ['这款材质是什么', '亚麻鞋面'], ['1号何时发货呢', '当天发'], ['2号何时发货呢', '三天内发']
  ])('标准答案按点号、短名或讲解匹配：%s', (text, answer) => {
    expect(setup().ask(text)?.replyText).toBe(answer)
  })

  it('只看页面编号，换了位置和手动表同名也以实际商品为准', () => {
    const { ask, engine } = setup()
    engine.reportPage({ cart: [row(1, B), row(2, A)] })
    expect(ask('1号是什么材质')?.replyText).toBe('细棉布')
  })

  it.each(['answers', 'model'] as const)('%s 换号后按商品 ID 找到别名对应的商品，不答讲解款', async source => {
    const { ask, engine, inputs } = setup(source)
    engine.reportPage({ cart: [row(1, B), row(2, A), row(3, C)] })
    ask('白鞋什么材质')
    await vi.advanceTimersByTimeAsync(0)
    if (source === 'model') {
      expect(inputs).toMatchObject([{ products: [{ cartIndex: 2, knowledge: { material: '织物' } }] }])
      expect(inputs[0]?.avoid).toContain('防水')
      expect(inputs[0]?.products[0]).not.toHaveProperty('price')
    } else {
      expect(engine.getState().pending.map(r => r.replyBody)).toEqual(['棉布'])
    }
  })

  it.each(['answers', 'model'] as const)('%s 换号后按新链接号提问仍拦截本机禁说词', async source => {
    const { ask, engine, state } = setup(source)
    state.snapshot = makeReplySnapshot({ ...book, entries: [
      { one: A, knowledge: {}, answers: [{ keywords: ['材质'], answer: '防水' }] }
    ] }, shops, 5)
    state.draft = '防水'
    engine.reportPage({ cart: [row(1, B), row(2, A), row(3, C)] })
    ask('2号什么材质')
    await vi.advanceTimersByTimeAsync(0)
    expect(engine.getState().pending).toHaveLength(0)
  })

  it.each(['answers', 'model'] as const)('%s 链接号和别名指向不同商品时不选任一店铺', source => {
    const { ask, inputs } = setup(source)
    expect(ask('1号和皮鞋发货时间一样吗')).toBeNull()
    expect(inputs).toHaveLength(0)
  })

  it('两款共用别名时允许用新链接号限定这个别名，分开问或另提一款仍不答', () => {
    const { ask, config, engine } = setup()
    config.products[0]!.aliases.push('皮鞋')
    config.products[1]!.aliases.push('马丁靴', '皮鞋垫')
    engine.reportPage({ cart: [row(1, A), row(2, A), row(3, C)] })
    expect(ask('2号的皮鞋什么时候发货')).toBeNull()
    engine.reportPage({ cart: [row(1, B), row(2, A), row(3, C)] })
    expect(ask('2号和皮鞋发货时间一样吗')).toBeNull()
    expect(ask('2号的皮鞋和马丁靴发货时间一样吗')).toBeNull()
    expect(ask('2号的皮鞋垫什么时候发货')).toBeNull()
    expect(ask('2号的皮鞋什么时候发货')?.replyText).toBe('当天发')
  })

  it('手动表没填商品 ID 只认核对过的同号商品，旧号换款不拿讲解款代答', () => {
    const { ask, config, engine } = setup()
    config.products[0]!.id = 'kb-1'
    engine.reportPage({ cart: [{ ...row(1, B), title: '另一款' }, row(2, A), row(3, C)] })
    expect(ask('白鞋什么材质')).toBeNull()
    engine.reportPage({ cart: [row(1, A), row(2, B), row(3, C)] })
    expect(ask('1号白鞋什么材质')?.replyText).toBe('棉布')
  })

  it('切回本机后模型沿用原来的同号核对，保留该号禁说词', async () => {
    const { ask, engine, inputs, state } = setup('model')
    state.snapshot = undefined
    engine.reportPage({ cart: [row(1, B), row(2, A), row(3, C)] })
    ask('1号和皮鞋什么材质')
    await vi.advanceTimersByTimeAsync(0)
    expect(inputs).toMatchObject([{ products: [{ cartIndex: 1 }], avoid: expect.arrayContaining(['防水']) }])
    expect(inputs[0]?.products[0]).not.toHaveProperty('price')
  })

  it.each(['answers', 'model'] as const)('%s 点名商品下架、缺编号、编号或序号重复时不答讲解款', source => {
    for (const rows of [[], [row(2)], [row(2, A), row(4, A)], [row(2, A), row(2, B)]]) {
      const { ask, inputs, engine } = setup(source)
      engine.reportPage({ cart: [row(1, B), ...rows, row(3, C)] })
      expect(ask('布鞋什么材质')).toBeNull()
      expect(inputs).toHaveLength(0)
    }
  })

  it('分不清店别只用共用回答，不能从商品绑定槽推测店别', () => {
    const { state, ask } = setup()
    state.snapshot = makeReplySnapshot(book, {}, 2)
    expect(ask('2号有什么颜色吗')).toBeNull()
    expect(ask('2号是什么材质')?.replyText).toBe('棉布')
  })

  it('没有指明商品且没有讲解，仅当本场商品都归属同一家才用店铺特答', () => {
    for (const [id, expected] of [[B, '三天内发'], [A, '隔天发'], [undefined, '隔天发']] as const) {
      const { engine, ask } = setup()
      engine.reportPage({ currentExplain: undefined, cart: [row(1, id), row(3, C)] })
      expect(ask('什么时候发货')?.replyText).toBe(expected)
    }
  })

  it.each(['answers', 'model'] as const)('%s 不拿讲解商品代替缺号、多号、歧义、未核实或只有手动表编号的商品', source => {
    const { ask, engine, inputs, config } = setup(source)
    for (const text of ['9号是什么材质', '1和2号材质一样吗', '42号是什么材质', '白鞋和皮鞋材质一样吗', '上一款什么材质']) expect(ask(text)).toBeNull()
    engine.reportPage({ cart: [row(1), row(2, B), row(2, C)] })
    for (const text of ['1号是什么材质', '2号是什么材质', '白鞋材质是什么']) expect(ask(text)).toBeNull()
    engine.reportPage({ cart: [], currentExplain: { ...row(3, C), unverifiedSince: Date.now() } })
    expect(ask('什么材质')).toBeNull()
    expect(ask('3号什么材质')).toBeNull()
    config.products[0]!.aliases = ['皮鞋']
    engine.reportPage({ cart: [row(1, A), row(3, C)], currentExplain: row(3, C) })
    expect(ask('皮鞋材质是什么')).toBeNull()
    expect(inputs).toHaveLength(0)
  })

  it('全场已读全，问的 42 号是鞋码，模型保留讲解款和完整千字资料', async () => {
    const { ask, inputs, state } = setup('model')
    const faq = '鞋'.repeat(996) + '宽脚加码'
    state.complete = true
    state.snapshot = makeReplySnapshot({ ...book, entries: [{ two: C, knowledge: { faq }, answers: [] }] }, shops, 2)
    ask('42号什么材质')
    await vi.advanceTimersByTimeAsync(0)
    expect(inputs[0]?.products[0]?.cartIndex).toBe(3)
    expect(buildReplyMessages(inputs[0]!)[1]?.content).toContain(faq)
  })

  it('手填资料中夹带长编号也不送模型', async () => {
    const { ask, state, inputs } = setup('model')
    state.snapshot = makeReplySnapshot({ ...book, text: `详情 ${A}` }, shops, 3)
    expect(ask('1号什么材质')).toBeNull()
    await vi.advanceTimersByTimeAsync(0)
    expect(inputs).toHaveLength(0)
  })

  it('模型只收到对应问题和商品的资料、价格、公开事实及禁说词', async () => {
    const { ask, inputs, engine } = setup('model')
    ask('1号材质是什么，什么时候发货')
    await vi.advanceTimersByTimeAsync(0)
    expect(inputs).toHaveLength(1)
    const input = inputs[0]!
    expect(input.answers.map(a => a.answer)).toEqual(['棉布', '当天发'])
    expect(input.products).toMatchObject([{ cartIndex: 1, price: 99, knowledge: { material: '织物' }, facts: [{ value: '加绒' }] }])
    expect(input.currentExplain).toBeUndefined()
    const request = JSON.stringify([input, buildReplyMessages(input)])
    for (const word of ['防水', '免运费', '终身退货', '真丝', '满额可用券']) expect(request).toContain(word)
    for (const word of [A, B, C, '测试观众甲', '旧', '亚麻', '有红色', '详情里有款式表', '细棉布', '三天内发', '隔天发', '其他商品内里']) expect(request).not.toContain(word)
    expect(engine.getState().pending[0]?.replyBody).toBe('面料是织物')
  })

  it('只给模型当前店铺的特答和这款的资料，不给被替换的共用回答', async () => {
    const { ask, inputs } = setup('model')
    ask('2号什么材质')
    await vi.advanceTimersByTimeAsync(0)
    expect(inputs[0]?.answers.map(a => a.answer)).toEqual(['细棉布', '三天内发', '有红色'])
    expect(inputs[0]?.products).toMatchObject([{ cartIndex: 2, knowledge: { material: '织物' } }])
  })

  it('同义问题由模型参考当款问答，关键词路径仍需要原词。优先保留命中的通用问答', async () => {
    const item = book.entries[0]!
    const answers = Array.from({ length: 60 }, (_, i) => ({ keywords: [`问题${i}`], answer: `说明${i}` }))
    answers[0] = { keywords: ['尺码'], answer: '宽脚选大一码' }
    const snapshot = makeReplySnapshot({ ...book, entries: [{ ...item, answers }] }, shops, 2)
    const keyword = setup()
    keyword.state.snapshot = snapshot
    expect(keyword.ask('1号脚宽怎么选')).toBeNull()
    const { state, ask, inputs } = setup('model')
    state.snapshot = snapshot
    ask('1号脚宽怎么选，什么时候发货')
    await vi.advanceTimersByTimeAsync(0)
    expect(inputs[0]?.answers).toHaveLength(60)
    expect(inputs[0]?.answers.slice(0, 2).map(a => a.answer)).toEqual(['当天发', '宽脚选大一码'])
  })

  it('高频建议也按共享商品答，换品后不把老问题套给新商品', () => {
    const { replier, engine } = setup()
    let say: (comment: PageComment) => void
    const assistant = createCommentAssistant({
      onComment: listener => { say = listener; return () => undefined },
      getAnswers: () => [], replier, hotThreshold: 2, tickMs: 0
    })
    for (const user of ['甲', '乙']) say!({ id: user, at: Date.now(), user, text: '这款什么材质' })
    expect(assistant.getState().hot[0]?.reply?.text).toBe('亚麻鞋面')
    engine.reportPage({ currentExplain: row(1, A) })
    assistant.refresh()
    expect(assistant.getState().hot[0]?.reply).toBeUndefined()
    assistant.stop()
  })

  it.each(['answers', 'model'] as const)('%s 拦截两边的商品和店铺禁说词', async source => {
    for (const word of ['防水', '免运费', '真丝', '终身退货']) {
      const { ask, state, engine, execute } = setup(source, 'auto')
      const item = book.entries[0]!
      state.snapshot = makeReplySnapshot({ ...book, entries: [{ ...item, answers: [{ keywords: ['材质'], answer: word }] }] }, shops, 2)
      state.draft = word
      ask('1号什么材质')
      await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
      expect(engine.getState().pending).toHaveLength(0)
      expect(execute).not.toHaveBeenCalled()
    }
  })

  it.each(['换品', '改库'] as const)('模型起草中%s，不出旧回复卡片', async change => {
    const { ask, engine, state, inputs } = setup('model')
    state.delay = 500
    const proposal = ask('什么材质')
    await vi.advanceTimersByTimeAsync(100)
    expect(inputs).toHaveLength(1)
    if (change === '换品') engine.reportPage({ currentExplain: row(1, A) })
    else state.snapshot = makeReplySnapshot({ ...book, text: '新规则' }, shops, 2)
    await vi.advanceTimersByTimeAsync(400)
    expect(proposal?.status()).toMatchObject({ final: true, label: expect.stringContaining('资料') })
    expect(engine.getState().pending).toHaveLength(0)
  })

  it('等待确认时切回本机，旧答复作废，本机标准答案仍可用', () => {
    const { ask, engine, state, execute } = setup()
    const proposal = ask('什么材质')
    expect(proposal?.replyText).toBe('亚麻鞋面')
    state.snapshot = undefined
    engine.confirm(proposal!.actionId)
    expect(execute).not.toHaveBeenCalled()
    expect(ask('什么材质')?.replyText).toBe('旧标准答案')
  })

  it.each(['换号', '改库', '未变'] as const)('倒数期间%s，执行器仅在原资料有效时发送', async change => {
    const { ask, engine, state, execute } = setup('model', 'auto')
    ask('1号是什么材质')
    await vi.advanceTimersByTimeAsync(0)
    expect(engine.getState().pending[0]?.status).toBe('countdown')
    if (change === '换号') engine.reportPage({ cart: [row(1, B), row(2, A)] })
    if (change === '改库') state.snapshot = makeReplySnapshot({ ...book, text: '新规则' }, shops, 3)
    await vi.advanceTimersByTimeAsync(COUNTDOWN_MS)
    expect(execute).toHaveBeenCalledTimes(change === '未变' ? 1 : 0)
    expect(engine.getState().recent[0]?.status).toBe(change === '未变' ? 'succeeded' : 'blocked')
  })
})
