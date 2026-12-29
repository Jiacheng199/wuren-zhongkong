/**
 * 播素材的“是不是真要播”模型判断（CLAUDE.md 第 28 条，2026-12-16 定；开关和选模型由集成会话做）。
 *
 * 主播的话命中了某条素材的触发词时（只有这时才问），把这句话、之前几句（30 秒内最多 5 句）、素材名称、
 * 命中的触发词发给模型，问“是不是真要播”。模型只能决定命中的这一条播还是不播，不能挑别的素材。
 *
 * - 发给模型的只有上面这些文字；不带音频、账号、店铺 ID、商品表。
 * - 只让模型输出一行 JSON：{ "play": true|false, "why": "不超过 20 字" }；不合规算出错。
 * - 调用方（controller）按结果走：模型说不播就不播；超时（默认 1.5 秒）、出错、没填接口按原来的规则直接播。
 * - OpenAI 兼容的 chat/completions，地址、模型名、密钥用开播配置“AI 模型”里“判断主播意思”那一份（集成会话传进来）。
 *   temperature 0、max_tokens 小、不开流式、不让模型先“思考”。密钥只放请求头，不进返回值和报错文字。
 * - 答没答上来报给 api.onCall，config/modelHealth.ts 记着，用来告警和告诉运营为什么。
 * 照 src/main/voice/intentJudge.ts（讲解口令的复核）的做法写，两边各管各的。
 */
import { ModelHttpError, ONLY_THOUGHT, causeText, isErrorBody, noThinkingOptions, onlyThought, recordLost, recordUsage, reportCall, usableApi, type FetchLike, type ModelApi } from '../comments/model'
import { realTimers, type Timers } from './controller'

export interface MediaJudgeInput {
  /** 这句话（说到触发词就播时可能是半句） */
  text: string
  /** 这句话是不是还没说完（中间结果） */
  partial: boolean
  /** 之前几句（旧的在前，30 秒内最多 5 句） */
  context: string[]
  cueName: string
  trigger: string
}

export type MediaJudgeOutcome =
  | { ok: true; play: boolean; why: string; ms: number }
  | { ok: false; kind: 'timeout' | 'error' | 'invalid'; error: string; ms: number; /** 接口返回的 HTTP 状态 */ status?: number }
  | { ok: false; kind: 'aborted' | 'notConfigured'; error: string; ms: number }

export interface MediaJudge {
  /** 接口填全了没有 */
  configured(): boolean
  /** 问一次。不会抛错：出错、超时、被中止都在返回值里 */
  judge(input: MediaJudgeInput, signal?: AbortSignal): Promise<MediaJudgeOutcome>
}

export interface MediaJudgeOptions {
  getModelApi: () => ModelApi | undefined
  fetch?: FetchLike
  /** 默认 1500 毫秒 */
  timeoutMs?: number
  timers?: Timers
  /** 默认 60 */
  maxTokens?: number
}

export const MEDIA_JUDGE_SYSTEM_PROMPT = [
  '你在帮抖音直播间判断：主播刚说的话里出现了某段预留素材的触发词，主播是不是真的要现在播这段素材。',
  '素材是提前准备好的一段声音或短视频，比如主播说“帮她备注加急”时播“已备注加急”，主播说“我去趟洗手间”时播一段离开时的视频。',
  '要区分这几种情况：',
  '1. 真要播：主播在吩咐、在做这件事，或者正要离开、明确要求播放（“帮这位宝宝备注加急”“我去趟洗手间马上回来”“播一下上脚效果视频”）。',
  '2. 否定或不需要：“不用加急”“这个不用备注”“先不看了”。',
  '3. 在回答或复述观众的问题：“有宝宝问能不能加急”“加急要另外付钱吗”。',
  '4. 讲过去的事、讲规则、举例子，没有要现在做的意思：“上次给大家加急过”“加急一般第二天发”。',
  '5. 给观众展示实物：“首先给大家看鞋面”“看一下这双鞋的细节”“展示一下上脚效果”。只是在展示或讲解商品，即使提到素材类型也不播。',
  '只有第 1 种算 play=true；拿不准就 play=false。',
  '“这句话还没说完”时，按已经说出来的部分判断。',
  '只输出一行 JSON，不要别的文字：{"play": true 或 false, "why": "不超过 20 个字的原因"}'
].join('\n')

export function buildMediaJudgeMessages(input: MediaJudgeInput): { role: 'system' | 'user'; content: string }[] {
  const lines = [
    input.context.length > 0 ? `之前几句：\n${input.context.map((t) => `- ${t}`).join('\n')}` : '之前几句：（没有）',
    `这句话${input.partial ? '（还没说完）' : ''}：${input.text}`,
    `素材：${input.cueName}`,
    `命中的触发词：${input.trigger}`
  ]
  return [
    { role: 'system', content: MEDIA_JUDGE_SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') }
  ]
}

/** 解析模型输出；不合规返回 undefined。容忍外面包了 ```json 代码块 */
export function parseMediaJudgeOutput(raw: string): { play: boolean; why: string } | undefined {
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
  if (typeof o['play'] !== 'boolean') return undefined
  return { play: o['play'], why: typeof o['why'] === 'string' ? o['why'].trim().slice(0, 40) : '' }
}

export function createMediaJudge(options: MediaJudgeOptions): MediaJudge {
  const timers = options.timers ?? realTimers
  const timeoutMs = options.timeoutMs ?? 1500
  const maxTokens = options.maxTokens ?? 60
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
    async judge(input, signal) {
      const started = timers.now()
      const ms = (): number => timers.now() - started
      const api = current()
      if (!api) return { ok: false, kind: 'notConfigured', error: '“判断主播意思”的模型接口没填', ms: 0 }
      if (signal?.aborted) return { ok: false, kind: 'aborted', error: '已经停止', ms: 0 }
      /** 答没答上来都报一声（被取消的不报） */
      const done = (r: Exclude<MediaJudgeOutcome, { kind: 'aborted' | 'notConfigured' }>): MediaJudgeOutcome => {
        reportCall(api, 'media', r, timeoutMs)
        return r
      }
      const ctrl = new AbortController()
      let timedOut = false
      const onAbort = (): void => ctrl.abort()
      signal?.addEventListener('abort', onAbort)
      const timer = timers.setTimeout(() => {
        timedOut = true
        ctrl.abort()
      }, timeoutMs)
      // 请求不理会中止信号也不能一直等：和“中止”赛跑
      const aborted = new Promise<never>((_, reject) => {
        if (ctrl.signal.aborted) reject(new Error('aborted'))
        ctrl.signal.addEventListener('abort', () => reject(new Error('aborted')))
      })
      aborted.catch(() => undefined)
      const race = <T>(p: Promise<T>): Promise<T> => Promise.race([p, aborted])
      try {
        const res = await race(
          doFetch(api.endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${api.key}` },
            body: JSON.stringify({ model: api.model, ...noThinkingOptions(api), messages: buildMediaJudgeMessages(input), temperature: 0, max_tokens: maxTokens, stream: false }),
            signal: ctrl.signal
          })
        )
        const raw = await race(res.text())
        if (ctrl.signal.aborted) throw new Error('aborted')
        const failed = (): Error => new ModelHttpError(res.status, scrub(raw.replace(/\s+/g, ' ').trim(), api.key, [input.text, ...input.context]))
        if (!res.ok) throw failed()
        let body: { choices?: { message?: { content?: unknown } }[] }
        try {
          body = (JSON.parse(raw) ?? {}) as typeof body
        } catch {
          recordUsage(api, undefined, 'media')
          return done({ ok: false, kind: 'invalid', error: '接口返回的不是 JSON', ms: ms() })
        }
        recordUsage(api, body, 'media')
        if (onlyThought(body.choices?.[0]?.message)) return done({ ok: false, kind: 'invalid', error: ONLY_THOUGHT, ms: ms() })
        const content = body.choices?.[0]?.message?.content
        if (typeof content !== 'string' && isErrorBody(body)) throw failed()
        if (typeof content !== 'string') return done({ ok: false, kind: 'invalid', error: '接口返回的格式不对（没有 choices[0].message.content）', ms: ms() })
        const parsed = parseMediaJudgeOutput(content)
        if (!parsed) return done({ ok: false, kind: 'invalid', error: '模型的回答不合规（不是要求的 JSON）', ms: ms() })
        return done({ ok: true, ...parsed, ms: ms() })
      } catch (err) {
        recordLost(api, err, 'media')
        if (timedOut) return done({ ok: false, kind: 'timeout', error: `超过 ${timeoutMs} 毫秒没答`, ms: ms() })
        if (signal?.aborted) return { ok: false, kind: 'aborted', error: '已经停止', ms: ms() }
        return done({ ok: false, kind: 'error', error: scrub(causeText(err), api.key, []), ms: ms(), ...(err instanceof ModelHttpError ? { status: err.status } : {}) })
      } finally {
        timers.clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
    }
  }
}
