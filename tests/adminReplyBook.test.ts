import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { afterEach, expect, it, vi } from 'vitest'

const html = readFileSync('admin/index.html', 'utf8')
const js = readFileSync('admin/admin.js', 'utf8')
const one = '80000000000000000001'
const two = '80000000000000000002'
const other = '90000000000000000003'
const catalog = [
  { id: one, peer: two, shop: 'one', skus: ['AA01'], title: '<img>棉鞋' },
  { id: two, peer: one, shop: 'two', skus: ['AA01'], title: '棉鞋' },
  { id: other, shop: null, skus: ['BB02'], conflict: true, title: '短靴' }
]
const book = { text: '共同规则', entries: [], answers: [] }
let dom: JSDOM
afterEach(() => dom.window.close())

async function openAdmin(devices: unknown[] = []) {
  dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' })
  const { window } = dom
  const { document } = window
  const style = document.createElement('style')
  style.textContent = readFileSync('admin/style.css', 'utf8')
  document.head.append(style)
  const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!
  const field = (selector: string) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!
  const fill = (selector: string, value: string) => {
    field(selector).value = value
    field(selector).dispatchEvent(new window.Event('input', { bubbles: true }))
  }
  const get = { rev: 'a', updatedAt: 100, book, catalog }
  const meta = { rev: get.rev, updatedAt: get.updatedAt, count: 0 }
  const saves: unknown[] = []
  const replies: Record<string, unknown> = { list: { devices, replyBook: meta }, getReplyBook: get }
  window.fetch = async (_, options) => {
    const payload = JSON.parse(String(options?.body))
    if (payload.action === 'saveReplyBook') {
      saves.push(payload)
      if (!replies.saveReplyBook) {
        meta.rev = 'b'
        return Response.json({ ...get, rev: meta.rev, book: payload.book })
      }
    }
    return Response.json(replies[payload.action])
  }
  for (const dialog of document.querySelectorAll('dialog')) Object.assign(dialog, {
    showModal() { dialog.setAttribute('open', '') },
    close(value = '') {
      dialog.returnValue = value
      dialog.removeAttribute('open')
      dialog.dispatchEvent(new window.Event('close'))
    }
  })
  const confirm = vi.fn(() => true)
  window.confirm = confirm
  let refresh!: () => Promise<void>
  window.setInterval = callback => { refresh = callback as typeof refresh; return 1 }
  window.eval(js)
  button('#openReplyBook').click()
  await vi.waitFor(() => expect(field('#replyRules').value).toBe(book.text))
  return { document, button, field, fill, confirm, saves, refresh, replies, meta }
}

it('未配对也能编辑两店规则、商品和分店问答，只有确认发布才提交整个草稿', async () => {
  const { button, fill, field, confirm, saves, document } = await openAdmin()
  fill('#replyRules', '节假日请先确认')
  button('#addReplyAnswer').click()
  fill('#replyAnswers [name=keywords]', '发货、 物流，快递')
  fill('#replyAnswers [name=answer]', '看订单')
  button('#replyAnswers summary').click()
  fill('#replyAnswers [name=two]', '次日发货')
  fill('#replySearch', 'aa01')
  const result = button('#replyCatalog button')
  expect(result.textContent).toContain('<img>棉鞋')
  expect(result.textContent).toContain('1 店 ' + one)
  expect(result.textContent).toContain('2 店 ' + two)
  expect(document.querySelector('img')).toBeNull()
  result.click()
  expect(dom.window.getComputedStyle(field('#replyGeneral')).display).toBe('none')
  expect(field('#replyOne').value).toBe(one)
  expect(field('#replyTwo').value).toBe(two)
  button('#replyKnowledge summary').click()
  const knowledge = { material: '棉', sizing: '标准', colors: '米白', season: '冬', sellingPoints: '保暖', faq: '可水洗', avoid: '防水' }
  for (const [key, value] of Object.entries(knowledge)) fill('#replyFields [name=' + key + ']', value)
  button('#addReplyAnswer').click()
  fill('#replyAnswers [name=keywords]', '尺码')
  button('#replyAnswers summary').click()
  fill('#replyAnswers [name=one]', '请看尺码表')
  button('#replyCommon').click()
  expect(dom.window.getComputedStyle(field('#replyGeneral')).display).not.toBe('none')
  expect(dom.window.getComputedStyle(field('#replyProduct')).display).toBe('none')
  expect(field('#replyAnswers [name=two]').value).toBe('次日发货')
  confirm.mockReturnValueOnce(false)
  button('#publishReplyBook').click()
  expect(saves).toEqual([])
  button('#publishReplyBook').click()
  expect(button('#publishReplyBook').disabled).toBe(true)
  await vi.waitFor(() => expect(button('#replyMeta').textContent).not.toContain('草稿'))
  expect(saves).toEqual([{
    action: 'saveReplyBook', rev: 'a',
    book: {
      text: '节假日请先确认',
      answers: [{ keywords: ['发货', '物流', '快递'], answer: '看订单', two: '次日发货' }],
      entries: [{ one, two, knowledge, answers: [{ keywords: ['尺码'], answer: '', one: '请看尺码表' }] }]
    }
  }])
})

it('配对变化时展示两店草稿与飞书对应关系，取消保留草稿，明确保留配对才重试发布', async () => {
  const { button, field, fill, replies, saves, document } = await openAdmin()
  fill('#replySearch', 'AA01')
  button('#replyCatalog button').click()
  button('#replyCommon').click()
  fill('#replyRules', '新的全店规则')
  const conflict = { one, two, expected: { one: other, two: '90000000000000000004' } }
  replies.saveReplyBook = { error: '请核对', bindingReview: { digest: 'review', conflicts: [conflict] } }
  button('#publishReplyBook').click()
  const review = () => document.querySelector('dialog#replyBindingReview[open]')
  await vi.waitFor(() => expect(review()).toBeTruthy())
  for (const id of [one, two, ...Object.values(conflict.expected)]) expect(review()?.textContent).toContain(id)
  button('#cancelReplyBindings').click()
  await vi.waitFor(() => expect(button('#publishReplyBook').disabled).toBe(false))
  expect(saves).toHaveLength(1)
  expect(field('#replyRules').value).toBe('新的全店规则')
  button('#publishReplyBook').click()
  await vi.waitFor(() => expect(review()).toBeTruthy())
  replies.saveReplyBook = { error: '知识库已更新' }
  button('#keepReplyBindings').click()
  await vi.waitFor(() => expect(button('#replyNotice').textContent).toContain('知识库已更新'))
  const draft = { text: '新的全店规则', entries: [{ one, two, knowledge: {}, answers: [] }], answers: [] }
  const save = { action: 'saveReplyBook', rev: 'a', book: draft }
  expect(saves).toEqual([save, save, { ...save, confirmBindings: 'review' }])
  expect(field('#replyRules').value).toBe('新的全店规则')
})

it('Mac 没有发布版时区分已缓存、首次等待、本机、旧客户端与离线设备', async () => {
  const devices = [
    { source: 'admin', rev: 'cached' }, { source: 'admin', rev: '' }, { source: 'local', rev: 'cached' },
    undefined, undefined, { source: 'admin', rev: 'cached', error: '同步失败' }
  ].map((replyBook, i) => ({
    id: String(i), name: String(i), online: i !== 4, seen: 1,
    data: { revision: '1', alerts: [], usage: [], replyBook }
  }))
  const { replies, button, refresh, document } = await openAdmin(devices)
  const meta = { rev: '', updatedAt: null, count: 0 }
  replies.list = { devices, replyBook: meta }
  await refresh()
  const states = () => [...document.querySelectorAll('#devices small:last-child')].map(el => el.textContent)
  expect(states()).toEqual(['使用上次同步的缓存版本', '等待发布，暂用本机', '使用本机', '请升级 Windows 客户端', '等待连接', '同步失败']
    .map(state => '评论知识库 · ' + state))
  replies.getReplyBook = { ...meta, book, catalog }
  button('#reloadReplyBook').click()
  await vi.waitFor(() => expect(button('#replyNotice').textContent).toContain('尚未发布'))
  expect(button('#replyNotice').textContent).not.toContain('继续使用本机')
  replies.list = { devices, replyBook: { ...meta, error: '无法读取' } }
  await refresh()
  expect(states()[0]).toContain('缓存')
  expect(button('#replyWarning').textContent).toContain('无法读取')
})

it('收起、切设备、轮询和发布失败保留草稿，版本冲突只能确认放弃后重读', async () => {
  const devices = ['admin', 'local'].map(source => ({
    id: source, name: source, seen: 1, online: true,
    data: { revision: '1', alerts: [], usage: [], knowledge: '本机', replyBook: { rev: 'a', source } }
  }))
  const { field, button, fill, refresh, meta, replies, confirm, saves } = await openAdmin(devices)
  expect(button('#devices').textContent).toMatch(/已同步.*使用本机/)
  fill('#replyRules', '不能丢')
  button('#closeReplyBook').click()
  button('#devices button:last-child').click()
  await refresh()
  button('#openReplyBook').click()
  expect(field('#knowledge').value).toBe('本机')
  expect(field('#replyRules').value).toBe('不能丢')
  const unload = () => dom.window.dispatchEvent(new dom.window.Event('beforeunload', { cancelable: true }))
  expect(unload()).toBe(false)
  replies.saveReplyBook = { error: '磁盘空间不足' }
  button('#publishReplyBook').click()
  await vi.waitFor(() => expect(button('#replyNotice').textContent).toContain('磁盘空间不足'))
  expect(field('#replyRules').value).toBe('不能丢')
  meta.rev = 'c'
  await refresh()
  expect(button('#replyWarning').textContent).toContain('更新')
  expect(button('#publishReplyBook').disabled).toBe(true)
  confirm.mockReturnValueOnce(false)
  button('#reloadReplyBook').click()
  expect(field('#replyRules').value).toBe('不能丢')
  replies.getReplyBook = { error: '读取失败' }
  button('#reloadReplyBook').click()
  await vi.waitFor(() => expect(button('#replyNotice').textContent).toContain('读取失败'))
  expect(field('#replyRules').value).toBe('不能丢')
  replies.getReplyBook = { rev: 'c', book: { ...book, text: '最新版' }, catalog }
  button('#reloadReplyBook').click()
  await vi.waitFor(() => expect(field('#replyRules').value).toBe('最新版'))
  expect(unload()).toBe(true)
  expect(saves).toHaveLength(1)
})

it('冲突商品不猜店铺，校验整个草稿，支持移除问答、商品和只填一家店', async () => {
  const { field, button, fill, saves, document } = await openAdmin()
  fill('#replySearch', 'BB02')
  expect(button('#replyCatalog').textContent).toContain('冲突')
  expect(document.querySelector('#replyCatalog button')).toBeNull()
  button('#addReplyEntry').click()
  fill('#replyOne', '01')
  button('#replyCommon').click()
  button('#publishReplyBook').click()
  expect(button('#replyNotice').textContent).toContain('15')
  expect(field('#replyOne').value).toBe('01')
  fill('#replyOne', one)
  button('#addReplyEntry').click()
  fill('#replyTwo', one)
  button('#publishReplyBook').click()
  expect(button('#replyNotice').textContent).toContain('属于')
  fill('#replyTwo', '')
  fill('#replyOne', one)
  button('#publishReplyBook').click()
  expect(button('#replyNotice').textContent).toContain('重复')
  button('#removeReplyEntry').click()
  button('#addReplyAnswer').click()
  fill('#replyAnswers [name=keywords]', '*')
  button('#publishReplyBook').click()
  expect(button('#replyNotice').textContent).toContain('关键词')
  fill('#replyAnswers [name=keywords]', '退换')
  fill('#replyAnswers [name=one]', '字'.repeat(51))
  button('#publishReplyBook').click()
  expect(button('#replyNotice').textContent).toContain('50')
  button('#replyAnswers button').click()
  expect(saves).toHaveLength(0)
  button('#publishReplyBook').click()
  expect(saves).toEqual([{ action: 'saveReplyBook', rev: 'a', book: { ...book, entries: [{ one, knowledge: {}, answers: [] }] } }])
})

it('手填单店按原样提交，发布后显示后台补齐的另一店 ID，清空需要确认', async () => {
  const { button, field, fill, replies, saves, confirm, meta } = await openAdmin()
  button('#addReplyEntry').click()
  fill('#replyOne', one)
  const entry = { one, knowledge: {}, answers: [] }
  replies.saveReplyBook = { rev: 'b', updatedAt: 200, book: { ...book, entries: [{ ...entry, two }] }, catalog }
  meta.rev = 'b'
  button('#publishReplyBook').click()
  await vi.waitFor(() => expect(field('#replyTwo').value).toBe(two))
  expect(saves).toEqual([{ action: 'saveReplyBook', rev: 'a', book: { ...book, entries: [entry] } }])
  button('#removeReplyEntry').click()
  fill('#replyRules', '')
  confirm.mockReturnValueOnce(false)
  button('#publishReplyBook').click()
  expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('清空'))
  expect(saves).toHaveLength(1)
  replies.saveReplyBook = { error: '版本已变化' }
  button('#publishReplyBook').click()
  await vi.waitFor(() => expect(button('#replyNotice').textContent).toContain('版本已变化'))
  expect(saves[1]).toEqual({ action: 'saveReplyBook', rev: 'b', book: { text: '', answers: [], entries: [] } })
})

it('跨店冲突 ID 提示仅使用共用回答，飞书变化后可以直接重新发布', async () => {
  const { button, field, fill, replies, saves } = await openAdmin()
  button('#addReplyEntry').click()
  fill('#replyTwo', other)
  expect(button('#replyConflict').hidden).toBe(false)
  button('#reloadReplyBook').click()
  await vi.waitFor(() => expect(button('#reloadReplyBook').disabled).toBe(false))
  expect(field('#replyRules').value).toBe(book.text)
  replies.saveReplyBook = { error: '已更新' }
  button('#publishReplyBook').click()
  expect(saves).toEqual([{ action: 'saveReplyBook', rev: 'a', book }])
})
