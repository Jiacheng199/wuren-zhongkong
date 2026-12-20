import { describe, expect, it } from 'vitest'
import type { AppSettingsStatus } from '@shared/types'
import { CLEAR_ASR_KEY_CONFIRM, asrKeyView, pageActionsView, restartWarning } from './computer'

const st = (x: Partial<AppSettingsStatus> = {}): AppSettingsStatus => ({ allowPageActions: false, pageActionsActive: false, hasAsrKey: false, asrKeySource: 'none', canStoreKey: true, needsRestart: false, ...x })

describe('允许软件在百应页面上操作：开关和现在实际的状态', () => {
  it('一样的时候直说', () => {
    expect(pageActionsView(st())).toMatchObject({ tone: 'warn', now: '现在是只读' })
    expect(pageActionsView(st({ allowPageActions: true, pageActionsActive: true }))).toMatchObject({ tone: 'ok', now: '现在会在页面上操作' })
  })
  it('改了还没重开：说现在还是什么、重开后变成什么', () => {
    const on = pageActionsView(st({ allowPageActions: true, needsRestart: true }))
    expect(on).toMatchObject({ tone: 'warn', now: '现在是只读' })
    expect(on.why).toContain('重开软件后才会操作页面')
    const off = pageActionsView(st({ pageActionsActive: true, needsRestart: true }))
    expect(off).toMatchObject({ tone: 'warn', now: '现在会在页面上操作' })
    expect(off.why).toContain('重开软件后才变成只读')
  })
  it('开发版另外放开的：说清楚为什么开关没开也在操作；开发版改了别的设置要重开时，也不说成“重开后变只读”', () => {
    for (const v of [pageActionsView(st({ pageActionsActive: true })), pageActionsView(st({ pageActionsActive: true, needsRestart: true }), true)]) {
      expect(v.now).toBe('现在会在页面上操作')
      expect(v.why).toContain('开发版')
      expect(v.why).not.toContain('重开')
    }
  })
})

it('语音服务密钥、重开提醒、清除确认', () => {
  expect(asrKeyView('saved').tone).toBe('ok')
  expect(asrKeyView('none')).toEqual({ tone: 'warn', text: '还没填' })
  expect(asrKeyView('env').text).toContain('开发版')
  expect(restartWarning(false)).toContain('没保存的修改会丢')
  expect(restartWarning(true)).toMatch(/^正在直播：.*已暂停.*手动恢复/)
  for (const w of ['语音识别和文字合成都用不了', 'AI 模型']) expect(CLEAR_ASR_KEY_CONFIRM).toContain(w)
})
