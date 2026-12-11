import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { runChecks } from '../../../main/selfcheck/checks'
import { fakeInput } from '../../../main/selfcheck/testkit'
import { demoPassReport, demoProblemReport } from './demo'
import { disabledText, headline } from './format'
import { SelfCheckPanel } from './SelfCheckPanel'
import { getSelfCheckApi, type SelfCheckSource } from './source'

const source = (patch: Partial<SelfCheckSource>): SelfCheckSource => ({ report: null, running: false, run: () => undefined, ...patch })

describe('演示数据', () => {
  it('和真实自检的检查项一样多、顺序一样', () => {
    const ids = runChecks(fakeInput()).items.map((i) => i.id)
    expect(demoPassReport(0).items.map((i) => i.id)).toEqual(ids)
    expect(demoProblemReport(0).items.map((i) => i.id)).toEqual(ids)
  })
  it('全部通过的演示和真实自检在正常数据上的结论一致', () => {
    const real = runChecks(fakeInput())
    expect(demoPassReport(0).counts).toEqual(real.counts)
  })
  it('有问题的演示：不通过，并且关了福袋和券', () => {
    const r = demoProblemReport(0)
    expect(r.ok).toBe(false)
    expect(headline(r)).toEqual({ tone: 'danger', text: '有 4 项不通过，开播前请先处理' })
    expect(disabledText(r)).toBe('自检已关闭：福袋和券（找不到福袋列表）。其余功能照常')
  })
})

describe('headline', () => {
  it('全部通过', () => {
    expect(headline(demoPassReport(0))).toEqual({ tone: 'ok', text: '全部通过，可以开播' })
  })
  it('只有要注意的项：可以开播', () => {
    const r = demoPassReport(0)
    r.counts = { ...r.counts, warn: 1 }
    expect(headline(r).tone).toBe('warn')
  })
})

describe('SelfCheckPanel', () => {
  it('还没检查：显示“开始检查”', () => {
    const html = renderToStaticMarkup(createElement(SelfCheckPanel, { source: source({}) }))
    expect(html).toContain('开始检查')
  })
  it('检查中：按钮不能再点', () => {
    const html = renderToStaticMarkup(createElement(SelfCheckPanel, { source: source({ running: true }) }))
    expect(html).toContain('检查中…')
    expect(html).toContain('disabled')
  })
  it('有问题：显示每项结论、对照表和处理建议，通过的项不展开', () => {
    const html = renderToStaticMarkup(createElement(SelfCheckPanel, { source: source({ report: demoProblemReport(0) }) }))
    expect(html).toContain('重新检查')
    expect(html).toContain('冰丝防晒衣')
    expect(html).toContain('怎么办：')
    expect(html).toContain('自检已关闭：福袋和券')
    expect(html).not.toContain('<ul class="sc-details"><li>音量')
  })
  it('自检没接到主程序：显示原因', () => {
    const html = renderToStaticMarkup(createElement(SelfCheckPanel, { source: source({ error: '开播自检还没接到主程序（等集成）' }) }))
    expect(html).toContain('还没接到主程序')
  })
})

describe('getSelfCheckApi', () => {
  it('window.wzk 上没有自检方法（集成前）：undefined', () => {
    expect(getSelfCheckApi({ wzk: { getState: () => undefined } })).toBeUndefined()
    expect(getSelfCheckApi({})).toBeUndefined()
  })
  it('有三个方法：拿得到', () => {
    const api = { runSelfCheck: () => Promise.resolve(demoPassReport(0)), lastSelfCheck: () => Promise.resolve(null), onSelfCheck: () => () => undefined }
    expect(getSelfCheckApi({ wzk: api })).toBe(api)
  })
})
