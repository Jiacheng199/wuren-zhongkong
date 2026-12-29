/**
 * 反馈往外发之前的过滤。自动带上的日志、告警、报错都从这里过：
 * 1. 密钥：已知原文整串抹掉，长得像密钥的也抹掉（用云端备份的 scrubText），另加飞书机器人地址。
 * 2. 账号、店铺 ID：网址只留域名，8 位以上的数字（店铺 ID、商品编号、手机号）、邮箱、Windows 用户名抹掉。
 * 3. 评论和回复：回复评论的那几条日志（运营手动回复的也算）只留“发生了什么”，不留文字。
 * 4. 口令原话：主播可能念到观众昵称，从日志里抹掉，单独放一块，默认不带。
 */
import type { LogEntry } from '@shared/types'
import { scrubText } from '../backup/scrub'

const WEBHOOK = /(open-apis\/bot\/v2\/hook\/)[\w-]+/gi

/** 密钥。运营自己写的描述也过这一道 */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  return scrubText(text, secrets).replace(WEBHOOK, '$1***')
}

/** 账号、店铺 ID 这些能认出是谁的东西 */
function scrubIdentity(text: string): string {
  return text
    .replace(/\b((?:https?|wss?):\/\/[^/\s?#"'“”‘’，。；）)]+)[^\s"'“”‘’，。；）)]*/gi, (_m, origin: string) => `${origin.replace(/\/\/[^/@]*@/, '//')}/…`)
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '（邮箱）')
    .replace(/([\\/](?:Users|home)[\\/]+)[^\\/\r\n:"']+/gi, '$1***')
    .replace(/\d{8,}/g, '（编号）')
    // 字母数字混在一起的长串：平台的用户标识、登录令牌都长这样
    .replace(/(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{24,}/g, '（长串）')
}

const REPLY = /回复[“"]/
/** 引号里的都不要：评论原文里自己可能带引号，所以从第一个引号一直抹到最后一个 */
const dropQuoted = (text: string): string => text.replace(/[“"][\s\S]*[”"]/g, '“…”')

/** 引擎会把发出去的回复另记在 replyText 里（约定里还没有这个字段） */
const replyTextOf = (e: LogEntry): string | undefined => {
  const t = (e as LogEntry & { replyText?: unknown }).replyText
  return typeof t === 'string' && t ? t : undefined
}
/** detail 是“回复内容：……；原因”。只留原因；分不清哪段是回复就整条不要 */
const replyReason = (e: LogEntry): string => {
  const detail = e.detail ?? ''
  if (!detail.startsWith('回复内容：')) return detail
  const reply = replyTextOf(e)
  const head = `回复内容：${reply ?? ''}`
  return reply && detail.startsWith(head) ? detail.slice(head.length).replace(/^；/, '') : ''
}

const isReply = (e: LogEntry): boolean => e.reason?.type !== 'manual' && (e.kind === 'replyComment' || e.reason?.type === 'comment')

export interface Redactor {
  /** 日志里一条的 summary、detail */
  entry(e: LogEntry): { summary: string; detail: string }
  /** 告警、报错这类整段文字 */
  text(text: string): string
}

/**
 * known：这段时间（最好往前多取一些）的日志，用来认出哪些字是评论、回复、口令原话——
 * 告警会把它们原样带进去，光看告警自己分不清。
 */
export function createRedactor(known: readonly LogEntry[], secrets: readonly string[]): Redactor {
  const replySummaries = new Set<string>()
  const comments = new Set<string>()
  const speech = new Set<string>()
  for (const e of known) {
    if (isReply(e)) {
      replySummaries.add(e.summary)
      const reply = replyTextOf(e)
      if (reply) comments.add(reply)
    }
    if (e.reason?.type === 'comment') comments.add(e.reason.text)
    if (e.reason?.type === 'voice') speech.add(e.reason.text)
  }
  // 三个字以内的不按原文替换：“讲解”“好的”这种到处都有，换掉日志就没法看了
  const longestFirst = (set: Set<string>): string[] => [...set].filter((s) => s.trim().length >= 4).sort((a, b) => b.length - a.length)
  const replies = longestFirst(replySummaries)
  const commentTexts = longestFirst(comments)
  const speechTexts = longestFirst(speech)

  const text = (raw: string): string => {
    let out = raw
    // 告警在它后面还会引用回复原文，手动回复常常只有两三个字，下面按原文替换替不到，引号里的整段去掉
    for (const s of replies) if (out.includes(s)) out = dropQuoted(out.split(s).join('回复评论'))
    // 没对上号的（那条日志更早）：认得出是回复评论的，引号后面整段不要
    if (REPLY.test(out)) out = out.replace(/回复[“"][\s\S]*/, '回复评论（内容没带）')
    for (const s of commentTexts) out = out.split(s).join('（评论没带）')
    for (const s of speechTexts) out = out.split(s).join('（原话没带）')
    return scrubIdentity(scrubSecrets(out, secrets))
  }

  return {
    text,
    entry(e) {
      if (isReply(e)) {
        const byOperator = e.reason?.type === 'comment' && e.reason.byOperator
        return { summary: byOperator ? '运营手动回复' : '回复评论', detail: text(dropQuoted(replyReason(e))) }
      }
      // 模型写的原因可能转述了主播念到的昵称，原文对不上，直接去掉
      const summary = e.mediaJudge ? e.summary.replace(/(模型判断(?:要播|不播))（[\s\S]*）(?=，用时)/, '$1') : e.summary
      return { summary: text(summary), detail: text(e.detail ?? '') }
    }
  }
}

/** “口令原话”那一块用：只抹密钥和账号，原话留着 */
export function redactSpeech(raw: string, secrets: readonly string[]): string {
  return scrubIdentity(scrubSecrets(raw, secrets))
}
