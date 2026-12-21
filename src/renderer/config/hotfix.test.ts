// @vitest-environment jsdom
/** 规则与界面热更新视图模型与面板组件测试 */
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HotfixStatus, HotfixTrackStatus } from '@shared/hotfix'
import {
  HOTFIX_CHANNEL_PRESETS,
  applyHotfixDisabledReason,
  canApplyHotfix,
  canRollbackHotfix,
  formatHotfixTrack,
  isPresetHotfixChannel,
  normalizeHotfixChannel
} from './hotfix'
import { HotfixPanel } from './HotfixPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0)

function makeTrack(overrides: Partial<HotfixTrackStatus> = {}): HotfixTrackStatus {
  return {
    activeSource: 'builtin',
    activeVersion: '0.1.63',
    ...overrides
  }
}

function makeStatus(overrides: Partial<HotfixStatus> = {}): HotfixStatus {
  return {
    enabled: true,
    channel: 'stable',
    sourceConfigured: true,
    rules: makeTrack(),
    ui: makeTrack(),
    liveNow: false,
    ...overrides
  }
}

describe('HOTFIX_CHANNEL_PRESETS & 分组校验', () => {
  it('包含 stable、canary、shop-2 常用预设', () => {
    const values = HOTFIX_CHANNEL_PRESETS.map((p) => p.value)
    expect(values).toContain('stable')
    expect(values).toContain('canary')
    expect(values).toContain('shop-2')
    expect(isPresetHotfixChannel('stable')).toBe(true)
    expect(isPresetHotfixChannel('custom-shop')).toBe(false)
  })

  it('校验并规范化自定义分组短标识', () => {
    expect(normalizeHotfixChannel('  shop-3_beta  ')).toBe('shop-3_beta')
    expect(normalizeHotfixChannel('')).toBe('')
    expect(normalizeHotfixChannel('../bad')).toBe('')
    expect(normalizeHotfixChannel('a b')).toBe('')
    expect(normalizeHotfixChannel('-lead-dash')).toBe('')
  })
})

describe('formatHotfixTrack', () => {
  it('内置版且无暂存时展示内置徽章与尚未检查', () => {
    const view = formatHotfixTrack('百应读取规则', makeTrack({ activeSource: 'builtin', activeVersion: '1.0.0' }), NOW)
    expect(view.badge).toBe('内置版 1.0.0')
    expect(view.isHotfix).toBe(false)
    expect(view.hasStaged).toBe(false)
    expect(view.detail).toContain('百应读取规则')
    expect(view.detail).toContain('尚未检查')
  })

  it('热更新生效且存在不同暂存版本时标明待应用版本与检查时间', () => {
    const view = formatHotfixTrack(
      '前端界面',
      makeTrack({
        activeSource: 'hotfix',
        activeVersion: '1.0.2',
        stagedVersion: '1.0.3',
        lastCheckedAt: NOW - 3 * 60_000
      }),
      NOW
    )
    expect(view.badge).toBe('热更新 1.0.2')
    expect(view.isHotfix).toBe(true)
    expect(view.hasStaged).toBe(true)
    expect(view.detail).toContain('待应用版本 1.0.3')
    expect(view.detail).toContain('3 分钟前')
  })

  it('暂存版本与当前生效版本相同时不视为有待应用版本', () => {
    const view = formatHotfixTrack(
      '百应读取规则',
      makeTrack({
        activeSource: 'hotfix',
        activeVersion: '1.0.2',
        stagedVersion: '1.0.2'
      }),
      NOW
    )
    expect(view.hasStaged).toBe(false)
    expect(view.detail).not.toContain('待应用版本')
  })

  it('存在 lastError 与 blacklistedCount > 0 时清晰提示错误和自动拦截回落', () => {
    const view = formatHotfixTrack(
      '百应读取规则',
      makeTrack({
        activeSource: 'builtin',
        activeVersion: '1.0.0',
        lastError: '签名校验失败',
        blacklistedCount: 2,
        lastCheckedAt: NOW - 20_000
      }),
      NOW
    )
    expect(view.detail).toContain('签名校验失败')
    expect(view.detail).toContain('已自动拦截 2 个异常版本并回落内置')
    expect(view.detail).toContain('刚刚')
  })

  it('blacklistedCount 为 0 时不提示拦截文案', () => {
    const view = formatHotfixTrack('前端界面', makeTrack({ blacklistedCount: 0 }), NOW)
    expect(view.detail).not.toContain('已自动拦截')
  })
})

describe('canApplyHotfix', () => {
  it('status 为 null 或无暂存版本时返回 false', () => {
    expect(canApplyHotfix(null)).toBe(false)
    expect(canApplyHotfix(makeStatus())).toBe(false)
    expect(canApplyHotfix(makeStatus({ rules: makeTrack({ activeVersion: '1.0.1', stagedVersion: '1.0.1' }) }))).toBe(false)
  })

  it('规则或 UI 有新暂存版本且未直播时返回 true', () => {
    expect(canApplyHotfix(makeStatus({ rules: makeTrack({ activeVersion: '1.0.0', stagedVersion: '1.0.1' }) }))).toBe(true)
    expect(canApplyHotfix(makeStatus({ ui: makeTrack({ activeVersion: '1.0.0', stagedVersion: '1.0.2' }) }))).toBe(true)
  })

  it('直播中即使有暂存版本也返回 false 并说明原因', () => {
    const liveWithStaged = makeStatus({
      liveNow: true,
      rules: makeTrack({ activeVersion: '1.0.0', stagedVersion: '1.0.1' }),
      ui: makeTrack({ activeVersion: '1.0.0', stagedVersion: '1.0.2' })
    })
    expect(canApplyHotfix(liveWithStaged)).toBe(false)
    expect(applyHotfixDisabledReason(liveWithStaged)).toContain('正在直播')
    expect(applyHotfixDisabledReason(makeStatus())).toContain('没有待应用')
    expect(applyHotfixDisabledReason(null)).toContain('正在读取')
  })
})

describe('canRollbackHotfix', () => {
  it('status 为 null 或全部为内置且无暂存时返回 false', () => {
    expect(canRollbackHotfix(null)).toBe(false)
    expect(canRollbackHotfix(makeStatus())).toBe(false)
  })

  it('规则或 UI 任一处于热更新态或存在暂存版本时返回 true', () => {
    expect(canRollbackHotfix(makeStatus({ rules: makeTrack({ activeSource: 'hotfix', activeVersion: '1.0.1' }) }))).toBe(true)
    expect(canRollbackHotfix(makeStatus({ ui: makeTrack({ activeSource: 'hotfix', activeVersion: '1.0.2' }) }))).toBe(true)
    expect(canRollbackHotfix(makeStatus({ rules: makeTrack({ stagedVersion: '1.0.1' }) }))).toBe(true)
    expect(canRollbackHotfix(makeStatus({ ui: makeTrack({ stagedVersion: '1.0.2' }) }))).toBe(true)
  })
})

describe('HotfixPanel 组件', () => {
  let host: HTMLDivElement
  let root: Root
  const win = window as unknown as Record<string, unknown>

  const settle = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) await act(async () => undefined)
  }

  const render = async (): Promise<void> => {
    await act(async () => root.render(h(HotfixPanel)))
    await settle()
  }

  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    delete win['wzk']
    vi.restoreAllMocks()
  })

  it('未暴露 getHotfixStatus 时返回 null 不渲染任何内容', async () => {
    win['wzk'] = {}
    await render()
    expect(host.innerHTML).toBe('')
  })

  it('展示双轨状态、检查、分组切换保存、直播中禁用应用以及回退二次确认', async () => {
    let current = makeStatus({
      channel: 'canary',
      rules: makeTrack({ activeSource: 'hotfix', activeVersion: '1.2.0', stagedVersion: '1.2.1', lastCheckedAt: NOW }),
      ui: makeTrack({ activeSource: 'builtin', activeVersion: '0.1.63', lastCheckedAt: NOW }),
      liveNow: true
    })
    const getHotfixStatus = vi.fn(async () => current)
    const checkHotfix = vi.fn(async () => ({ ok: true, message: '已发现规则 1.2.1 并完成验签暂存', status: current }))
    const applyHotfix = vi.fn(async () => ({ ok: true, message: '已应用热更新', status: current }))
    const rollbackHotfix = vi.fn(async () => {
      current = makeStatus({ channel: current.channel })
      return { ok: true, message: '已回退至内置版', status: current }
    })
    const setHotfixChannel = vi.fn(async (channel: string) => {
      current = { ...current, channel }
      return { ok: true, message: `已切换分组为 ${channel}`, status: current }
    })
    win['wzk'] = { getHotfixStatus, checkHotfix, applyHotfix, rollbackHotfix, setHotfixChannel }

    await render()

    expect(host.textContent).toContain('规则与界面热更新（签名校验）')
    expect(host.textContent).toContain('Ed25519')
    expect(host.textContent).toContain('热更新 1.2.0')
    expect(host.textContent).toContain('内置版 0.1.63')
    expect(host.textContent).toContain('待应用版本 1.2.1')

    const applyBtn = host.querySelector('[data-testid="hotfix-apply"]') as HTMLButtonElement
    expect(applyBtn.disabled).toBe(true)
    expect(host.textContent).toContain('正在直播中')

    const checkBtn = host.querySelector('[data-testid="hotfix-check"]') as HTMLButtonElement
    await act(async () => checkBtn.click())
    await settle()
    expect(checkHotfix).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[role="status"]')?.textContent).toContain('已发现规则 1.2.1')

    const select = host.querySelector('[data-testid="hotfix-channel-select"]') as HTMLSelectElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, 'shop-2')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const saveBtn = host.querySelector('[data-testid="hotfix-channel-save"]') as HTMLButtonElement
    await act(async () => saveBtn.click())
    await settle()
    expect(setHotfixChannel).toHaveBeenCalledWith('shop-2')
    expect(host.querySelector('[role="status"]')?.textContent).toContain('shop-2')

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const rollbackBtn = host.querySelector('[data-testid="hotfix-rollback"]') as HTMLButtonElement
    expect(rollbackBtn.disabled).toBe(false)
    await act(async () => rollbackBtn.click())
    await settle()
    expect(rollbackHotfix).not.toHaveBeenCalled()

    confirmSpy.mockReturnValue(true)
    await act(async () => rollbackBtn.click())
    await settle()
    expect(rollbackHotfix).toHaveBeenCalledWith('all')
    expect(host.querySelector('[role="status"]')?.textContent).toContain('已回退至内置版')
    expect((host.querySelector('[data-testid="hotfix-rollback"]') as HTMLButtonElement).disabled).toBe(true)
  })

  it('未直播且存在暂存版本时允许点击应用暂存热更新，并支持自定义灰度分组', async () => {
    let current = makeStatus({
      channel: 'stable',
      ui: makeTrack({ activeSource: 'builtin', activeVersion: '0.1.63', stagedVersion: '0.1.64' }),
      liveNow: false
    })
    const applyHotfix = vi.fn(async () => {
      current = { ...current, ui: makeTrack({ activeSource: 'hotfix', activeVersion: '0.1.64' }) }
      return { ok: true, message: '前端界面已应用 0.1.64', status: current }
    })
    const setHotfixChannel = vi.fn(async (channel: string) => {
      current = { ...current, channel }
      return { ok: true, message: `已保存分组 ${channel}`, status: current }
    })
    win['wzk'] = {
      getHotfixStatus: vi.fn(async () => current),
      applyHotfix,
      setHotfixChannel
    }

    await render()

    const applyBtn = host.querySelector('[data-testid="hotfix-apply"]') as HTMLButtonElement
    expect(applyBtn.disabled).toBe(false)
    await act(async () => applyBtn.click())
    await settle()
    expect(applyHotfix).toHaveBeenCalledWith('all')
    expect(host.textContent).toContain('热更新 0.1.64')
    expect((host.querySelector('[data-testid="hotfix-apply"]') as HTMLButtonElement).disabled).toBe(true)

    const select = host.querySelector('[data-testid="hotfix-channel-select"]') as HTMLSelectElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, '__custom__')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const input = host.querySelector('input[aria-label="自定义灰度分组"]') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'bad group!')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveBtn = host.querySelector('[data-testid="hotfix-channel-save"]') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)
    expect(host.textContent).toContain('分组名仅支持')

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'shop-9')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(saveBtn.disabled).toBe(false)
    await act(async () => saveBtn.click())
    await settle()
    expect(setHotfixChannel).toHaveBeenCalledWith('shop-9')
    expect(host.querySelector('[role="status"]')?.textContent).toContain('shop-9')
  })
})
