import { describe, expect, it, vi } from 'vitest'
import type { AppSettingsStatus } from '@shared/types'
import { appModeBanner, confirmBlocked, isReadOnly, needsPage } from './readOnly'
import { demoAppSettings, loadAppSettings } from './source'

const mode = (pageActionsActive: boolean, needsRestart = false) => ({ pageActionsActive, needsRestart })

describe('只读模式提示条', () => {
  it('取不到设置（演示模式、没有接口）时不显示', () => {
    expect(appModeBanner(null)).toBeNull()
    expect(appModeBanner(undefined)).toBeNull()
  })

  it('能在页面上操作、不用重开：不显示', () => {
    expect(appModeBanner(mode(true))).toBeNull()
  })

  it('只读：写明点确认不会有动作，告诉去哪打开，带打开开播配置的按钮', () => {
    expect(appModeBanner(mode(false))).toEqual({
      kind: 'readOnly',
      title: '只读模式：软件不会在百应页面上操作，点“确认”不会有动作。',
      detail: '到“开播配置 → 这台电脑的设置”里打开，再重开软件。',
      openConfig: true
    })
  })

  it('只读但已经在设置里打开了：提示重开后生效，仍写明这次不会有动作', () => {
    const b = appModeBanner(mode(false, true))
    expect(b).toMatchObject({ kind: 'readOnly', title: '只读模式：设置已改，重开软件后生效', openConfig: false })
    expect(b?.detail).toContain('不会有动作')
  })

  it('能操作但设置改了（比如刚关掉）：提示重开后生效', () => {
    expect(appModeBanner(mode(true, true))).toMatchObject({ kind: 'restart', title: '设置已改，重开软件后生效' })
  })
})

describe('只读时哪些确认要禁用', () => {
  it('只有明确 pageActionsActive === false 才算只读', () => {
    expect(isReadOnly(mode(false))).toBe(true)
    expect(isReadOnly(mode(true))).toBe(false)
    expect(isReadOnly(null)).toBe(false)
  })

  it('要在页面上执行的动作：讲解、弹讲解卡、回复评论、改价、发福袋和券', () => {
    for (const k of ['explain', 'explainPop', 'replyComment', 'flashStart', 'flashEnd', 'grantLuckyBag', 'grantCoupon'] as const) expect(needsPage(k), k).toBe(true)
    expect(needsPage('prompterNotice')).toBe(false)
  })

  it('只读时页面动作的确认禁用；提词提醒、能操作时、取不到设置时都不禁用', () => {
    expect(confirmBlocked('explain', mode(false))).toBe(true)
    expect(confirmBlocked('replyComment', mode(false, true))).toBe(true)
    expect(confirmBlocked('prompterNotice', mode(false))).toBe(false)
    expect(confirmBlocked('explain', mode(true))).toBe(false)
    expect(confirmBlocked('explain', null)).toBe(false)
  })
})

describe('取本机设置', () => {
  const status: AppSettingsStatus = { allowPageActions: false, pageActionsActive: false, hasAsrKey: false, asrKeySource: 'none', canStoreKey: true, needsRestart: false }

  it('有接口：返回设置', async () => {
    await expect(loadAppSettings({ getAppSettings: vi.fn().mockResolvedValue(status) })).resolves.toEqual(status)
  })

  it('没有接口、没有 window.wzk、调用出错：返回 null，不报错', async () => {
    await expect(loadAppSettings(undefined)).resolves.toBeNull()
    await expect(loadAppSettings({})).resolves.toBeNull()
    await expect(loadAppSettings({ getAppSettings: vi.fn().mockRejectedValue(new Error('no handler')) })).resolves.toBeNull()
  })
})

describe('演示模式模拟只读', () => {
  it('默认不模拟；readonly=1 只读；readonly=restart 只读且待重开', () => {
    expect(demoAppSettings('?demo=1')).toBeNull()
    expect(demoAppSettings('?demo=1&readonly=1')).toMatchObject({ pageActionsActive: false, needsRestart: false })
    expect(demoAppSettings('?demo=1&readonly=restart')).toMatchObject({ pageActionsActive: false, needsRestart: true })
  })
})
