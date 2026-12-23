// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PROMPTER_PRODUCT_RANK } from '@shared/productMetrics'
import type { SessionConfig } from '@shared/types'
import { defaultConfig, sanitizeConfig } from '../../main/config/sanitize'
import { PrompterRankSection } from './ExplainPanel'
import { dirtySections } from './logic'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const renderSection = (config: SessionConfig, onPatch: (p: Partial<SessionConfig>) => void): void => {
  act(() => root.render(h(PrompterRankSection, { config, onPatch })))
}

const switches = (): HTMLInputElement[] => [...host.querySelectorAll<HTMLInputElement>('input[role="switch"]')]
const topNButtons = (): HTMLButtonElement[] => [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')]

describe('提词屏 · 近 5 分钟商品榜配置', () => {
  it('默认开启、5 条、高亮开启，并正确发出配置补丁', () => {
    const base = defaultConfig()
    const onPatch = vi.fn<(p: Partial<SessionConfig>) => void>()
    renderSection(base, onPatch)

    expect(host.textContent).toContain('提词屏 · 近 5 分钟商品榜')
    expect(switches()[0]!.checked).toBe(true)
    expect(switches()[1]!.checked).toBe(true)
    expect(topNButtons().map((b) => b.textContent?.trim())).toEqual(['3 个', '4 个', '5 个'])
    expect(topNButtons()[2]!.getAttribute('aria-checked')).toBe('true')

    // 切换展示条数到 3 个
    act(() => topNButtons()[0]!.click())
    expect(onPatch).toHaveBeenLastCalledWith({
      prompterProductRank: { enabled: true, topN: 3, highlightSignals: true }
    })

    // 关闭高亮信号
    act(() => switches()[1]!.click())
    expect(onPatch).toHaveBeenLastCalledWith({
      prompterProductRank: { enabled: true, topN: 5, highlightSignals: false }
    })

    // 关闭商品榜显示
    act(() => switches()[0]!.click())
    expect(onPatch).toHaveBeenLastCalledWith({
      prompterProductRank: { enabled: false, topN: 5, highlightSignals: true }
    })
  })

  it('关闭商品榜后禁用条数与高亮开关', () => {
    const cfg: SessionConfig = {
      ...defaultConfig(),
      prompterProductRank: { enabled: false, topN: 4, highlightSignals: true }
    }
    renderSection(cfg, vi.fn())

    expect(switches()[0]!.checked).toBe(false)
    expect(switches()[1]!.disabled).toBe(true)
    expect(topNButtons().every((b) => b.disabled)).toBe(true)
    expect(topNButtons()[1]!.getAttribute('aria-checked')).toBe('true')
  })

  it('dirtySections 能识别 prompterProductRank 变化并归类到 explain 页', () => {
    const saved = defaultConfig()
    expect(dirtySections(saved, saved, false)).toEqual([])

    const changedEnabled: SessionConfig = {
      ...saved,
      prompterProductRank: { ...DEFAULT_PROMPTER_PRODUCT_RANK, enabled: false }
    }
    expect(dirtySections(changedEnabled, saved, false)).toEqual(['explain'])

    const changedTopN: SessionConfig = {
      ...saved,
      prompterProductRank: { ...DEFAULT_PROMPTER_PRODUCT_RANK, topN: 3 }
    }
    expect(dirtySections(changedTopN, saved, false)).toEqual(['explain'])

    const changedHighlight: SessionConfig = {
      ...saved,
      prompterProductRank: { ...DEFAULT_PROMPTER_PRODUCT_RANK, highlightSignals: false }
    }
    expect(dirtySections(changedHighlight, saved, false)).toEqual(['explain'])
  })

  it('保存校验保持合法配置不变并给出大屏配置列表说明', () => {
    const cfg: SessionConfig = {
      ...defaultConfig(),
      prompterProductRank: { enabled: true, topN: 4, highlightSignals: false }
    }
    const res = sanitizeConfig(cfg)
    expect(res.config.prompterProductRank).toEqual({ enabled: true, topN: 4, highlightSignals: false })

    renderSection(cfg, vi.fn())
    expect(host.textContent).toContain('直播大屏')
    expect(host.textContent).toContain('曝光-点击转化率')
    expect(host.textContent).toContain('点击-成交转化率')
    expect(host.textContent).toContain('曝光-成交转化率')
  })
})
