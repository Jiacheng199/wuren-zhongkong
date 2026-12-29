/**
 * AI 模型接口的两个“试一下”（运营在“AI 模型”页手动点才会发请求）：
 * - list：向接口读可用的模型名（GET {地址}/models，OpenAI 兼容格式）。
 * - test：按用途测试。回复评论发一个最小的请求；判断主播意思用真实的提示词问一句现编的话，1.5 秒内答对才算通过，
 *   没答完就多等一会儿，告诉运营它到底要多久。
 *
 * 密钥只放在请求头里；返回的说明里不带密钥，也不带服务器返回的原文（测试里的报错原文由模型客户端截短并抹掉密钥）。
 */
import type { ModelApiStatus, ModelApiTestResult, ModelListResult, ModelPurpose } from '@shared/types'
import { testReplyModel, type FetchLike, type ModelApi } from '../comments/model'
import { createIntentJudge, type IntentJudgeInput } from '../voice/intentJudge'
import { MAX_MODEL, type ModelApiConnection, type ModelApiStore } from './modelApi'
import { describeFailure } from './modelHealth'

export const LIST_TIMEOUT_MS = 8000
/** 返回体最多读这么多字节，超了就不读了 */
export const LIST_MAX_BYTES = 4 * 1024 * 1024
/** 最多列出多少个模型 */
export const LIST_MAX_MODELS = 500
/** 和直播时判断主播意思的超时一致：超过这个就算没通过 */
export const INTENT_TIMEOUT_MS = 1500
/** 试一下时多等一会儿，好说清它到底要多久；直播时不会等这么久 */
export const INTENT_TEST_WAIT_MS = 10_000

export type ListFetch = (url: string, init: { method: 'GET'; headers: Record<string, string>; redirect: 'manual'; signal: AbortSignal }) => Promise<Response>

const MANUAL = '可以直接手填模型名'

/** 地址填到 /v1 或填了完整的 /chat/completions 都行。不是 https 返回 undefined */
export function modelsUrl(raw: string): string | undefined {
  try {
    const u = new URL(raw.trim())
    if (u.protocol !== 'https:') return undefined
    u.search = ''
    u.hash = ''
    u.pathname = `${u.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '')}/models`
    return u.href
  } catch {
    return undefined
  }
}

class TooLargeError extends Error {}

/** 边读边数，超过上限就断开，不把整个返回体收进内存 */
async function readLimited(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      reader.cancel().catch(() => undefined)
      throw new TooLargeError()
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 从返回体里取模型名；不是 {data:[{id}]} 返回 undefined */
function parseModelIds(text: string): string[] | undefined {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return undefined
  }
  const data = (body as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) return undefined
  const ids = data
    .map((m: unknown) => (m as { id?: unknown } | null)?.id)
    .filter((id): id is string => typeof id === 'string')
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && id.length <= MAX_MODEL && !/[\u0000-\u001f\u007f]/.test(id))
  return [...new Set(ids)].sort()
}

function httpProblem(status: number): string {
  if (status === 401 || status === 403) return `密钥不对或没有权限（HTTP ${status}）`
  // 状态 0 是浏览器式的“不透明跳转”
  if (status === 0 || (status >= 300 && status < 400)) return `接口要跳转到别的地址，为了不把密钥带过去，没有跟着走。请检查接口地址，或者${MANUAL}`
  if (status === 404 || status === 405 || status === 501) return `这个接口不支持读模型列表（HTTP ${status}），${MANUAL}；也检查一下地址是不是填到了 /v1`
  if (status === 429) return '请求太频繁或额度用完了（HTTP 429），稍后再试'
  return `接口报错（HTTP ${status}），稍后再试，或者${MANUAL}`
}

/** 读模型列表。不会抛错，没读到的原因在 message 里 */
export async function fetchModelList(
  conn: ModelApiConnection,
  options: { fetch?: ListFetch; timeoutMs?: number; maxBytes?: number } = {}
): Promise<ModelListResult> {
  const fail = (message: string): ModelListResult => ({ ok: false, models: [], message })
  const timeoutMs = options.timeoutMs ?? LIST_TIMEOUT_MS
  const doFetch: ListFetch = options.fetch ?? ((url, init) => fetch(url, init))
  const url = modelsUrl(conn.url)
  if (!url) return fail('接口地址要以 https:// 开头')
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  // 请求不理会中止信号也不能一直等：和超时赛跑
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('timeout'))
      controller.abort()
    }, timeoutMs)
  })
  const request = async (): Promise<ModelListResult> => {
    const res = await doFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${conn.key}` },
      redirect: 'manual',
      signal: controller.signal
    })
    if (!res.ok) {
      res.body?.cancel().catch(() => undefined)
      return fail(httpProblem(res.status))
    }
    const ids = parseModelIds(await readLimited(res, options.maxBytes ?? LIST_MAX_BYTES))
    if (!ids) return fail(`这个接口不支持读模型列表（返回的格式不对），${MANUAL}`)
    if (ids.length === 0) return fail(`接口没有列出可用的模型，${MANUAL}`)
    if (ids.length > LIST_MAX_MODELS) return { ok: true, models: ids.slice(0, LIST_MAX_MODELS), message: `模型太多，只列出前 ${LIST_MAX_MODELS} 个，其他的${MANUAL}` }
    return { ok: true, models: ids }
  }
  try {
    const running = request()
    running.catch(() => undefined)
    return await Promise.race([running, timeout])
  } catch (e) {
    if (controller.signal.aborted) return fail(`超时：${Math.round(timeoutMs / 1000)} 秒没有回应`)
    if (e instanceof TooLargeError) return fail(`接口返回的内容太大，没有读完，${MANUAL}`)
    // 报错原文里可能带请求头，不往外带
    return fail('连不上接口，检查网络和接口地址')
  } finally {
    clearTimeout(timer)
  }
}

/** 判断主播意思的测试题：现编的一句话，正确答案是“要讲 3 号” */
const INTENT_SAMPLE: IntentJudgeInput = {
  text: '我们来看 3 号链接',
  context: [],
  candidates: [3],
  rule: { explain: true, cartIndex: 3 }
}

const FALLBACK = '直播时答不上来会按规则走'

export async function testIntentModel(api: ModelApi, options: { fetch?: FetchLike } = {}): Promise<ModelApiTestResult> {
  const judge = createIntentJudge({ getModelApi: () => ({ ...api, testing: true }), timeoutMs: INTENT_TEST_WAIT_MS, ...(options.fetch ? { fetch: options.fetch } : {}) })
  const r = await judge.judge(INTENT_SAMPLE)
  const { ms } = r
  const limit = `${INTENT_TIMEOUT_MS / 1000} 秒`
  if (r.ok) {
    if (ms > INTENT_TIMEOUT_MS) return { ok: false, message: `太慢：接口是通的，但用了 ${ms} 毫秒，要在 ${limit}内答完。${FALLBACK}，换个更快的模型`, ms }
    if (r.explain && r.cartIndex === 3) return { ok: true, message: `通了，答对了，用时 ${ms} 毫秒。直播时超过 ${limit}没答会按规则走`, ms }
    return { ok: false, message: `接口通了（用时 ${ms} 毫秒），但答错了：“${INTENT_SAMPLE.text}”应该判断为要讲 3 号。建议换个模型`, ms }
  }
  if (r.kind === 'timeout') return { ok: false, message: `等了 ${INTENT_TEST_WAIT_MS / 1000} 秒都没答：连不上，或者这个模型太慢（要在 ${limit}内答完）。${FALLBACK}，换个更快的模型再试`, ms }
  if (r.kind === 'invalid') return { ok: false, message: `接口有回应（用时 ${ms} 毫秒），但回答用不了：${r.error}。${describeFailure({ kind: 'invalid', error: r.error }, ms).fix}。${FALLBACK}`, ms }
  if (r.kind === 'notConfigured') return { ok: false, message: '接口没填好：地址要以 https:// 开头，模型名和密钥都要填', ms }
  const status = 'status' in r ? r.status : undefined
  const { why, fix } = describeFailure({ kind: 'error', error: r.error, ...(status ? { status } : {}) }, ms)
  return { ok: false, message: `没通：${why}。${fix}`, ms }
}

/** 还缺什么：返回给运营看的一句话；都填了返回 undefined。不传 purpose 时不看模型名 */
export function missingItem(status: ModelApiStatus, purpose?: ModelPurpose): string | undefined {
  if (!status.url) return '还没填接口地址，填好保存后再试'
  if (purpose && !(status.model || (purpose === 'intent' && status.intentModel))) {
    return `还没填“${purpose === 'intent' ? '判断口令和播素材' : '评论回复'}”用的模型名，填好保存后再试`
  }
  if (!status.hasKey) {
    return status.useAsrKey ? '选了用语音服务密钥，但语音服务密钥还没填，到“这台电脑”里填好后再试' : '还没填 API Key，填好保存后再试'
  }
  return undefined
}

export interface ModelProbe {
  list(): Promise<ModelListResult>
  test(purpose: ModelPurpose): Promise<ModelApiTestResult>
}

/** 都用已保存的设置；没填全时说清缺哪一项，不发请求 */
export function createModelProbe(options: { store: ModelApiStore; listFetch?: ListFetch; chatFetch?: FetchLike }): ModelProbe {
  const { store, listFetch, chatFetch } = options
  const chat = chatFetch ? { fetch: chatFetch } : {}
  // 有的密钥粘贴时混进了中文或换行，这种根本发不出去，报错又容易被当成网络问题
  const badKey = (key: string): string | undefined => (/^[\x21-\x7e]+$/.test(key) ? undefined : '密钥里有空格、换行或中文，请重新粘贴保存')
  return {
    async list() {
      const conn = store.getConnection()
      const problem = missingItem(store.getStatus()) ?? (conn ? badKey(conn.key) : '还没填好接口地址和密钥')
      if (problem || !conn) return { ok: false, models: [], message: problem ?? '' }
      return fetchModelList(conn, listFetch ? { fetch: listFetch } : {})
    },
    async test(purpose) {
      const api = store.getEffective(purpose)
      const problem = missingItem(store.getStatus(), purpose) ?? (api ? badKey(api.key) : '还没填好接口地址、模型名和密钥')
      if (problem || !api) return { ok: false, message: problem ?? '' }
      return purpose === 'intent' ? testIntentModel(api, chat) : testReplyModel(api, chat)
    }
  }
}
