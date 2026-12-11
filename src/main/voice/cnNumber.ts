/**
 * 中文数字（一到九十九，含“两”）和阿拉伯数字转成整数。
 * 只管 1–99：购物车序号不会更大，范围外一律返回 null，宁可不认也不要认错。
 */

const DIGIT: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  幺: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9
}

/** 能出现在中文数字里的字，给正则用 */
export const CN_NUMBER_CHARS = '零〇一幺二两三四五六七八九十'

/** 全角数字转半角 */
export function toHalfWidthDigits(text: string): string {
  return text.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
}

export function parseCnNumber(raw: string): number | null {
  const s = toHalfWidthDigits(raw.trim())
  if (!s) return null
  if (/^\d+$/.test(s)) {
    // “03” 这种也认；超过两位不认
    if (s.length > 2) return null
    const n = Number(s)
    return n >= 1 && n <= 99 ? n : null
  }
  // “两”只在单独出现时当 2（“两号”）；“两十”“十两”都不是正常说法
  if (s.includes('两') && s !== '两') return null
  let value: number | null = null
  const tenAt = s.indexOf('十')
  if (tenAt === -1) {
    if (s.length !== 1) return null // “三三”这种不认
    value = DIGIT[s] ?? null
  } else {
    if (s.indexOf('十', tenAt + 1) !== -1) return null
    const head = s.slice(0, tenAt)
    const tail = s.slice(tenAt + 1)
    if (head.length > 1 || tail.length > 1) return null
    const tens = head === '' ? 1 : DIGIT[head]
    const ones = tail === '' ? 0 : DIGIT[tail]
    if (tens === undefined || ones === undefined || tens === 0) return null
    value = tens * 10 + ones
  }
  return value !== null && value >= 1 && value <= 99 ? value : null
}
