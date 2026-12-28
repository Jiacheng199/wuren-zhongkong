// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PRODUCT_COLLECT_FIELDS, DEFAULT_PROMPTER_PRODUCT_RANK } from '@shared/productMetrics'
import { DEFAULT_PROMPTER_SCREEN } from '@shared/prompterScreen'
import type { SessionConfig } from '@shared/types'
import { defaultConfig, sanitizeConfig } from '../../main/config/sanitize'
import { ExplainPanel, ModeSection } from './ExplainPanel'
import { dirtySections } from './logic'
import { PrompterPanel, PrompterRankSection } from './PrompterPanel'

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
const groupRadios = (label: string): HTMLButtonElement[] => [
  ...host.querySelectorAll<HTMLButtonElement>(`[role="radiogroup"][aria-label="${label}"] [role="radio"]`)
]
const fieldCheckboxes = (): HTMLInputElement[] => [
  ...host.querySelectorAll<HTMLInputElement>('[role="group"][aria-label="采集与展示内容"] input[type="checkbox"]')
]

describe('提词屏 · 直播大屏后台采集配置（RD-0068 / RD-0082）', () => {
  it('默认开启、自动连接开启、达人版、5 条、近5分点击排序、默认勾选字段并正确发出配置补丁', () => {
    const base = defaultConfig()
    const onPatch = vi.fn<(p: Partial<SessionConfig>) => void>()
    renderSection(base, onPatch)

    expect(host.textContent).toContain('提词屏 · 直播大屏后台采集')
    expect(host.textContent).toContain('进入中控台后自动后台连接直播大屏')
    expect(host.textContent).toContain('直播大屏状态条')

    // 三个开关：显示商品榜 / 自动后台连接 / 高亮提醒
    expect(switches().map((s) => s.checked)).toEqual([true, true, true])

    // 来源选项
    const sources = groupRadios('默认大屏来源')
    expect(sources.map((b) => b.textContent?.trim())).toEqual(['达人版', '商家罗盘'])
    expect(sources[0]!.getAttribute('aria-checked')).toBe('true')

    // 展示条数 3..10
    const topNs = groupRadios('商品榜展示条数')
    expect(topNs.map((b) => b.textContent?.trim())).toEqual(['3 个', '4 个', '5 个', '6 个', '7 个', '8 个', '9 个', '10 个'])
    expect(topNs[2]!.getAttribute('aria-checked')).toBe('true')

    // 排序口径
    const sorts = groupRadios('商品榜排序口径')
    expect(sorts.map((b) => b.textContent?.trim())).toEqual(['近 5 分钟点击', '点击率', '转化率', '累计成交额'])
    expect(sorts[0]!.getAttribute('aria-checked')).toBe('true')

    // 采集与展示内容复选框
    const fields = fieldCheckboxes()
    expect(fields.map((f) => f.checked)).toEqual([true, true, true, false, false, true])

    // 切换自动连接
    act(() => switches()[1]!.click())
    expect(onPatch).toHaveBeenLastCalledWith({
      prompterProductRank: { ...DEFAULT_PROMPTER_PRODUCT_RANK, autoConnect: false }
    })

    // 切换大屏来源到商家罗盘
    act(() => sources[1]!.click())
    expect(onPatch).toHaveBeenLastCalledWith({
      prompterProductRank: { ...DEFAULT_PROMPTER_PRODUCT_RANK, sourceVariant: 'shop' }
    })

    // 切换展示条数到 8 个
    act(() => topNs[5]!.click())
    expect(onPatch).toHaveBeenLastCalledWith({
      prompterProductRank: { ...DEFAULT_PROMPTER_PRODUCT_RANK, topN: 8 }
    })

    // 切换排序口径到转化率
    act(() => sorts[2]!.click())
    expect(onPatch).toHaveBeenLastCalledWith({
      prompterProductRank: { ...DEFAULT_PROMPTER_PRODUCT_RANK, sortBy: 'conversionRate' }
    })

    // 勾选成交额
    act(() => fields[3]!.click())
    expect(onPatch).toHaveBeenLastCalledWith({
      prompterProductRank: {
        ...DEFAULT_PROMPTER_PRODUCT_RANK,
        collectFields: { ...DEFAULT_PRODUCT_COLLECT_FIELDS, gmv: true }
      }
    })

    // 关闭高亮信号
    act(() => switches()[2]!.click())
    expect(onPatch).toHaveBeenLastCalledWith({
      prompterProductRank: { ...DEFAULT_PROMPTER_PRODUCT_RANK, highlightSignals: false }
    })

    // 关闭商品榜显示
    act(() => switches()[0]!.click())
    expect(onPatch).toHaveBeenLastCalledWith({
      prompterProductRank: { ...DEFAULT_PROMPTER_PRODUCT_RANK, enabled: false }
    })
  })

  it('只剩最后一项采集内容时锁定不可取消，防止空白配置', () => {
    const onPatch = vi.fn<(p: Partial<SessionConfig>) => void>()
    const cfg: SessionConfig = {
      ...defaultConfig(),
      prompterProductRank: {
        ...DEFAULT_PROMPTER_PRODUCT_RANK,
        collectFields: { clicks5m: true, clickRate: false, conversionRate: false, gmv: false, stock: false, overview: false }
      }
    }
    renderSection(cfg, onPatch)

    const fields = fieldCheckboxes()
    expect(fields[0]!.checked).toBe(true)
    expect(fields[0]!.disabled).toBe(true)
    act(() => fields[0]!.click())
    expect(onPatch).not.toHaveBeenCalled()
  })

  it('关闭商品榜、也关了下单提示时，禁用自动连接、来源、条数、排序、采集字段与高亮开关', () => {
    const cfg: SessionConfig = {
      ...defaultConfig(),
      prompterScreen: { ...DEFAULT_PROMPTER_SCREEN, orderAlert: { enabled: false } },
      prompterProductRank: { ...DEFAULT_PROMPTER_PRODUCT_RANK, enabled: false, topN: 4 }
    }
    renderSection(cfg, vi.fn())

    expect(switches()[0]!.checked).toBe(false)
    expect(switches()[1]!.disabled).toBe(true)
    expect(switches()[2]!.disabled).toBe(true)
    expect(groupRadios('默认大屏来源').every((b) => b.disabled)).toBe(true)
    expect(groupRadios('商品榜展示条数').every((b) => b.disabled)).toBe(true)
    expect(groupRadios('商品榜展示条数')[1]!.getAttribute('aria-checked')).toBe('true')
    expect(groupRadios('商品榜排序口径').every((b) => b.disabled)).toBe(true)
    expect(fieldCheckboxes().every((f) => f.disabled)).toBe(true)
  })

  it('只关商品榜、下单提示还开着：大屏照样要连，连接和来源还能改', () => {
    renderSection({ ...defaultConfig(), prompterProductRank: { ...DEFAULT_PROMPTER_PRODUCT_RANK, enabled: false } }, vi.fn())
    expect(switches()[1]!.disabled).toBe(false)
    expect(groupRadios('默认大屏来源').every((b) => !b.disabled)).toBe(true)
    expect(groupRadios('商品榜展示条数').every((b) => b.disabled)).toBe(true)
  })

  it('dirtySections 能识别 prompterProductRank 任意字段变化并归类到“提词屏”页', () => {
    const saved = defaultConfig()
    expect(dirtySections(saved, saved, false)).toEqual([])

    const cases: Array<Partial<NonNullable<SessionConfig['prompterProductRank']>>> = [
      { enabled: false },
      { topN: 3 },
      { highlightSignals: false },
      { autoConnect: false },
      { sourceVariant: 'shop' },
      { sortBy: 'gmv' },
      { collectFields: { ...DEFAULT_PRODUCT_COLLECT_FIELDS, stock: true } }
    ]
    for (const patch of cases) {
      const changed: SessionConfig = {
        ...saved,
        prompterProductRank: { ...DEFAULT_PROMPTER_PRODUCT_RANK, ...patch }
      }
      expect(dirtySections(changed, saved, false)).toEqual(['prompter'])
    }
  })

  it('保存校验兼容旧 3 字段配置无损补全并给出主控制台与大屏配置列表说明', () => {
    const cfg: SessionConfig = {
      ...defaultConfig(),
      prompterProductRank: { enabled: true, topN: 4, highlightSignals: false }
    }
    const res = sanitizeConfig(cfg)
    expect(res.problems).toEqual([])
    expect(res.config.prompterProductRank).toEqual({
      ...DEFAULT_PROMPTER_PRODUCT_RANK,
      enabled: true,
      topN: 4,
      highlightSignals: false
    })

    renderSection(cfg, vi.fn())
    expect(host.textContent).toContain('直播大屏')
    expect(host.textContent).toContain('直播大屏状态条')
    expect(host.textContent).toContain('曝光-点击转化率')
    expect(host.textContent).toContain('点击-成交转化率')
    expect(host.textContent).toContain('曝光-成交转化率')
  })
})

it('商品榜的设置在“提词屏”页，“讲解”页不再有', () => {
  const props = { config: defaultConfig(), onPatch: vi.fn(), onGo: vi.fn() }
  act(() => root.render(h(PrompterPanel, props)))
  expect(groupRadios('商品榜展示条数')).toHaveLength(8)
  act(() => root.render(h(ExplainPanel, props)))
  expect(host.textContent).toContain('持续讲解')
  expect(host.textContent).not.toContain('直播大屏')
})

describe('讲解页 · RD-0081 接管中覆盖手动操作开关', () => {
  it('默认开启，切换后发出 overrideManualWhileRunning 补丁并同步折叠摘要', () => {
    const base = defaultConfig()
    const onPatch = vi.fn<(p: Partial<SessionConfig>) => void>()
    act(() => root.render(h(ModeSection, { config: base, onPatch })))

    expect(host.textContent).toContain('接管中允许覆盖我在百应页面上的手动操作')
    expect(host.textContent).toContain('运行中直接覆盖手动操作')
    const toggle = switches()[0]!
    expect(toggle.checked).toBe(true)

    act(() => toggle.click())
    expect(onPatch).toHaveBeenLastCalledWith({ overrideManualWhileRunning: false })

    // 关闭时显示未勾选且摘要显示“你点过后让 10 秒”
    act(() => root.render(h(ModeSection, { config: { ...base, overrideManualWhileRunning: false }, onPatch })))
    expect(switches()[0]!.checked).toBe(false)
    expect(host.textContent).toContain('你点过后让')
  })
})
