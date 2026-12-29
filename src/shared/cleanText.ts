/** 评论、昵称和中控消息：去掉控制字符和会打乱排版方向的字符，按字数截断。不是字符串就当空的 */
export function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  const text = value
    .replace(/[\t\n\v\f\r\u2028\u2029]+/g, ' ')
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '')
    .trim()
  // 按字数而不是编码长度截，免得把表情切成两半
  return [...text.slice(0, max * 2)].slice(0, max).join('').trim()
}
