import { expect, it } from 'vitest'
import { cleanReplyBook, makeReplySnapshot, readReplySnapshot, type ReplyBook } from '@shared/replyBook'

const one = '3700000000000000001'
const two = '3700000000000000002'
const shops = { [one]: 'one', [two]: 'two' } as const
const empty: ReplyBook = { text: '', answers: [], entries: [] }
const qa = { keywords: ['尺码'], answer: '按日常尺码选' }
const entry = { one, two, knowledge: { sizing: '正码', avoid: '保价' }, answers: [qa] }
const book = { text: '按已知资料回复', answers: [{ ...qa, one: '一店回答' }], entries: [entry] }

it('空库可以发布，未确认的店铺保持未知', () => {
  expect(readReplySnapshot(makeReplySnapshot(empty, {}, 0))).toMatchObject({ updatedAt: 0, book: empty, shops: {} })
  expect(makeReplySnapshot(book, {}, 1).shops).toEqual({})
})

it('保留共用、分店覆盖和只填一家店的回答，按完整字符串保留相邻的大整数 ID', () => {
  const answer = '鞋'.repeat(49) + '👟'
  const raw = {
    ...book,
    entries: [
      { ...entry, answers: [{ keywords: [' 颜色 '], answer: '', two: answer }] },
      { two: '123456789012345', knowledge: {}, answers: [] }
    ]
  }
  const snapshot = makeReplySnapshot(raw, shops, 1)
  const restored = readReplySnapshot(JSON.parse(JSON.stringify(snapshot)))
  expect(restored.book.answers).toEqual(book.answers)
  expect(restored.book.entries).toEqual([
    { ...entry, answers: [{ keywords: ['颜色'], answer: '', two: answer }] }, raw.entries[1]
  ])
  expect(cleanReplyBook(restored.book)).toEqual(restored.book)
})

it('字段顺序和前后空白不改变版本，商品知识、归属和发布时间受版本校验保护', () => {
  const snapshot = makeReplySnapshot(book, shops, 1)
  const reordered = {
    entries: [{ knowledge: { avoid: '保价', sizing: ' 正码 ' }, answers: [qa], two, one }],
    answers: [{ one: '一店回答', answer: qa.answer, keywords: qa.keywords }], text: book.text
  }
  expect(snapshot.rev).toMatch(/^[a-f0-9]{64}$/)
  expect(readReplySnapshot({ ...snapshot, book: reordered, shops: { [two]: 'two', [one]: 'one' } })).toEqual(snapshot)
  for (const patch of [
    { rev: '' }, { rev: 'a'.repeat(64) }, { updatedAt: 2 }, { book: empty }, { shops: {} }, { extra: '无效' },
    { book: { text: '' } }
  ]) expect(() => readReplySnapshot({ ...snapshot, ...patch })).toThrow()
  for (const invalid of [{ [one]: 'three' }, { '1': 'one' }, [], { [one]: 'two' }]) {
    expect(() => readReplySnapshot({ ...snapshot, shops: invalid })).toThrow(/归属/)
  }
  for (const time of [-1, 1.2, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => makeReplySnapshot(book, shops, time)).toThrow(/时间/)
  }
})

it('拒绝旧格式、序号、价格、未知字段和缺失的必填项，不把输入带进报错', () => {
  const invalid = [
    null, [], { text: '旧知识库' }, { ...empty, price: '私密值' }, { ...empty, answers: null },
    { ...empty, answers: [{ ...qa, cartIndex: 1 }] },
    ...[{ ...entry, cartIndex: 1 }, { ...entry, knowledge: { price: '私密值' } },
      { one, knowledge: {} }, { one, answers: [] }, { one, knowledge: { sizing: 1 }, answers: [] }
    ].map(item => ({ ...empty, entries: [item] }))
  ]
  for (const value of invalid) expect(() => cleanReplyBook(value)).toThrow(/^(?!.*私密值).*(知识库|问答|商品)/)
})

it('商品 ID 必填且整库唯一，拒绝数字、短编号、前导零和跨店重复', () => {
  for (const id of [undefined, null, Number(one), '', '0' + one, '1'.repeat(14), '1'.repeat(23), one + ' ', 'kb-1']) {
    expect(() => cleanReplyBook({ ...empty, entries: [{ one: id, knowledge: {}, answers: [] }] })).toThrow(/商品 ID/)
  }
  for (const entries of [[{ ...entry, two: one }], [entry, { two: one, knowledge: {}, answers: [] }]]) {
    expect(() => cleanReplyBook({ ...empty, entries })).toThrow(/重复/)
  }
})

it('通用与商品问答都要求有效关键词和至少一项回答，每项不得超 50 字', () => {
  for (const bad of [
    { keywords: ['码'], one: '少了共用字段' }, { ...qa, answer: '  ' }, { ...qa, answer: '*' },
    { ...qa, one: '换\n行' }, { ...qa, two: '字'.repeat(51) }, { ...qa, answer: '👟'.repeat(51) },
    ...[[], [''], ['*'], [' ＊ '], [1], ['码', ' ']].map(keywords => ({ ...qa, keywords }))
  ]) {
    expect(() => cleanReplyBook({ ...empty, answers: [bad] })).toThrow()
    expect(() => cleanReplyBook({ ...empty, entries: [{ ...entry, answers: [bad] }] })).toThrow()
  }
})

it('限制规则、每项商品资料和每组问答的长度，不截断后保存', () => {
  const answers = Array(60).fill(qa)
  const full = { text: '字'.repeat(6000), answers, entries: [{ ...entry, knowledge: { material: '布'.repeat(1000) }, answers }] }
  expect(cleanReplyBook(full)).toEqual(full)
  expect(() => cleanReplyBook({ ...full, text: full.text + '字' })).toThrow(/6000/)
  expect(() => cleanReplyBook({ ...full, entries: [{ ...entry, knowledge: { faq: '字'.repeat(1001) } }] })).toThrow(/1000/)
  expect(() => cleanReplyBook({ ...full, answers: [...answers, qa] })).toThrow(/60/)
  expect(() => cleanReplyBook({ ...full, entries: [{ ...entry, answers: [...answers, qa] }] })).toThrow(/60/)
})

it('按 UTF-8 字节限制整本知识库和带归属、版本的快照', () => {
  const large = { ...empty, answers: [{ ...qa, keywords: ['字'.repeat(90000)] }] }
  expect(() => cleanReplyBook(large)).toThrow(/256/)
  const snapshot = makeReplySnapshot(book, {}, 1)
  const room = 256 * 1024 - Buffer.byteLength(JSON.stringify(snapshot))
  const atLimit = { ...book, answers: [{ ...book.answers[0]!, keywords: ['尺码' + 'x'.repeat(room)] }] }
  expect(() => makeReplySnapshot(atLimit, {}, 1)).not.toThrow()
  expect(() => makeReplySnapshot(atLimit, shops, 1)).toThrow(/256/)
  expect(() => readReplySnapshot({ ...snapshot, book: { ...book, text: book.text + ' '.repeat(room + 1) } })).toThrow(/256/)
})
