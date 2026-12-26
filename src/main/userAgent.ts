/**
 * RFC 9110 合法 ASCII User-Agent 应用名规范化（RD-0075）。
 *
 * 根因说明：
 * - package.json 的 productName 为中文「无人中控台」，Electron 会将其原样拼入 app.userAgentFallback
 *   （如 `... 无人中控台/0.1.140 Chrome/... Electron/45.7.0 ...`），既不改变 app.getName()（保护 %APPDATA%\无人中控台），
 *   却把非 ASCII 中文字符放进了 HTTP User-Agent 头，导致抖音罗盘 secsdk/bdms 校验直接返回「当前环境存在风险，请稍后重试」。
 * - 本函数严格遵守 CLAUDE.md 第 5 条：绝不伪装浏览器、绝不隐藏 Electron/Chrome 真实标识、绝不修改指纹，
 *   仅把非 ASCII 应用名段替换为本软件自身的合法 ASCII 包名（wuren-zhongkong）。
 */

const NON_ASCII_RE = /[^\x20-\x7E]/
const NON_ASCII_RUN_RE = /[^\x20-\x7E]+/g
const ASCII_TOKEN_RE = /^[A-Za-z0-9._-]+$/

/** 将 User-Agent 中非 ASCII 应用名片段替换为合法 ASCII 包名，完整保留 Electron / Chrome 真实标识 */
export function sanitizeAppUserAgent(
  ua: string,
  appName?: string,
  asciiAppName = 'wuren-zhongkong'
): string {
  if (!ua || typeof ua !== 'string') return ua
  if (!NON_ASCII_RE.test(ua)) return ua
  const safeToken = ASCII_TOKEN_RE.test(asciiAppName) ? asciiAppName : 'wuren-zhongkong'
  let next = ua
  if (appName && NON_ASCII_RE.test(appName)) {
    next = next.split(appName).join(safeToken)
  }
  return next.replace(NON_ASCII_RUN_RE, safeToken)
}
