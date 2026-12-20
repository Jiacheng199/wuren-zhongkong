/**
 * 往飞书群发反馈：群里的“自定义机器人”地址收一个 POST。
 * 地址等同密钥（谁拿到都能往群里发）：只在发请求时用，不出现在返回值、报错里。只发 https，只发到飞书的域名。
 * 用富文本（post）不用纯文本：纯文本里的 <at> 会被当成“@某人”，日志和描述里的字原样显示才对。
 */
import { captureText, headText, titleOf, type Attached, type ReportHead } from './report'

export type FeishuFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>

/** again：网络或对方临时的问题，过会儿可以自动再试 */
export type SendResult = { ok: true } | { ok: false; again: boolean; message: string }

const HOOK = /^https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]{10,100}$/

export function checkWebhook(raw: string): string {
  const url = raw.trim().replace(/\/$/, '')
  if (!HOOK.test(url)) throw new Error('地址不对。要填飞书群里“自定义机器人”的 Webhook 地址，以 https://open.feishu.cn/open-apis/bot/v2/hook/ 开头')
  return url
}

/** 飞书限制请求体 20 KB，留一点余量 */
const MAX_BODY = 18 * 1024
const bodyOf = (title: string, text: string, compact = false): string => {
  const content = (compact ? [text] : text.split('\n')).map(line => [{ tag: 'text', text: line }])
  return JSON.stringify({ msg_type: 'post', content: { post: { zh_cn: { title, content } } } })
}
const size = (text: string): number => Buffer.byteLength(text, 'utf8')

/** 只压缩群消息。按结构化类别保留关键行，绝不从另一份日志补充内容。 */
export function feishuBody(head: ReportHead, attached: readonly Attached[], where: string): string {
  const title = titleOf(head.kind)
  const header = [headText(head), where, captureText(head)].filter(Boolean).join('\n')
  // 大段粘贴的多行描述逐行包标签可能单独超限。保留换行，合用一个文本标签。
  const compact = size(bodyOf(title, header)) > MAX_BODY / 2
  const rest = attached.filter(s => s.text).map(s => {
    const kinds = s.id === 'log' ? s.logKinds : undefined
    const last = kinds?.lastIndexOf('routine')
    const lines = s.text.split('\n').map((text, i) => ({ text, i, kind: kinds?.[i] ?? s.id, order: Infinity }))
    const kept = lines.filter(l => l.kind !== 'routine' || l.i === last)
    return { title: s.title, note: s.id === 'log' && s.note, merged: lines.length - kept.length, lines: kept }
  })
  const all = rest.flatMap(s => s.lines)
  const build = (drop: number) => bodyOf(title, [header, ...rest.map(s => {
    const kept = s.lines.filter(l => l.order >= drop)
    const cut = s.lines.length - kept.length
    const prefix = kept[0] === s.lines[cut] ? '前面还' : '另'
    return [`\n—— ${s.title} ——`, s.note, s.merged && `（已合并 ${s.merged} 行常规续弹，完整记录见本机）`,
      cut && `（${prefix}有 ${cut} 行没放下）`, ...kept.map(l => l.text)].filter(Boolean).join('\n')
  })].join('\n'), compact)
  const full = build(0)
  if (size(full) <= MAX_BODY) return full

  // 同级先舍弃旧行。操作日志优先保留最靠近发生时间的记录，其余区块保留最新一行。
  const latest = new Map(all.map(l => [l.kind, l]))
  const rank = (line: typeof all[number]) => {
    if (line.kind === 'routine') return 0
    if (line.kind === 'log' || line.kind === 'other') return 1
    if (line.kind === 'basic') return 2
    if (line.kind === 'focus') return 4
    return latest.get(line.kind) === line && ['alerts', 'errors', 'speech'].includes(line.kind) ? 4 : 3
  }
  all.sort((a, b) => rank(a) - rank(b)).forEach((l, i) => { l.order = i })
  let low = 1, high = all.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (size(build(mid)) > MAX_BODY) low = mid + 1
    else high = mid
  }
  return build(low)
}

export const testBody = (version: string): string => bodyOf('【反馈】测试消息', `无人中控台 ${version} 发来的测试消息。看到这条，说明反馈能送到这个群。`)

const CODES: Record<number, string> = {
  19001: '飞书说这个地址无效：机器人可能被删了或换了地址，请重新复制一次',
  19021: '这个机器人开了“签名校验”，软件不支持。请在飞书里把它的安全设置改成自定义关键词“反馈”',
  19022: '这个机器人限制了 IP 地址。请在飞书里把它的安全设置改成自定义关键词“反馈”',
  19024: '这个机器人设的关键词对不上。请在飞书里把关键词改成“反馈”'
}

export async function sendToFeishu(doFetch: FeishuFetch, url: string, body: string, timeoutMs = 15_000): Promise<SendResult> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await doFetch(url, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body, signal: ctl.signal })
    const raw = await res.text()
    let code: unknown
    try {
      const r = JSON.parse(raw) as { code?: unknown; StatusCode?: unknown }
      code = r.code ?? r.StatusCode
    } catch {
      code = undefined
    }
    if (code === 0) return { ok: true }
    const known = typeof code === 'number' ? CODES[code] : undefined
    if (known) return { ok: false, again: false, message: known }
    const busy = res.status >= 500 || res.status === 429
    return { ok: false, again: busy, message: `飞书没收下（HTTP ${res.status}${typeof code === 'number' ? `，错误码 ${code}` : ''}）` }
  } catch {
    // 报错里可能带着地址，不往外传
    return { ok: false, again: true, message: ctl.signal.aborted ? '飞书一直没回应，检查网络' : '连不上飞书，检查网络' }
  } finally {
    clearTimeout(timer)
  }
}
