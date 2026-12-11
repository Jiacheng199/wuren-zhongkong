/** 文字处理：归一化、按规则匹配、从文字里取数字。纯函数，不碰页面。 */
import type { TextMatch } from './rules'

/** 去掉全部空白。按钮文字用它比较（有的组件库会把“讲解”显示成“讲 解”）。 */
export function squash(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, '')
}

/** 连续空白并成一个空格、去掉首尾。标题、评论这类给人看的文字用它。 */
export function tidy(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim()
}

const regexCache = new Map<string, RegExp | null>()

/** 编译规则里的正则；写错的正则返回 null（规则校验时会报出来），不抛异常 */
export function compileRegex(source: string): RegExp | null {
  let re = regexCache.get(source)
  if (re === undefined) {
    try {
      re = new RegExp(source)
    } catch {
      re = null
    }
    regexCache.set(source, re)
  }
  return re
}

/** 文字是否符合规则。比较前两边都去掉空白；几个条件之间是“或”。 */
export function matchText(text: string, match: TextMatch): boolean {
  const key = squash(text)
  if (!key) return false
  if (match.equals?.some((s) => key === squash(s))) return true
  if (match.startsWith?.some((s) => key.startsWith(squash(s)))) return true
  if (match.contains?.some((s) => key.includes(squash(s)))) return true
  if (match.regex) {
    const re = compileRegex(match.regex)
    if (re?.test(key)) return true
  }
  return false
}

/** 规则里出现的所有字面文字（用来在一段文字里把“标签”部分去掉） */
export function literalsOf(match: TextMatch): string[] {
  return [...(match.equals ?? []), ...(match.startsWith ?? []), ...(match.contains ?? [])]
}

/** 用正则取值：有第 1 个捕获组就取它，否则取整段匹配 */
export function capture(text: string, regex: string | undefined): string | undefined {
  if (regex === undefined) return text || undefined
  const m = compileRegex(regex)?.exec(text)
  if (!m) return undefined
  const value = m[1] ?? m[0]
  return value === '' ? undefined : value
}

/** “1,234”“1.2万”“¥99.00” → 数字；读不出来返回 undefined */
export function parseNumber(text: string | undefined): number | undefined {
  if (text === undefined) return undefined
  const m = /(\d[\d,]*(?:\.\d+)?)\s*(万|w|W|亿)?/.exec(text)
  if (!m?.[1]) return undefined
  let n = Number(m[1].replace(/,/g, ''))
  if (!Number.isFinite(n)) return undefined
  if (m[2] === '亿') n *= 1e8
  else if (m[2]) n *= 1e4
  return Math.round(n * 100) / 100
}

/** “00:12:34”“12:34” → 秒 */
export function parseDuration(text: string | undefined): number | undefined {
  if (!text) return undefined
  const m = /(?:(\d{1,3}):)?(\d{1,2}):(\d{2})/.exec(text)
  if (!m) return undefined
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3])
}
