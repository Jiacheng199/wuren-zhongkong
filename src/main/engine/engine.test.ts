import { describe, expect, it } from 'vitest'
import { createEngine } from './index'

describe('引擎（占位实现）', () => {
  it('启动时是已暂停，必须手动恢复', () => {
    const engine = createEngine()
    expect(engine.getState().mode).toBe('paused')
    engine.resume()
    expect(engine.getState().mode).toBe('running')
  })

  it('一键接管后进入暂停，并通知订阅者', () => {
    const engine = createEngine()
    engine.resume()
    const modes: string[] = []
    engine.subscribe((s) => modes.push(s.mode))
    engine.takeover('hotkey')
    expect(engine.getState()).toMatchObject({ mode: 'paused', pausedBy: 'hotkey' })
    expect(modes).toContain('paused')
  })

  it('暂停时提交的动作被拦下', () => {
    const engine = createEngine()
    const record = engine.submit({
      kind: 'explain',
      feature: 'F2',
      level: 'hint',
      cartIndex: 3,
      summary: '该切到 3 号了',
      reason: { type: 'voice', text: '讲解三号链接', verb: '讲解', cartIndex: 3 }
    })
    expect(record.status).toBe('blocked')
  })
})
