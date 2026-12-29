import { isDeepSeek } from '@shared/deepseek'

export interface ReportedUsage {
  prompt_tokens?: unknown
  completion_tokens?: unknown
  prompt_cache_hit_tokens?: unknown
  prompt_cache_miss_tokens?: unknown
  prompt_tokens_details?: { cached_tokens?: unknown }
}

export const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

// 官方人民币刊例价，2026-12-29 核对过。每百万 Token 的分数正好是每个 Token 的 10⁻⁸ 元，逐次用整数入账。
// 思考过程的 Token 两家都算在 completion_tokens 里、按输出收费，不用另外加。
export function estimateCost(model: string, url: string, u: ReportedUsage, beijing: Date): number | undefined {
  const input = u.prompt_tokens
  const output = u.completion_tokens
  if (!count(input) || !count(output)) return
  const cached = u.prompt_tokens_details?.cached_tokens
  let cost: number
  if (isDeepSeek(url)) {
    // https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
    const pro = model === 'deepseek-v4-pro'
    if (!pro && !['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(model)) return
    const miss = u.prompt_cache_miss_tokens
    const hit = u.prompt_cache_hit_tokens ?? cached ?? (count(miss) ? input - miss : undefined)
    if (!count(hit) || hit > input || (miss !== undefined && miss !== input - hit) || (cached !== undefined && cached !== hit)) return
    const weekday = beijing.getUTCDay()
    const hour = beijing.getUTCHours()
    // shortcut: 按周一至周五估算峰价，需精确核账时接入服务商账单校正节假日和跨时段请求。
    const peak = weekday >= 1 && weekday <= 5 && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18))
    cost = (hit * (pro ? 15 : 2) + (input - hit) * (pro ? 450 : 100) + output * (pro ? 1350 : 400)) * (peak ? 2 : 1)
  } else if (/^https:\/\/(?:dashscope|[\w-]+\.cn-beijing\.maas)\.aliyuncs\.com\/compatible-mode\/v1(?:\/chat\/completions)?\/*$/.test(url) && model === 'qwen-flash') {
    // https://help.aliyun.com/zh/model-studio/model-pricing 和 https://help.aliyun.com/zh/model-studio/context-cache
    if (!count(cached) || cached > input || !input || input > 1_000_000) return
    const rate = input <= 128_000 ? 15 : input <= 256_000 ? 60 : 120
    cost = (input - cached) * rate + cached * (rate / 5) + output * rate * 10
  } else return
  return count(cost) ? cost : undefined
}

// 官方刊例价，2026-12-29 核对过，华北 2（北京）。单位 10⁻⁸ 元：识别按每秒输入音频，合成按每个计费字符（汉字算 2 个）。
// https://help.aliyun.com/zh/model-studio/model-pricing
const speechRates = new Map([
  ['paraformer-realtime-v2', 24_000], // 0.00024 元/秒
  ['fun-asr-realtime', 33_000], // 0.00033 元/秒
  ['cosyvoice-v3-flash', 10_000] // 1 元/万字符
])
const beijingSpeech = /^wss:\/\/(?:dashscope|[\w-]+\.cn-beijing\.maas)\.aliyuncs\.com\//

/** 没登记的模型、北京以外的站点不估价。amount 是负数就是往回扣 */
export function speechCost(model: string, url: string, amount: number): number | undefined {
  const rate = speechRates.get(model)
  if (rate === undefined || !beijingSpeech.test(url)) return
  const cost = amount * rate
  return Number.isSafeInteger(cost) ? cost : undefined
}
