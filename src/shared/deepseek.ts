/** 只给 DeepSeek 官方接口传厂商扩展，避免其他兼容服务拒收。 */
export function isDeepSeek(url: string): boolean {
  try {
    return new URL(url.trim()).origin === 'https://api.deepseek.com'
  } catch {
    return false
  }
}
