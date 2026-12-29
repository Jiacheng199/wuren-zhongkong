/**
 * 语音口令关键丢弃/未提交事件 → 脱敏操作日志（LogStore）。
 *
 * 设计约束：
 * 1. 不带主播原话和模型自由文本理由（防止主播口头念出的观众昵称进入反馈摘要）；
 * 2. 不带 actionId，避免被下播复盘（recap/report.ts）的 groupActions 误计入已触发口令数；
 * 3. 只记录未进入引擎提交的“为什么没切”的关键环节（模型否决、复核丢弃/被取代、超时按规则不切、规则拦截、回声期忽略、未提交口令），
 *    正常提交给引擎的口令由引擎自身记账，不重复刷屏。
 * 4. 用时从主播说出号码算起（不是从问模型算起）：主播一口气说很久时，这样才看得出慢在哪。
 */
import type { LogEntry } from '@shared/types'
import type { VoiceEvent } from './index'
import { formatLocalTime } from '../comments/csv'

export type VoiceLogInput = Omit<LogEntry, 'id' | 'at'> & { at: number }

export function voiceEventToLog(event: VoiceEvent, at: number): VoiceLogInput | null {
  switch (event.type) {
    case 'judged': {
      const nums = event.candidates.join('、')
      const cartIndex = event.candidates.length === 1 ? event.candidates[0] : event.rule.cartIndex
      const since = event.spokenAt !== undefined ? `，说出号码后 ${((at - event.spokenAt) / 1000).toFixed(1)} 秒` : ''
      if (event.decidedBy === 'dropped') {
        const why = event.dropReason ?? '复核已取消'
        return {
          at,
          feature: 'F2',
          kind: 'explain',
          ...(cartIndex !== undefined ? { cartIndex } : {}),
          summary: `口令复核未提交（候选 ${nums} 号）`,
          detail: `${why}${since}；规则原判：${event.rule.explain ? `要讲 ${event.rule.cartIndex} 号` : `不讲${event.rule.reason ? `（${event.rule.reason}）` : ''}`}`
        }
      }
      if (event.decidedBy === 'model' && event.model?.explain === false) {
        return {
          at,
          feature: 'F2',
          kind: 'explain',
          ...(cartIndex !== undefined ? { cartIndex } : {}),
          summary: `口令复核判定不切（候选 ${nums} 号）`,
          detail: `按模型不讲（用时 ${event.ms} 毫秒${since}）；规则原判：${event.rule.explain ? `要讲 ${event.rule.cartIndex} 号` : `不讲${event.rule.reason ? `（${event.rule.reason}）` : ''}`}`
        }
      }
      if (event.decidedBy === 'rule' && !event.rule.explain) {
        return {
          at,
          feature: 'F2',
          kind: 'explain',
          ...(cartIndex !== undefined ? { cartIndex } : {}),
          summary: `口令复核失败，按规则不切（候选 ${nums} 号）`,
          detail: `${event.error ?? '模型未返回有效结果'}（用时 ${event.ms} 毫秒${since}）；规则原判：不讲${event.rule.reason ? `（${event.rule.reason}）` : ''}`
        }
      }
      return null
    }
    case 'blocked': {
      if (event.mentions.length === 0) return null
      const seen = new Set<number>()
      const parts: string[] = []
      for (const m of event.mentions) {
        if (seen.has(m.cartIndex)) continue
        seen.add(m.cartIndex)
        parts.push(`${m.cartIndex} 号：${m.reasonText}${m.spokenAt !== undefined ? `（${formatLocalTime(m.spokenAt).slice(11)} 说的）` : ''}`)
      }
      return {
        at,
        feature: 'F2',
        kind: 'explain',
        ...(seen.size === 1 ? { cartIndex: [...seen][0] } : {}),
        summary: `口令未触发（${[...seen].join('、')} 号）`,
        detail: parts.join('；')
      }
    }
    case 'command': {
      if (event.submitted || event.fired.command.type !== 'explain') return null
      const cartIndex = event.fired.command.cartIndex
      return {
        at,
        feature: 'F2',
        kind: 'explain',
        ...(cartIndex !== undefined ? { cartIndex } : {}),
        summary: `口令未提交（${cartIndex ?? '?'} 号）`,
        detail: event.detail ?? '未满足提交条件'
      }
    }
    case 'ignored': {
      if (!event.final) return null
      return {
        at,
        feature: 'F2',
        kind: 'explain',
        summary: '素材播放回声保护期，忽略本句讲解口令',
        detail: '素材播放中或回声保护期内不提交讲解口令'
      }
    }
    default:
      return null
  }
}
