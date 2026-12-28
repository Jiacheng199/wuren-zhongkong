/**
 * 传到云端之前把密钥抹掉。三道：
 * 1. 配置快照：按字段名去掉一切像密钥、密码、Cookie、令牌的字段（不管里面是什么）。
 * 2. 已知的密钥原文（云端备份的 AccessKey、语音服务密钥、回复模型密钥）：在所有要上传的文字里整串替换成 ***。
 * 3. 长得像密钥的字符串（Bearer xxx、sk-xxx、LTAI 开头的 AccessKey ID、Cookie 头）：按样子替换。
 * 操作日志、话术、评论本来就不该有密钥；这里是兜底，主要防报错信息里带出请求头。
 */

const SECRET_NAME = /(^key$|api[-_]?key|access[-_]?key|secret|token(?!s)|passw(or)?d|cookie|authorization|credential|session[-_]?id)/i
const SECRET_SUFFIX = /(Key|Secret|Token|Password)$/

/** 这个字段名像不像装密钥的 */
export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name) || SECRET_SUFFIX.test(name)
}

/** 深拷贝一份，去掉像密钥的字段。循环引用、函数、太深的层级都丢掉 */
export function stripSecretFields(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value !== 'object' || depth > 12) return undefined
  if (Array.isArray(value)) return value.map((v) => stripSecretFields(v, depth + 1) ?? null)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretName(k)) continue
    const cleaned = stripSecretFields(v, depth + 1)
    if (cleaned !== undefined) out[k] = cleaned
  }
  return out
}

const PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer ***'],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-***'],
  [/\bLTAI[A-Za-z0-9]{12,}/g, 'LTAI***'],
  [/((?:set-)?cookie"?\s*[:=]\s*"?)[^"\r\n]{8,}/gi, '$1***'],
  [/(authorization"?\s*[:=]\s*"?)[^"\r\n]{8,}/gi, '$1***']
]

/** 网址只留到路径：参数里可能有场次号（大屏打不开时 Electron 会把完整网址打印出来） */
export const dropQuery = (text: string): string => text.replace(/(\b(?:https?|wss?):\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/gi, '$1?…')

/**
 * 把已知的密钥原文换成 ***；byPattern 为 true 时再把长得像密钥的字符串也换掉。
 * 按样子替换只用在报错和运行情况上：话术、评论是观众和主播的原话，按样子替换可能误伤。
 */
export function scrubText(text: string, secrets: readonly string[], byPattern = true): string {
  let out = text
  for (const s of secrets) if (s && s.length >= 6 && out.includes(s)) out = out.split(s).join('***')
  if (byPattern) for (const [re, to] of PATTERNS) out = out.replace(re, to)
  return out
}
