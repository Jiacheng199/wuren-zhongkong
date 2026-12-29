/**
 * 模型最近答得怎么样（RD-0102）：回复评论、判断讲解口令、判断播素材各记各的。
 *
 * - 没答上来的原因分清楚（没按时答、密钥、模型名、额度、服务商出错、网络、回答不合要求），
 *   告警、“AI 模型”页、反馈里都用同一句话。
 * - 判断口令和播素材连着 3 次没答上来，或者最近 10 次有一半没按时答完（连着的一阵只算 2 次），就告警（不暂停，照原来的规则走）；
 *   原因变了告警跟着换，好了自己收掉。回复评论的告警在 comments/model.ts，这里只记不告警。
 * - 只在内存里，不存盘。不记问了什么、答了什么，不带密钥。
 */
import type { ModelApiTestResult, ModelHealth, ModelPurpose, ModelUse, ModelUseHealth } from '@shared/types'
import { REPLY_TIMEOUT_MS, UNSENDABLE_KEY } from '../comments/model'
import type { ModelApiEffective, ModelCall, ModelFailure } from './modelApi'

export const MODEL_USES: readonly ModelUse[] = ['reply', 'explain', 'media']
export const FAIL_ALERT_AFTER = 3
/** 看最近几次里有几次没按时答完：到 SLOW_ON 次就说“经常太慢”，好到 SLOW_OFF 次以内才收 */
const RECENT = 10
const SLOW_ON = 5
const SLOW_OFF = 2
/** 被服务商的内容审核拦下：是那句话的问题，不是模型的 */
const BLOCKED = 'blocked'

const seconds = (ms: number): string => `${+(ms / 1000).toFixed(1)} 秒`

/** 服务商报错的原话：只留说明那一段，密钥（没抹全的也算）换掉，截短 */
function serverWords(error: string): string {
  const raw = error.replace(/^HTTP \d{3}[：:]?\s*/, '')
  if (!raw || raw.startsWith('<')) return ''
  const inner = /"message"\s*:\s*"((?:[^"\\]|\\.)+)/.exec(raw)?.[1] ?? raw
  const text = inner
    .replace(/\\(["\\/])/g, '$1')
    .replace(/\bsk-[^\s"'”，,]+/gi, '***')
    .replace(/[\w-]*\*{2,}[\w*-]*/g, '***')
    .trim()
  return text.length > 60 ? `${text.slice(0, 60)}…` : text
}

/** 为什么没答上来、该怎么办，各一句。kind 是哪一类：换了一类，告警才换 */
export function describeFailure(f: ModelFailure, ms: number): { kind: string; why: string; fix: string } {
  if (f.kind === 'timeout') {
    const limit = f.limitMs ?? ms
    return { kind: 'slow', why: `没按时答，等了 ${seconds(ms)}还没答完（上限 ${seconds(limit)}）`, fix: f.thinking ? '先关掉上面的“深度思考”，还慢再换个快的模型' : '多半是这个模型太慢，换个快的' }
  }
  if (f.kind === 'invalid') {
    // 指到了网页或别的接口：换模型没用
    if (/^接口返回的/.test(f.error)) return { kind: 'address', why: `有回应，但回答用不了：${f.error}`, fix: '检查“模型接口”里的地址，地址没错就换个模型' }
    return { kind: 'answer', why: `有回应，但回答用不了：${f.error}`, fix: /思考/.test(f.error) ? '换个不会先“思考”的模型' : '换个模型' }
  }
  const { status } = f
  if (status === undefined) {
    if (UNSENDABLE_KEY.test(f.error)) return { kind: 'key', why: '密钥里有空格、换行或中文，发不出去', fix: '到“模型接口”里重新粘贴密钥' }
    const code = /\b(?:E[A-Z_]{4,}|UND_ERR_\w+|[A-Z]+_CERT\w*|CERT_\w+)\b/.exec(f.error)?.[0]
    return { kind: 'network', why: `连不上接口${code ? `（${code}）` : ''}`, fix: '先看这台电脑能不能上网，再检查“模型接口”里的地址' }
  }
  const words = serverWords(f.error)
  const tail = `（HTTP ${status}）${words ? `，服务商说：“${words}”` : ''}`
  const out = (kind: string, why: string, fix: string): { kind: string; why: string; fix: string } => ({ kind: `${kind}${status}`, why: `${why}${tail}`, fix })
  // 同一个 400，可能是内容审核、欠费、模型要先思考、模型名不对，要看原话
  if (/inappropriate content|data.?inspection|content.?exists.?risk|content.?filter|敏感内容/i.test(f.error)) return { ...out('', '这句话被服务商的内容审核拦了', '不用改设置'), kind: BLOCKED }
  if (status === 402 || /arrearage|overdue|unpaid|insufficient.{0,20}(balance|quota)|free.?tier|good standing|欠费|余额不足|额度/i.test(f.error)) return out('quota', '账户没钱或额度用完了', '到服务商那里充值或加额度')
  if (status === 429) return out('quota', '请求太频繁，或额度用完了', '过几分钟还这样，就到服务商那里看额度')
  if (status === 401) return out('key', '密钥不对', '到“模型接口”里换密钥')
  if (status === 403) return out('key', '密钥没有权限用这个模型', '换个模型，或换一把密钥')
  if (status === 404) return out('model', '没有这个模型，或接口地址不对', '检查模型名和“模型接口”里的地址')
  if (/enable_thinking.{0,40}(set to false|restricted to true|only support stream)/i.test(f.error)) return out('thinking', '这个模型要先“思考”，这里用不了', '换个不会先“思考”的模型')
  if (/model.{0,80}not.{0,4}(exist|found)|model names are|模型.{0,20}不存在/i.test(f.error)) return out('model', '没有这个模型', '检查模型名')
  if (status === 400 || status === 422) return out('request', '服务商不认这个请求', '换个模型试试')
  if (status >= 500) return out('server', '服务商那边出错了', '等几分钟，一直这样就换个模型')
  return out('http', '接口报错', '过一会儿还这样，就换个模型')
}

/** 告警里怎么称呼、没答上来时软件怎么走 */
const ALERT_WORDS = {
  explain: { name: '判断讲解口令的模型', fallback: '现在只按规则判断', sometimes: '没答完的那几次按规则判断' },
  media: { name: '判断播素材的模型', fallback: '现在说到触发词就直接播', sometimes: '没答完的那几次直接播' }
} as const
type JudgeUse = keyof typeof ALERT_WORDS
const isJudge = (use: ModelUse): use is JudgeUse => use !== 'reply'

export interface ModelHealthOptions {
  /** 这个用途现在生效的接口设置；没配好是 undefined */
  current: (use: ModelUse) => Pick<ModelApiEffective, 'url' | 'model' | 'key' | 'thinking'> | undefined
  /** 两个“让模型判断”的开关现在开着没有 */
  enabled: (use: JudgeUse) => boolean
  /** message 是 null 就收掉这一条 */
  onAlert: (use: JudgeUse, message: string | null) => void
  now?: () => number
}

export interface ModelHealthTracker {
  /** 用了一次模型（接 ModelApiStoreOptions.onCall） */
  note(call: ModelCall): void
  /** “试一下”的结果。通过了：连着几次从头数，因为它挂着的告警收掉。经常太慢的不算好了，要多答对几次或换个模型才收 */
  tested(purpose: ModelPurpose, r: ModelApiTestResult): void
  /** 接口设置或开关改了：换了接口、模型、密钥的从头记，关掉的收掉告警 */
  sync(): void
  get(): ModelHealth
  /** 反馈里“软件和运行状态”的一行 */
  feedbackLine(): string
}

interface Entry {
  /** 接口设置有没有换过，只用来比对 */
  sign: string
  view: ModelUseHealth
  okMs: number
  /** 最近几次是不是没按时答完 */
  slow: boolean[]
  /** 这一阵已经连着几次没按时答完 */
  burst: number
  /** 正挂着的告警是哪一类 */
  alerted?: string
}

const pad = (n: number): string => String(n).padStart(2, '0')
const clock = (at: number): string => {
  const d = new Date(at)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
function hostOf(url: string): string {
  try {
    return new URL(url.trim()).host
  } catch {
    return '地址不对'
  }
}

export function createModelHealth(options: ModelHealthOptions): ModelHealthTracker {
  const now = options.now ?? Date.now
  const entries = new Map<ModelUse, Entry>()
  // “深度思考”只管评论回复，开着和关了快慢差很多，也算换了设置
  const sign = (use: ModelUse, api: Pick<ModelApiEffective, 'url' | 'model' | 'key' | 'thinking'>): string => JSON.stringify([api.url, api.model, api.key, use === 'reply' && !!api.thinking])

  const setAlert = (use: ModelUse, e: Entry, kind: string | undefined, message: () => string): void => {
    if (!isJudge(use) || e.alerted === kind) return
    e.alerted = kind
    options.onAlert(use, kind === undefined ? null : message())
  }

  /** 该不该告警、告什么。last 是刚才这次没答上来的原因 */
  const check = (use: ModelUse, e: Entry, last?: { kind: string; why: string; fix: string }): void => {
    if (!isJudge(use)) return
    const v = e.view
    const { name, fallback, sometimes } = ALERT_WORDS[use]
    // 已经说了“经常太慢”，又连着几次没按时答完：还是同一件事，不来回换
    const same = e.alerted === 'oftenSlow' && last?.kind === 'slow'
    if (last && v.failStreak >= FAIL_ALERT_AFTER && !same) setAlert(use, e, last.kind, () => `${name}（${v.model}）：${last.why}。${last.fix}。${fallback}`)
    else setAlert(use, e, v.oftenSlow ? 'oftenSlow' : undefined, () => `${name}（${v.model}）经常没按时答完。这个模型太慢，换个快的。${sometimes}`)
  }

  const drop = (use: ModelUse): void => {
    const e = entries.get(use)
    if (!e) return
    entries.delete(use)
    setAlert(use, e, undefined, () => '')
  }
  /** 都从头数，告警收掉；答上来几次、最后一次为什么没答上来留着 */
  const restart = (use: ModelUse): void => {
    const e = entries.get(use)
    if (!e) return
    e.slow = []
    e.burst = 0
    e.view = { ...e.view, failStreak: 0, oftenSlow: false }
    setAlert(use, e, undefined, () => '')
  }

  return {
    note(call) {
      const use = call.feature
      const api = options.current(use)
      // 路上换了设置：这次的结果说的是旧设置，不算
      if (!api || api.url !== call.url || api.model !== call.model || (call.failure?.thinking && !api.thinking)) return
      const at = now()
      let e = entries.get(use)
      if (e && e.sign !== sign(use, api)) {
        drop(use)
        e = undefined
      }
      if (!e) {
        e = { sign: sign(use, api), okMs: 0, slow: [], burst: 0, view: { model: api.model, host: hostOf(api.url), since: at, ok: 0, failed: 0, failStreak: 0, oftenSlow: false } }
        entries.set(use, e)
      }
      const why = call.failure && describeFailure(call.failure, call.ms)
      if (why?.kind === BLOCKED) {
        // 只记一笔：不算连着没答上来，告警不动，也不盖掉正连着的那个原因
        e.view = { ...e.view, failed: e.view.failed + 1, ...(e.view.failStreak ? {} : { lastFail: { at, why: why.why, fix: why.fix } }) }
        return
      }
      const late = call.failure?.kind === 'timeout'
      if (!call.failure) e.burst = 0
      else if (late) e.burst++
      // 连着的一阵最多算 2 次：断过一阵网、现在好了，不说成“经常太慢”；一阵一阵反复来的，照样攒得够
      if (!late || e.burst <= SLOW_OFF) e.slow = [...e.slow, late].slice(-RECENT)
      const slow = e.slow.filter(Boolean).length
      const oftenSlow = slow > (e.view.oftenSlow ? SLOW_OFF : SLOW_ON - 1)
      if (why) {
        e.view = { ...e.view, failed: e.view.failed + 1, failStreak: e.view.failStreak + 1, oftenSlow, lastFail: { at, why: why.why, fix: why.fix } }
        check(use, e, why)
      } else {
        e.okMs += call.ms
        const ok = e.view.ok + 1
        e.view = { ...e.view, ok, failStreak: 0, oftenSlow, avgMs: Math.round(e.okMs / ok), lastOk: { at, ms: call.ms } }
        check(use, e)
      }
    },
    tested(purpose, r) {
      // 回复评论能通、但超过直播时等的时间，也不算好了；判断口令的 1.5 秒试的时候已经卡过
      if (!r.ok || (purpose === 'reply' && (r.ms ?? 0) > REPLY_TIMEOUT_MS)) return
      for (const use of MODEL_USES) {
        const e = entries.get(use)
        if (!e || isJudge(use) !== (purpose === 'intent')) continue
        e.burst = 0
        e.view = { ...e.view, failStreak: 0 }
        check(use, e)
      }
    },
    sync() {
      for (const use of MODEL_USES) {
        const e = entries.get(use)
        if (!e) continue
        const api = options.current(use)
        if (!api || sign(use, api) !== e.sign) drop(use)
        else if (isJudge(use) && !options.enabled(use)) restart(use)
      }
    },
    get() {
      return Object.fromEntries([...entries].map(([use, e]) => [use, e.view]))
    },
    feedbackLine() {
      const names: Record<ModelUse, string> = { reply: '评论', explain: '讲解口令', media: '播素材' }
      const parts = MODEL_USES.map((use) => {
        const v = entries.get(use)?.view
        if (!v) {
          const api = options.current(use)
          return `${names[use]} ${api ? `${api.model}（${hostOf(api.url)}），还没用过` : '没填好'}`
        }
        return [
          `${names[use]} ${v.model}（${v.host}），${clock(v.since)} 起答上来 ${v.ok} 次、没答上来 ${v.failed} 次`,
          ...(v.avgMs !== undefined ? [`平均 ${seconds(v.avgMs)}`] : []),
          ...(v.failStreak > 1 ? [`到现在连着 ${v.failStreak} 次没答上来`] : []),
          ...(v.lastOk ? [`最近答上来 ${clock(v.lastOk.at)}`] : []),
          ...(v.lastFail ? [`最近没答上来 ${clock(v.lastFail.at)}：${v.lastFail.why}`] : [])
        ].join('，')
      })
      return `AI 模型：${parts.join('；')}`
    }
  }
}
