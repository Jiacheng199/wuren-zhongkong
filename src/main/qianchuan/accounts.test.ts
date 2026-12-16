import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { queryShopAccounts } from './accounts'

const request = vi.fn<typeof fetch>()
const token = 'fake-local-test-token'
const query = () => queryShopAccounts('321', token, 1)
const page_info = { page: 1, total_page: 1 }

beforeEach(() => {
  vi.stubGlobal('fetch', request.mockReset())
})
afterEach(() => { vi.unstubAllGlobals() })

it('没有测试授权或参数无效时不联网', async () => {
  expect(await queryShopAccounts('321', '', 1)).toMatchObject({ ok: false, message: expect.stringContaining('尚未授权') })
  expect((await queryShopAccounts('3&page=2', token, 1)).ok).toBe(false)
  for (const page of [0, -1, 1.5, '1', {}, NaN]) expect((await queryShopAccounts('321', token, page)).ok).toBe(false)
  expect(request).not.toHaveBeenCalled()
})

it('只向官方地址发送 GET，凭据只进请求头，保留长 ID 和名称', async () => {
  request.mockResolvedValue(new Response(`{"code":0,"data":{
    "list":[9007199254740993,42],
    "adv_id_list":[{"adv_id":9007199254740993,"adv_name":"测试","extra_permission":["QC_AWEME"]}],
    "page_info":{"page":2,"total_page":2}}}`))
  expect(await queryShopAccounts('9007199254740995', token, 2)).toEqual({
    ok: true, page: 2, pages: 2, accounts: [{ id: '9007199254740993', name: '测试' }, { id: '42' }]
  })
  expect(request).toHaveBeenCalledExactlyOnceWith(
    'https://api.oceanengine.com/open_api/v1.0/qianchuan/shop/advertiser/list/?shop_id=9007199254740995&page=2&page_size=10',
    { method: 'GET', headers: { 'Access-Token': token }, redirect: 'error', signal: expect.any(AbortSignal) })
})

it('区分空结果、账户明细和损坏的响应', async () => {
  for (const list of [[], [null], ['bad'], [[12]], [{}]]) {
    request.mockResolvedValueOnce(Response.json({ code: 0, data: { list, page_info } }))
    expect((await query()).ok).toBe(list.length === 0)
  }
  request.mockResolvedValueOnce(Response.json({ code: 0, data: { adv_id_list: [{ adv_id: 42 }], page_info } }))
  expect(await query()).toMatchObject({ ok: true, accounts: [{ id: '42' }] })
  request.mockResolvedValueOnce(Response.json({ code: 0, data: { list: [], page_info: { ...page_info, total_number: 3 } } }))
  expect((await query()).ok).toBe(false)
  for (const body of ['{}', 'not json', '{"code":0,"data":{"list":[]}}']) {
    request.mockResolvedValueOnce(new Response(body))
    expect((await query()).ok).toBe(false)
  }
})

it.each([[40102, '过期'], [40002, '权限不足'], [40110, '限流'], [50000, '服务暂时不可用']] as const)(
  '处理业务错误 %i，不透传原文', async (code, label) => {
    request.mockResolvedValue(Response.json({ code, message: token }))
    const result = await query()
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining(label) })
    expect(JSON.stringify(result)).not.toContain(token)
  })

it('处理 HTTP 拒绝、服务失败和超时，不自动重试', async () => {
  request.mockResolvedValueOnce(new Response(token, { status: 403 }))
    .mockResolvedValueOnce(new Response(token, { status: 503 }))
    .mockRejectedValueOnce(new DOMException(token, 'TimeoutError'))
  for (const label of ['权限不足', '服务暂时不可用', '无法连接']) {
    const result = await query()
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining(label) })
    expect(JSON.stringify(result)).not.toContain(token)
  }
  expect(request).toHaveBeenCalledTimes(3)
})
