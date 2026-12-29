/**
 * 口令复核模型（2026-12-14 用户定，CLAUDE.md 第 3 条的例外）：规则在一句话里找到“N 号链接”这类候选号码时，
 * 问一次模型“主播是不是真要讲这个品”。仍然不按商品名识别：模型只能在规则找到的候选号码里选。
 *
 * - 发给模型的只有：这句话（很长时只有号码附近的一段）、之前最近几句的文字、候选号码、正在讲解的序号、规则自己的判断。
 *   不带音频、账号、店铺 ID、商品表、知识库。
 * - 主播常常一口气说一分多钟不断句，等说完再问就太慢了，所以话没说完也会问（partial）。这时多给模型一个选择：
 *   后半句才定得下来的答 "wait": true，调用方再多听几个字问第二次；第二次必须定。
 * - 只让模型输出一小段 JSON：{ "explain": true|false, "cartIndex": 数字, "why": "不超过 20 字" }。
 *   explain 不是布尔、cartIndex 不在候选里、JSON 解析不了，都算模型出错（调用方按规则走）。
 * - OpenAI 兼容的 chat/completions；地址、模型名、密钥和回复评论共用（src/main/config/modelApi）。
 *   temperature 0、max_tokens 小、不开流式、不让模型先“思考”。密钥只放在请求头里，不进返回值、事件和报错文字。
 * - 超时（默认 1500 毫秒）用注入的定时器，到点中止请求。
 * - 答没答上来报给 api.onCall，config/modelHealth.ts 记着，用来告警和告诉运营为什么。
 */
import { ModelHttpError, ONLY_THOUGHT, causeText, isErrorBody, noThinkingOptions, onlyThought, recordLost, recordUsage, reportCall, usableApi, type FetchLike, type ModelApi } from '../comments/model'
import { realTimers, type Timers } from './asr/types'

export interface IntentJudgeInput {
  /** 这句话（很长时只有号码附近的一段） */
  text: string
  /** 这句话还没说完，允许模型答“还看不出来” */
  partial?: boolean
  /** 之前最近几句（旧的在前） */
  context: string[]
  /** 规则找到的候选号码 */
  candidates: number[]
  /** 正在讲解的序号（拿得到才有） */
  current?: number
  /** 规则自己的判断 */
  rule: { explain: boolean; cartIndex?: number; reason?: string }
}

export type IntentJudgeOutcome =
  | { ok: true; explain: boolean; cartIndex?: number; /** 话没说完，还看不出来 */ wait?: true; why: string; ms: number }
  | { ok: false; kind: 'timeout' | 'error' | 'invalid'; error: string; ms: number; /** 接口返回的 HTTP 状态 */ status?: number }
  | { ok: false; kind: 'aborted' | 'notConfigured'; error: string; ms: number }

export interface IntentJudgeOptions {
  getModelApi: () => ModelApi | undefined
  fetch?: FetchLike
  /** 默认 1500 毫秒 */
  timeoutMs?: number
  timers?: Timers
  /** 默认 80 */
  maxTokens?: number
}

export interface IntentJudge {
  /** 接口填全了没有 */
  configured(): boolean
  /** 问一次。不会抛错：出错、超时、被中止都在返回值里。firstAt：同号接着说时第一句是几点问的，时间接着它算；不传就从头算 */
  judge(input: IntentJudgeInput, signal?: AbortSignal, firstAt?: number): Promise<IntentJudgeOutcome>
}

export const INTENT_SYSTEM_PROMPT = [
  '你在帮抖音直播间判断：主播刚说的这句话，是不是要现在讲解（切到）某个号码的商品链接。',
  '以下情况算 explain=true：',
  '1. 明确发起切品或开讲：主播要开始介绍、讲解、展示、切到这个链接（“我们来看 8 号链接”“来 5 号链接”“给大家讲解 3 号链接”“看 5 号这双”）。',
  '2. 持续讲品中切品：如果“正在讲解”的不是该号码，且结合“之前几句”和“这句话”，主播已经实际开始展开介绍该链接的款式、材质、尺码、上脚/上身效果、价格或卖点（包括自问自答式或边回答边展开介绍，如“5 号链接加绒吗？5 号这款是加绒的，牛反绒材质……”“5 号链接多少钱？今天直播间拍只要 199”），也应判 explain=true 并选该号码。',
  '以下情况算 explain=false：',
  '3. 感谢下单、播报订单：“感谢某某下单 8 号链接”“8 号链接又出单了”。',
  '4. 只是简短向观众确认或复述观众的问题，没有展开介绍商品：“你问的是 8 号链接吗”“有宝宝问 8 号链接多少钱”。',
  '5. 说已经讲完、卖完、下架、补货、稍后或以后再讲：“8 号链接讲完了”“8 号链接卖完了”“讲完 1 号再讲 5 号”。',
  '6. 只是顺口提到或拿来对比一下，没有要切过去讲解的意思。',
  '规则的判断仅供参考：结合上下文主播明显已转到介绍该号商品时判 explain=true；属于上述不讲情况或确实拿不准时判 explain=false。',
  '一句话里有好几个号码时，选主播现在要讲的那一个；cartIndex 只能从给你的候选号码里选，不能自己编号码。',
  '只输出一行 JSON，不要别的文字：{"explain": true 或 false, "cartIndex": 候选里的数字, "why": "不超过 20 个字的原因"}'
].join('\n')

/** 话没说完时加的一段 */
export const INTENT_PARTIAL_PROMPT = [
  '注意：主播这句话还没说完，后面还有。只按已经说出来的判断，不要替主播往下编：',
  '- 已经看得出是在切到、介绍这个号码：explain=true。',
  '- 已经看得出属于上面不讲的情况：explain=false。',
  '- 要听到后半句才定得下来（后面可能是“卖完了”“……吗”“讲完了”“先不讲”）：输出 {"explain": false, "wait": true, "why": "原因"}，不要猜。'
].join('\n')

export function buildIntentMessages(input: IntentJudgeInput): { role: 'system' | 'user'; content: string }[] {
  const lines = [
    input.context.length > 0 ? `之前几句：\n${input.context.map((t) => `- ${t}`).join('\n')}` : '之前几句：（没有）',
    `这句话${input.partial ? '（还没说完）' : ''}：${input.text}`,
    `候选号码：${input.candidates.join('、')}`,
    `正在讲解：${input.current !== undefined ? `${input.current} 号` : '不知道'}`,
    `规则的判断：${input.rule.explain ? `要讲 ${input.rule.cartIndex} 号` : `不讲${input.rule.reason ? `（${input.rule.reason}）` : ''}`}`
  ]
  return [
    { role: 'system', content: input.partial ? `${INTENT_SYSTEM_PROMPT}\n${INTENT_PARTIAL_PROMPT}` : INTENT_SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') }
  ]
}

/** 解析模型输出；不合规返回 undefined。容忍外面包了 ```json 代码块 */
export function parseIntentOutput(raw: string, candidates: number[], partial = false): { explain: boolean; cartIndex?: number; wait?: true; why: string } | undefined {
  const m = /\{[\s\S]*\}/.exec(raw)
  if (!m) return undefined
  let obj: unknown
  try {
    obj = JSON.parse(m[0])
  } catch {
    return undefined
  }
  if (!obj || typeof obj !== 'object') return undefined
  const o = obj as Record<string, unknown>
  if (typeof o['explain'] !== 'boolean') return undefined
  const why = typeof o['why'] === 'string' ? o['why'].trim().slice(0, 40) : ''
  if (partial && o['wait'] === true) return { explain: false, wait: true, why }
  const n = typeof o['cartIndex'] === 'string' && /^\d+$/.test(o['cartIndex']) ? Number(o['cartIndex']) : o['cartIndex']
  if (!o['explain']) {
    // 不讲时 cartIndex 可以不给（有的模型写成 0 或空的）；给了也得在候选里
    if (n === undefined || n === null || n === 0 || n === '') return { explain: false, why }
    return typeof n === 'number' && candidates.includes(n) ? { explain: false, cartIndex: n, why } : undefined
  }
  if (typeof n !== 'number' || !Number.isInteger(n) || !candidates.includes(n)) return undefined
  return { explain: true, cartIndex: n, why }
}

export function createIntentJudge(options: IntentJudgeOptions): IntentJudge {
  const timers = options.timers ?? realTimers
  const timeoutMs = options.timeoutMs ?? 1500
  const maxTokens = options.maxTokens ?? 80
  const doFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init))
  const current = (): ReturnType<typeof usableApi> => {
    try {
      return usableApi(options.getModelApi())
    } catch {
      return undefined
    }
  }
  /** 报错文字里万一带了密钥、主播的原话（可能念到昵称），抹掉 */
  const scrub = (text: string, key: string, said: string[]): string =>
    said.filter((s) => s.length >= 4).reduce((t, s) => t.split(s).join('…'), key ? text.split(key).join('***') : text).slice(0, 160)

  return {
    configured: () => current() !== undefined,
    async judge(input, signal, firstAt) {
      const started = timers.now()
      // 同号重复说时，用新句复核，但不从头再等一个超时周期。
      const remaining = Math.max(0, timeoutMs - Math.max(0, started - (firstAt ?? started)))
      const ms = (): number => timers.now() - started
      const api = current()
      if (!api) return { ok: false, kind: 'notConfigured', error: '口令复核模型的接口没配', ms: 0 }
      if (signal?.aborted) return { ok: false, kind: 'aborted', error: '被后一句取代', ms: 0 }
      /** 答没答上来都报一声（被取消的不报） */
      const done = (r: Exclude<IntentJudgeOutcome, { kind: 'aborted' | 'notConfigured' }>): IntentJudgeOutcome => {
        // 同号接着说、只剩一小截时间的：没答完不能说明模型慢，不算
        if (r.ok || r.kind !== 'timeout' || remaining >= timeoutMs) reportCall(api, 'explain', r, timeoutMs)
        return r
      }
      const ctrl = new AbortController()
      let timedOut = false
      const onAbort = (): void => ctrl.abort()
      signal?.addEventListener('abort', onAbort)
      const timer = timers.setTimeout(() => {
        timedOut = true
        ctrl.abort()
      }, remaining)
      // 请求不理会中止信号也不能一直等：和“中止”赛跑
      const aborted = new Promise<never>((_, reject) => {
        if (ctrl.signal.aborted) reject(new Error('aborted'))
        ctrl.signal.addEventListener('abort', () => reject(new Error('aborted')))
      })
      aborted.catch(() => undefined)
      const race = <T>(p: Promise<T>): Promise<T> => Promise.race([p, aborted])
      try {
        const res = await race(doFetch(api.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${api.key}` },
          body: JSON.stringify({ model: api.model, ...noThinkingOptions(api), messages: buildIntentMessages(input), temperature: 0, max_tokens: maxTokens, stream: false }),
          signal: ctrl.signal
        }))
        const raw = await race(res.text())
        if (ctrl.signal.aborted) throw new Error('aborted')
        const failed = (): Error => new ModelHttpError(res.status, scrub(raw.replace(/\s+/g, ' ').trim(), api.key, [input.text, ...input.context]))
        if (!res.ok) throw failed()
        let body: { choices?: { message?: { content?: unknown } }[] }
        try {
          body = (JSON.parse(raw) ?? {}) as typeof body
        } catch {
          recordUsage(api, undefined, 'explain')
          return done({ ok: false, kind: 'invalid', error: '接口返回的不是 JSON', ms: ms() })
        }
        recordUsage(api, body, 'explain')
        if (onlyThought(body.choices?.[0]?.message)) return done({ ok: false, kind: 'invalid', error: ONLY_THOUGHT, ms: ms() })
        const content = body.choices?.[0]?.message?.content
        if (typeof content !== 'string' && isErrorBody(body)) throw failed()
        if (typeof content !== 'string') return done({ ok: false, kind: 'invalid', error: '接口返回的格式不对（没有 choices[0].message.content）', ms: ms() })
        const parsed = parseIntentOutput(content, input.candidates, input.partial)
        if (!parsed) return done({ ok: false, kind: 'invalid', error: '模型的回答不合规（不是要求的 JSON，或号码不在候选里）', ms: ms() })
        return done({ ok: true, ...parsed, ms: ms() })
      } catch (err) {
        recordLost(api, err, 'explain')
        if (timedOut) return done({ ok: false, kind: 'timeout', error: `超过 ${timeoutMs} 毫秒没答`, ms: ms() })
        if (signal?.aborted) return { ok: false, kind: 'aborted', error: '被后一句取代', ms: ms() }
        return done({ ok: false, kind: 'error', error: scrub(causeText(err), api.key, []), ms: ms(), ...(err instanceof ModelHttpError ? { status: err.status } : {}) })
      } finally {
        timers.clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
    }
  }
}
