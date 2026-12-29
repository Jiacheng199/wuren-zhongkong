/**
 * 链路 8：开播自检（控制台底部的“开播自检”按钮）。
 * - 假页面正常：登录、页面元素、排品、福袋和券都通过。
 * - “登录失效”：百应登录一项不通过。
 * - “按钮改名”（改版到找不到元素）：页面元素一项不通过，用到这些元素的功能被关掉（档位变成关闭），
 *   而且改配置也不能把它们重新打开；页面恢复后重新检查，档位按配置恢复。
 * - 自检只读页面：全程页面没有收到任何点击和键盘输入。
 *
 * 测试模式下有两项本来就不会通过，和页面无关：F12 快捷键（测试里故意不注册）、麦克风（用的是语音回放，没有麦克风）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SelfCheckReport } from '../../src/main/selfcheck/types'
import { launchApp, sleep, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：开播自检', () => {
  let app: App
  let k: ReturnType<typeof kit>

  const item = (r: SelfCheckReport, id: string) => r.items.find((i) => i.id === id)
  const last = (): Promise<SelfCheckReport | null> => app.js('console', 'window.wzk.lastSelfCheck()')
  const panelText = (): Promise<string> => app.js<string>('console', `(document.querySelector('.sc') || { innerText: '' }).innerText`)
  /** 点面板上的“重新检查”，等到出了一份新的结果 */
  async function recheck(): Promise<SelfCheckReport> {
    const before = (await last())?.at ?? 0
    await sleep(20)
    expect(await k.clickConsole('.sc .sc-run')).toBe(true)
    return until('新的自检结果', async () => {
      const r = await last()
      return r && r.at > before ? r : undefined
    })
  }

  beforeAll(async () => {
    requireBuild()
    const base = mockConfig()
    app = await launchApp({
      config: {
        ...base,
        levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' },
        timeline: [
          { id: 'bag', name: '整点福袋', enabled: true, trigger: { type: 'atMinute', minute: 40 }, action: { kind: 'grantLuckyBag', targetName: '整点福袋' } },
          { id: 'coupon', name: '发券', enabled: true, trigger: { type: 'atMinute', minute: 45 }, action: { kind: 'grantCoupon', targetName: '满 99 减 10 券' } }
        ]
      },
      // 有回放脚本 = 语音识别算“已配置”；这句话排在 10 分钟以后，测试期间不会说
      replay: '10:00 讲解1号链接\n'
    })
    k = kit(app)
    await k.recordInput()
  })
  afterAll(async () => {
    await app?.close()
  })

  it('点控制台的“开播自检”：面板打开并自动检查一次；页面正常时登录、元素、排品、福袋和券都通过', async () => {
    expect(await last()).toBeNull()
    expect(await k.clickFooter('开播自检')).toBe(true)
    const report = await until('第一份自检结果', last)
    expect(item(report, 'login')).toMatchObject({ status: 'pass' })
    expect(item(report, 'elements')).toMatchObject({ status: 'pass' })
    expect(item(report, 'products')).toMatchObject({ status: 'pass' })
    expect(item(report, 'grants')).toMatchObject({ status: 'pass' })
    expect(item(report, 'asr')).toMatchObject({ status: 'pass' })
    expect(item(report, 'alerts')).toMatchObject({ status: 'pass' })
    expect(report.disabled).toEqual({})
    expect(report.levels).toEqual({ F1: 'confirm', F2: 'confirm', F3: 'confirm' })
    // 不通过的只有测试模式下本来就没有的两样：F12 没注册、没有麦克风
    expect(report.items.filter((i) => i.status === 'fail').map((i) => i.id).sort()).toEqual(['hotkey', 'mic'])
    await until('面板显示结果', async () => {
      const text = await panelText()
      return text.includes('百应登录') && text.includes('已登录，中控台已打开') && text.includes('需要的按钮和列表都找到了')
    })
  })

  it('登录失效：重新检查，“百应登录”不通过，面板写明怎么办；控制台同时有登录失效的告警', async () => {
    await k.switchPage('fault=login', { waitRead: false })
    await until('软件读到登录失效的页面', async () => (await k.state()).alerts.some((a) => a.code === 'loginExpired'), 30_000)
    await k.recordInput()
    const report = await recheck()
    expect(report.ok).toBe(false)
    expect(item(report, 'login')).toMatchObject({ status: 'fail', summary: '百应登录已失效' })
    // 中控台没打开，后面几项没法查
    expect(item(report, 'elements')?.status).toBe('skip')
    expect(item(report, 'products')?.status).toBe('skip')
    await until('面板显示登录失效', async () => (await panelText()).includes('百应登录已失效'))
    expect((await k.state()).alerts.some((a) => a.code === 'loginExpired')).toBe(true)
    // 入口按钮上有提醒
    expect(await app.js('console', `document.querySelector('button.btn-selfcheck').classList.contains('has-problem')`)).toBe(true)
  })

  it('按钮改名（找不到元素）：“页面元素”不通过，改价、讲解、福袋和券都被关掉并告警', async () => {
    await k.switchPage('fault=renamed')
    await k.recordInput()
    const report = await recheck()
    expect(item(report, 'login')?.status).toBe('pass')
    expect(item(report, 'elements')?.status).toBe('fail')
    expect(Object.keys(report.disabled).sort()).toEqual(['F1', 'F2', 'F3'])
    expect(report.levels).toEqual({ F1: 'off', F2: 'off', F3: 'off' })
    const s = await k.state()
    expect(s.levels).toEqual({ F1: 'off', F2: 'off', F3: 'off' })
    expect(s.alerts.some((a) => a.code === 'elementMissing' && a.feature === 'F0' && a.message.includes('已关闭'))).toBe(true)
    await until('面板显示已关闭的功能', async () => /已关闭秒杀改价、讲解、福袋和券/.test(await panelText()))
    await until('控制台状态区显示关闭', async () => /讲解\s*已关闭/.test(await k.consoleText()))
  })

  it('被自检关掉的功能，改配置也打不开', async () => {
    await app.js('console', 'window.wzk.getConfig().then((c) => window.wzk.setConfig({ ...c, levels: { F1: "confirm", F2: "confirm", F3: "confirm" }, limits: { ...c.limits, explainDedupeSec: 30 } }))')
    await sleep(300)
    expect((await k.state()).levels).toEqual({ F1: 'off', F2: 'off', F3: 'off' })
  })

  it('页面读取自己提的“找不到”和自检的告警各管各的：页面恢复了，自检那条还在（讲解还关着）；再自检通过，页面上还缺的那条也还在', async () => {
    const missing = async (feature?: string) => (await k.state()).alerts.filter((a) => a.code === 'elementMissing' && a.feature === feature).map((a) => a.message)
    // 改名的页面缺着东西满 15 秒，页面读取也提一条
    await until('页面读取提了找不到', async () => (await missing()).length === 1, 40_000)
    expect(await missing('F0')).toHaveLength(1)

    // 页面恢复正常：页面读取的那条收掉；功能还关着，自检的那条要还看得见
    await k.switchPage('')
    await until('页面读取的那条收掉了', async () => (await missing()).length === 0)
    expect((await k.state()).levels).toEqual({ F1: 'off', F2: 'off', F3: 'off' })
    expect(await missing('F0')).toHaveLength(1)
    const shown = await k.consoleText()
    expect(shown).toMatch(/开播自检：页面上找不到需要的元素，已关闭.*讲解/)
    expect(shown).toContain('再点一次“开播自检”会重新打开')

    // 页面上在线人数没了：不影响自检打开功能，但一直缺着
    await app.js('page', `[...document.querySelectorAll('body *')].filter((e) => !e.children.length && e.textContent.trim() === '在线人数').forEach((e) => e.parentElement.remove())`)
    await until('提了找不到在线人数', async () => (await missing()).some((m) => m.includes('在线人数')), 40_000)
    await k.recordInput()
    const report = await recheck()
    expect(report.disabled).toEqual({})
    expect(await missing('F0')).toEqual([])
    expect(await missing()).toEqual([expect.stringContaining('在线人数')])
    expect(await k.consoleText()).toContain('找不到：在线人数')
  })

  it('页面恢复正常后重新检查：元素找到了，档位按配置恢复，告警收掉', async () => {
    await k.switchPage('')
    await k.recordInput()
    const report = await recheck()
    expect(item(report, 'elements')?.status).toBe('pass')
    expect(report.disabled).toEqual({})
    const s = await k.state()
    expect(s.levels).toEqual({ F1: 'confirm', F2: 'confirm', F3: 'confirm' })
    expect(s.alerts.filter((a) => a.code === 'elementMissing')).toEqual([])
  })

  it('改版（样式名和层级全换）：规则照常认得出来，自检通过', async () => {
    await k.switchPage('variant=v2')
    await k.recordInput()
    const report = await recheck()
    for (const id of ['login', 'elements', 'products', 'grants']) expect(item(report, id)?.status).toBe('pass')
    expect(report.disabled).toEqual({})
  })

  it('每次自检写一条日志；自检全程只读页面，没有任何点击和键盘输入', async () => {
    const logs = app.logs().filter((l) => l['kind'] === 'selfCheck')
    expect(logs).toHaveLength(6)
    expect(logs[2]!['summary']).toContain('已关闭')
    expect(await k.inputs()).toEqual([])
    expect((await k.page()).clicks).toBe(0)
    // 自检不会把引擎从“已暂停”变成运行中
    expect((await k.state()).mode).toBe('paused')
    const p = await k.problems()
    expect(p.blocked).toEqual([])
    expect(p.mainErrors).toEqual([])
  })
})
