/**
 * 回复发完以后，把页面上弹过的平台提示整理成能写进结果的一句话（RD-0104）。
 * 没有见过百应的原话，字眼按常见说法写；认不出来的照样写给运营看，只是不据此下结论。
 */

/** 不让发 */
const REFUSED = /失败|违规|违反|敏感|不当|频繁|太快|过快|不能|无法|不支持|不允许|禁止|禁言|限制|超出|超过|上限|拦截|屏蔽|不通过|未通过|不合规|稍后|重试|风险/
/** 收下了：这时评论列表里没有，也不能说没发出去 */
const ACCEPTED = /成功|审核/
const ABOUT_REPLY = /评论|回复|发送|发言|发布|内容|文字|敏感|违规/
/** 说的是别的事 */
const ABOUT_OTHER = /讲解|商品|库存|价格|改价|优惠券|福袋|红包/
/** 只是说又来了几条，和这条回复没关系（“3 条新评论待审核”） */
const NEWS = /条新(?:评论|消息)/
/** 观众的动静，不是平台提示，而且带昵称。明说了评论发没发成的不算（“未下单的用户不能评论”） */
const VIEWERS = /来了|进入直播间|加入直播间|加入粉丝|关注了|点赞|送出|下单|购买|拍下|中奖/
const aboutViewer = (t: string): boolean => NEWS.test(t) || (VIEWERS.test(t) && !(ABOUT_REPLY.test(t) && (REFUSED.test(t) || ACCEPTED.test(t))))
const MAX_TIP_CHARS = 40

export interface ReplyTips {
  /** 平台明说不让发 */
  refused: boolean
  /** 平台说收下了、在审核 */
  accepted: boolean
  /** “。平台提示：……”；没有提示是空的。不知道是不是说这条回复的另外写 */
  text: string
}

/**
 * 结果会进日志、告警和反馈：昵称、发出去的原文、一长串数字都换掉。
 * 引号里的可能是观众的评论、被截短的回复，自己还可能带引号，所以从第一个引号一直换到最后一个；换成「」，反馈就不会再把它前后的抹掉
 */
function clean(tip: string, reply: string, body: string, names: readonly string[]): string {
  let out = tip.split(reply).join('这句话')
  if ([...body].length > 1) out = out.split(body).join('这句话')
  for (const name of names) out = out.split(name).join('观众')
  out = out
    .replace(/[“"「『‘'](?:([\s\S]*)[”"」』’']|[\s\S]*$)/, (_m, inner?: string) => (inner === '这句话' ? '「这句话」' : '「…」'))
    .replace(/[@＠][^\s，。：:；]+/g, '@观众')
    .replace(/\d{5,}/g, '…')
    .replace(/\s+/g, ' ')
    .replace(/[。；\s]+$/, '')
  const chars = [...out]
  return chars.length > MAX_TIP_CHARS ? `${chars.slice(0, MAX_TIP_CHARS).join('')}…` : out
}

/**
 * reply：发出去的全文；body：去掉“@昵称 ”以后的。
 * own：肯定是说这条回复的那些。别的是后来弹的，可能是讲解弹的：没提到评论、发送这些的，写给运营看，不据此下结论
 */
export function digestTips(raw: readonly string[], reply: string, body: string, viewers: Iterable<string>, own: readonly string[] = raw): ReplyTips {
  const shown = raw.filter((t) => !aboutViewer(t) && (ABOUT_REPLY.test(t) || !ABOUT_OTHER.test(t)))
  const tips = shown.filter((t) => own.includes(t) || ABOUT_REPLY.test(t))
  const unsure = shown.filter((t) => !tips.includes(t))
  // 长的先换，免得短昵称把长昵称拆开。一个字的不换，换了提示就没法看了
  const mention = reply.slice(0, reply.length - body.length).replace(/^@/, '').trim()
  const names = [...new Set([...viewers, mention])].filter((n) => [...n].length > 1).sort((a, b) => b.length - a.length)
  const refused = tips.some((t) => REFUSED.test(t))
  const list = (some: string[]): string => some.map((t) => clean(t, reply, body, names)).join('；')
  return {
    refused,
    accepted: !refused && tips.some((t) => ACCEPTED.test(t)),
    text: (tips.length > 0 ? `。平台提示：${list(tips)}` : '') + (unsure.length > 0 ? `。后来页面还弹过：${list(unsure)}，不知道是不是说这条的` : '')
  }
}
