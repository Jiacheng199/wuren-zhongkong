/**
 * 链路 5：假页面的“改版”“点击没反应”“按钮改名”“登录失效”开关下，软件的表现要符合护栏：
 * 认得出来就照常做；认不出来、点了没反应、登录失效 → 告警、停掉自动执行，而不是乱点。
 * 口令靠语音回放按时间说出来（时间从软件启动算起），每句话之前先把页面切到对应的开关。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchApp, sleep, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：页面改版、点击没反应、登录失效', () => {
  let app: App
  let k: ReturnType<typeof kit>

  beforeAll(async () => {
    requireBuild()
    const base = mockConfig()
    app = await launchApp({
      config: { ...base, levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' }, limits: { ...base.limits, explainDedupeSec: 0, confirmExpireSec: 8 } },
      replay: ['00:12 讲解2号链接', '00:24 讲解4号链接', '00:34 讲解 4 号链接', '00:46 讲解6号链接', '00:58 讲解8号链接', '01:10 讲解 4 号链接'].join('\n')
    })
    k = kit(app)
    await k.resume()
  })
  afterAll(async () => {
    await app?.close()
  })

  /** 等某一句口令的结果；如果进了待确认就点确认，返回最终的记录 */
  async function sayAndConfirm(cartIndex: number, after: number) {
    const first = await until(
      `听到“讲解 ${cartIndex} 号”`,
      async () => {
        const s = await k.state()
        return [...s.pending, ...s.recent].find((r) => r.kind === 'explain' && r.cartIndex === cartIndex && r.createdAt > after)
      },
      20_000
    )
    if (first.status !== 'pendingConfirm') return first
    await k.confirm(first)
    return k.waitRecent(`讲解 ${cartIndex} 号的结果`, (r) => r.id === first.id && r.status !== 'executing', 20_000)
  }
  const softwareClicks = async (): Promise<number> => (await k.inputs()).filter((e) => e.type === 'mousedown').length

  it('改版（样式名和层级全换，按钮文字不变）：照常认得出来，讲解 2 号成功', async () => {
    await k.switchPage('variant=v2')
    await k.recordInput()
    const t = Date.now()
    const done = await sayAndConfirm(2, t)
    expect(done.status).toBe('succeeded')
    expect((await k.page()).explaining).toBe(2)
    expect(await softwareClicks()).toBe(1)
    expect((await k.state()).alerts.filter((a) => a.code === 'elementMissing')).toEqual([])
  })

  it('点击没反应：只点一次，回读对不上 → 记失败、告警、停掉 4 号的自动执行', async () => {
    await k.untilUptime(15)
    await k.switchPage('fault=noop')
    await k.recordInput()
    const t = Date.now()
    const done = await sayAndConfirm(4, t)
    expect(done.status).toBe('failed')
    expect(done.detail).toContain('已停止这个商品后续的自动执行')
    const s = await k.state()
    const alert = s.alerts.find((a) => a.code === 'pageActionFailed' || a.code === 'verifyMismatch')
    expect(alert?.feature).toBe('F2')
    await until('控制台显示告警', async () => (await k.consoleText()).includes('已停止这个商品后续的自动执行'))
    const page = await k.page()
    expect(page.explaining).toBe(0)
    // 页面收到 1 次点击（没反应），软件没有连点
    expect(page.clicks).toBe(1)
    expect(await softwareClicks()).toBe(1)
  })

  it('同一个商品再说一遍：降成“只提示”，不再进待确认，页面不再被点', async () => {
    const t = Date.now()
    const again = await sayAndConfirm(4, t)
    expect(again.status).toBe('hinted')
    expect(again.detail).toContain('之前操作失败，已停止自动执行')
    await sleep(1500)
    expect(await softwareClicks()).toBe(1)
  })

  it('按钮文字被平台改了：找不到“讲解”按钮 → 一下都不点，记失败并告警', async () => {
    await k.untilUptime(38)
    await k.switchPage('fault=renamed')
    await k.recordInput()
    const t = Date.now()
    const done = await sayAndConfirm(6, t)
    expect(done.status).toBe('failed')
    expect(await softwareClicks()).toBe(0)
    expect((await k.page()).clicks).toBe(0)
    expect((await k.state()).alerts.some((a) => a.code === 'pageActionFailed')).toBe(true)
  })

  it('登录失效：马上告警；这时的口令确认后一下都不点，记失败', async () => {
    await k.untilUptime(50)
    await k.switchPage('fault=login')
    await k.recordInput()
    const alert = await until('登录失效告警', async () => (await k.state()).alerts.find((a) => a.code === 'loginExpired'))
    expect(alert.message).toContain('重新登录')
    await until('控制台显示登录失效', async () => (await k.consoleText()).includes('登录已失效'))
    const t = Date.now()
    const done = await sayAndConfirm(8, t)
    expect(done.status).toBe('failed')
    expect(await softwareClicks()).toBe(0)
  })

  it('页面恢复正常后：登录告警自动收掉；被停掉的商品仍然只提示，直到运营“接管 → 恢复”', async () => {
    await k.untilUptime(62)
    await k.switchPage('')
    await k.recordInput()
    await until('登录失效告警收掉', async () => !(await k.state()).alerts.some((a) => a.code === 'loginExpired'))
    const t = Date.now()
    const still = await sayAndConfirm(4, t)
    expect(still.status).toBe('hinted')
    expect(await softwareClicks()).toBe(0)

    await k.takeover()
    await until('已暂停', async () => (await k.state()).mode === 'paused')
    await k.resume()
    const s = await k.state()
    expect(s.alerts.filter((a) => a.code === 'pageActionFailed' || a.code === 'verifyMismatch')).toEqual([])
  })

  it('主进程没有报错、没有没人接的异常，全程没有往外发请求', async () => {
    const p = await k.problems()
    expect(p.blocked).toEqual([])
    expect(p.mainErrors).toEqual([])
  })
})
