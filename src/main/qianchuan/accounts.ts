import type { AccountResult } from './types'

// https://open.oceanengine.com/labels/12/docs/1697467801357320
const endpoint = 'https://api.oceanengine.com/open_api/v1.0/qianchuan/shop/advertiser/list/'
const pageSize = 10
const validId = (id: unknown): id is string => typeof id === 'string' && /^[1-9]\d*$/.test(id)
const invalid = { ok: false, message: '千川返回的账户数据不完整，请稍后重试。' } as const

function failure(code: number): AccountResult {
  let message = '千川服务暂时不可用，请稍后重试。'
  if ([401, 40102, 40104].includes(code)) message = '千川授权无效或已过期，请重新授权测试店铺。'
  if ([403, 40002, 40118, 40119].includes(code)) message = '权限不足，请核对测试店铺授权和应用的千川账户列表权限。'
  if ([429, 40100, 40110, 61002].includes(code)) message = '千川查询已限流，请稍后再试。'
  if (code === 40000) message = '千川查询参数有误，请核对测试店铺 ID。'
  return { ok: false, message }
}

function parseAccounts(text: string, page: number): AccountResult {
  // 千川以 JSON 数字返回长 ID。用原始十进制文本，避免 JS 四舍五入后查错账户。
  const result = JSON.parse(text, (_key, value, context?: { source?: string }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) ? context?.source : value)
  if (!Number.isSafeInteger(result?.code)) return invalid
  if (result.code !== 0) return failure(result.code)

  const { list, adv_id_list: details, page_info: info } = result.data ?? {}
  const pages = info?.total_page
  if (!Number.isSafeInteger(pages) || pages < 0 || info.page !== page || page > Math.max(1, pages)) return invalid
  const names = new Map<string, string>()
  if (Array.isArray(details)) {
    for (const row of details) {
      if (typeof row?.adv_name === 'string') names.set(String(row.adv_id), row.adv_name)
    }
  }
  const ids = list ?? (Array.isArray(details) ? details.map(row => row?.adv_id) : undefined)
  if (!Array.isArray(ids) || ids.length > pageSize || (pages === 0 && ids.length > 0)) return invalid
  if (ids.length === 0 && (pages > 1 || info.total_number > 0 || names.size > 0)) return invalid
  const accounts = []
  for (const raw of ids) {
    if (typeof raw !== 'number' && typeof raw !== 'string') return invalid
    const id = String(raw)
    if (!validId(id)) return invalid
    accounts.push({ id, name: names.get(id) })
  }
  return { ok: true, accounts, page, pages }
}

export async function queryShopAccounts(shopId: string | undefined, token: string | undefined, page: unknown): Promise<AccountResult> {
  if (!shopId || !token?.trim()) return { ok: false, message: '尚未授权千川测试店铺，请联系管理员配置测试授权。' }
  if (!validId(shopId) || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1) {
    return { ok: false, message: '测试店铺 ID 或页码无效。' }
  }
  const params = new URLSearchParams({ shop_id: shopId, page: String(page), page_size: String(pageSize) })
  try {
    const response = await fetch(endpoint + '?' + params, {
      method: 'GET', headers: { 'Access-Token': token.trim() }, redirect: 'error', signal: AbortSignal.timeout(8000)
    })
    if (!response.ok) return failure(response.status)
    return parseAccounts(await response.text(), page)
  } catch (error) {
    if (error instanceof SyntaxError) return invalid
    return { ok: false, message: '无法连接千川服务，请检查网络后重试。' }
  }
}
