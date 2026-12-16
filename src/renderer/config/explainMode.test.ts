/**
 * “听到‘N 号链接’以后”四选一，和配置里两项（levels.F2、voiceDirectExplain.enabled）怎么对应。
 * 对照的是真的引擎：每一种组合都提交一次口令，看它实际怎么走，界面上显示的必须是同一件事。
 */
import { describe, expect, it, vi } from 'vitest'
import type { LogStore } from '@shared/engine'
import type { ActionRequest, ActionStatus, Product, SessionConfig } from '@shared/types'
import { defaultConfig, sanitizeConfig } from '../../main/config/sanitize'
import { createEngine } from '../../main/engine'
import { DIRECT_EXPLAIN_CONFIRM, autoLevelConfirm, directExplainUnused, explainMode, explainModeConfirm, explainModePatch, type ExplainMode } from './logic'

type F2 = SessionConfig['levels']['F2']
const products: Product[] = [{ id: 'p3', cartIndex: 3, title: '袜子', aliases: [] }]
const config = (F2: F2, direct: boolean): SessionConfig => ({ ...defaultConfig(), products, levels: { F1: 'hint', F2, F3: 'hint' }, voiceDirectExplain: { enabled: direct } })

// 日志这里用不到
const logStore: LogStore = { append: (e) => ({ ...e, id: 'x', at: 0 }), recent: () => [], prune: () => undefined }

/** 主播说“讲解 3 号链接”（或脚本到点讲解 3 号），引擎实际怎么走。和软件里一样：自动档放开，请求带的是讲解现在的档位 */
function engineDoes(c: SessionConfig, by: 'voice' | 'timeline'): ActionStatus {
  const engine = createEngine({ logStore, allowAuto: true })
  engine.setConfig(c)
  engine.setExecutor({ execute: () => new Promise(() => undefined) })
  engine.resume()
  const level = engine.getState().levels.F2
  const reason: ActionRequest['reason'] = by === 'voice' ? { type: 'voice', text: '讲解 3 号链接', verb: '讲解', cartIndex: 3 } : { type: 'timeline', ruleId: 'r' }
  const status = engine.submit({ kind: 'explain', feature: 'F2', level: level === 'off' ? 'hint' : level, cartIndex: 3, productId: 'p3', summary: '讲解 3 号', reason }).status
  engine.takeover('button')
  return status
}

const MEANS: Record<ExplainMode | 'off', ActionStatus> = { off: 'blocked', hint: 'hinted', confirm: 'pendingConfirm', auto: 'countdown', direct: 'executing' }

/** 对应表：[讲解的档位, 直接讲解开没开, 界面上选中的, 脚本到点时怎么走] */
const TABLE: [F2, boolean, ExplainMode | 'off', ActionStatus][] = [
  ['hint', false, 'hint', 'hinted'],
  ['hint', true, 'hint', 'hinted'], // 直接讲解不起作用
  ['confirm', false, 'confirm', 'pendingConfirm'],
  ['confirm', true, 'direct', 'pendingConfirm'], // 直接讲解只管口令，脚本里的照样等确认
  ['auto', false, 'auto', 'countdown'],
  ['auto', true, 'auto', 'countdown'], // 走倒数，直接讲解不起作用
  ['off', false, 'off', 'blocked'],
  ['off', true, 'off', 'blocked']
]

describe('听到“N 号链接”以后：界面上显示的 = 引擎实际做的', () => {
  it.each(TABLE)('讲解 %s、直接讲解 %s → 显示 %s', (F2, direct, mode, script) => {
    vi.useFakeTimers()
    try {
      const c = config(F2, direct)
      expect(explainMode(c)).toBe(mode)
      expect(engineDoes(c, 'voice')).toBe(MEANS[mode])
      expect(engineDoes(c, 'timeline')).toBe(script)
      expect(directExplainUnused(c)).toBe(direct && mode !== 'direct')
    } finally {
      vi.useRealTimers()
    }
  })

  it('八种组合都在表里，存盘再读回来一个字段都不变', () => {
    expect(new Set(TABLE.map(([f, d]) => `${f}-${d}`)).size).toBe(8)
    for (const [F2, direct] of TABLE) {
      const c = config(F2, direct)
      expect(sanitizeConfig(c, { allowAuto: true }).config).toEqual(c)
    }
  })

  it('配置里没有“直接讲解”这一项的，按没打开算', () => {
    expect(explainMode({ levels: { F1: 'hint', F2: 'confirm', F3: 'hint' } })).toBe('confirm')
  })

  it('从任何一种组合改选任何一项：显示的、引擎做的都变成选的那一项；别的档位不动', () => {
    vi.useFakeTimers()
    try {
      for (const [F2, direct] of TABLE) {
        for (const mode of ['hint', 'confirm', 'auto', 'direct'] as const) {
          const before = { ...config(F2, direct), levels: { F1: 'confirm' as const, F2, F3: 'auto' as const } }
          const after = { ...before, ...explainModePatch(before, mode) }
          expect(explainMode(after)).toBe(mode)
          expect(engineDoes(after, 'voice')).toBe(MEANS[mode])
          expect(after.levels).toMatchObject({ F1: 'confirm', F3: 'auto' })
          expect(directExplainUnused(after)).toBe(false)
        }
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('选“倒数后自动讲”“听到就直接讲”要二次确认，另外两项不用', () => {
    expect(explainModeConfirm('hint')).toBeNull()
    expect(explainModeConfirm('confirm')).toBeNull()
    expect(explainModeConfirm('auto')).toBe(autoLevelConfirm('F2'))
    expect(explainModeConfirm('direct')).toBe(DIRECT_EXPLAIN_CONFIRM)
  })
})
