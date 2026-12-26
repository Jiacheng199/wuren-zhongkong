import { readFileSync } from 'node:fs'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DEMO_CONFIG, demoProductMetrics, demoState } from './demo'
import { Prompter } from './Prompter'

const css = readFileSync(new URL('./prompter.css', import.meta.url), 'utf8')

function ruleBody(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = source.match(new RegExp(`^\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm'))
  expect(match, `未找到样式规则 ${selector}`).not.toBeNull()
  return match![1]!
}

function parseClamp(body: string, selector: string): { min: number; vmin: number; max: number } {
  const match = body.match(/font-size:\s*clamp\(\s*([\d.]+)px\s*,\s*([\d.]+)vmin\s*,\s*([\d.]+)px\s*\)/)
  expect(match, `${selector} 应使用 clamp(px, vmin, px) 字号`).not.toBeNull()
  return {
    min: Number(match![1]),
    vmin: Number(match![2]),
    max: Number(match![3])
  }
}

describe('提词屏当前讲解标题样式与布局（RD-0077）', () => {
  it('保留现有 DOM 结构与商品榜存在时的 pp-no-rank 状态切换', () => {
    const at = 1_700_000_000_000
    const state = demoState(at, at + 1000)
    const withRank = renderToStaticMarkup(
      h(Prompter, {
        state,
        config: DEMO_CONFIG,
        comments: null,
        productMetrics: demoProductMetrics(at, at + 1000),
        now: at + 1000
      })
    )
    expect(withRank).toContain('class="pp"')
    expect(withRank).toContain('class="pp-index"')
    expect(withRank).toContain('class="pp-name"')
    expect(withRank).toContain('data-testid="prompter-product-rank"')

    const withoutRank = renderToStaticMarkup(
      h(Prompter, {
        state,
        config: { ...DEMO_CONFIG, prompterProductRank: { enabled: false, topN: 5, highlightSignals: true } },
        comments: null,
        productMetrics: demoProductMetrics(at, at + 1000),
        now: at + 1000
      })
    )
    expect(withoutRank).toContain('pp-no-rank')
    expect(withoutRank).not.toContain('data-testid="prompter-product-rank"')
  })

  it('有商品榜时：链接标题显著小于序号，单行省略且与序号同排不折行', () => {
    const [desktopCss = ''] = css.split('@media (orientation: portrait)')
    const product = ruleBody(desktopCss, '.pp-product')
    const index = ruleBody(desktopCss, '.pp-index')
    const name = ruleBody(desktopCss, '.pp-name')

    const indexSize = parseClamp(product, '.pp-product')
    const nameSize = parseClamp(name, '.pp-name')

    expect(nameSize.vmin).toBeLessThanOrEqual(indexSize.vmin * 0.4)
    expect(nameSize.max).toBeLessThanOrEqual(42)
    expect(product).toMatch(/flex-wrap:\s*nowrap/)
    expect(index).toMatch(/flex:\s*none/)
    expect(name).toMatch(/white-space:\s*nowrap/)
    expect(name).toMatch(/text-overflow:\s*ellipsis/)
    expect(name).toMatch(/overflow:\s*hidden/)
    expect(name).toMatch(/min-width:\s*0/)
  })

  it('无商品榜时：链接标题仍显著小于序号并最多两行截断', () => {
    const [desktopCss = ''] = css.split('@media (orientation: portrait)')
    const product = ruleBody(desktopCss, '.pp.pp-no-rank .pp-product')
    const name = ruleBody(desktopCss, '.pp.pp-no-rank .pp-name')

    const indexSize = parseClamp(product, '.pp.pp-no-rank .pp-product')
    const nameSize = parseClamp(name, '.pp.pp-no-rank .pp-name')

    expect(nameSize.vmin).toBeLessThanOrEqual(indexSize.vmin * 0.45)
    expect(nameSize.max).toBeLessThanOrEqual(64)
    expect(name).toMatch(/white-space:\s*normal/)
    expect(name).toMatch(/-webkit-line-clamp:\s*2/)
  })

  it('竖屏模式同步收紧链接标题字号，不回退到超大字号', () => {
    const portraitPart = css.split('@media (orientation: portrait)')[1] ?? ''
    expect(portraitPart.length).toBeGreaterThan(0)

    const product = ruleBody(portraitPart, '.pp-product')
    const name = ruleBody(portraitPart, '.pp-name')
    const noRankProduct = ruleBody(portraitPart, '.pp.pp-no-rank .pp-product')
    const noRankName = ruleBody(portraitPart, '.pp.pp-no-rank .pp-name')

    expect(parseClamp(name, 'portrait .pp-name').vmin).toBeLessThanOrEqual(
      parseClamp(product, 'portrait .pp-product').vmin * 0.4
    )
    expect(parseClamp(noRankName, 'portrait .pp.pp-no-rank .pp-name').vmin).toBeLessThanOrEqual(
      parseClamp(noRankProduct, 'portrait .pp.pp-no-rank .pp-product').vmin * 0.45
    )
    expect(parseClamp(noRankName, 'portrait .pp.pp-no-rank .pp-name').max).toBeLessThanOrEqual(64)
  })
})
