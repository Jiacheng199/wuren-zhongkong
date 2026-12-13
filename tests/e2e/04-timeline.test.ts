/**
 * 链路 4：直播脚本到点 → 福袋、秒杀改价（确认档）。
 * 假页面一打开就是“已开播 12 分 34 秒”，所以“开播第 13 分钟”≈ 启动后 26 秒，“第 14 分钟”≈ 86 秒。
 * - 福袋：到点 → 待确认 → 确认 → 页面上已发放；同一个福袋 5 分钟内再触发被拦下。
 * - 秒杀：价格在上下限内的能改并回读成功；超出上下限的被拦下并告警；到时长后恢复原价。
 * - 每条脚本规则只触发一次（开播时间不漂移）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ActionRecord } from '@shared/types'
import { launchApp, sleep, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：直播脚本、福袋、秒杀改价', () => {
  let app: App
  let k: ReturnType<typeof kit>
  let liveStartedAt: number | undefined

  beforeAll(async () => {
    requireBuild()
    const base = mockConfig()
    // 5 号在商品表里的标题和页面上对不上（排品错位）
    base.products[4]!.title = '完全是另一个商品'
    app = await launchApp({
      config: {
        ...base,
        levels: { F1: 'confirm', F2: 'hint', F3: 'confirm' },
        limits: { ...base.limits, confirmExpireSec: 30 },
        timeline: [
          { id: 'bag-13', name: '开场福袋', enabled: true, trigger: { type: 'atMinute', minute: 13 }, action: { kind: 'grantLuckyBag', targetName: '开场福袋' } },
          { id: 'bag-14', name: '再发一次开场福袋', enabled: true, trigger: { type: 'atMinute', minute: 14 }, action: { kind: 'grantLuckyBag', targetName: '开场福袋' } },
          { id: 'flash-3', name: '3 号秒杀', enabled: true, trigger: { type: 'atMinute', minute: 13 }, action: { kind: 'flashStart', productId: '10003', toPrice: 99, toStock: 20, durationMinutes: 1 } },
          // 4 号的下限是 30 元（原价 59 的一半），9 元低于下限
          { id: 'flash-4', name: '4 号秒杀（价格配错）', enabled: true, trigger: { type: 'atMinute', minute: 13 }, action: { kind: 'flashStart', productId: '10004', toPrice: 9, durationMinutes: 1 } },
          { id: 'flash-5', name: '5 号秒杀（排品错位）', enabled: true, trigger: { type: 'atMinute', minute: 13 }, action: { kind: 'flashStart', productId: '10005', toPrice: 29, durationMinutes: 1 } }
        ]
      }
    })
    k = kit(app)
    // 假页面一加载就显示“已开播 12 分 34 秒”，离第 13 分钟只有 26 秒：机器慢的时候，启动加恢复就可能超过 26 秒。
    // 所以由测试自己拨假页面的开播时间：先拨回“已开播 9 分钟”（界面只显示 5 分钟内的脚本动作，离第 13 分钟留 4 分钟），准备好了、看过“到点之前”，再拨到 12 分 55 秒。
    await setElapsed(9 * 60)
    await k.resume()
  })
  /** 把假页面的“已开播时长”拨到 sec 秒，等软件认了这个开播时间（差 5 秒以内）再返回 */
  async function setElapsed(sec: number): Promise<void> {
    await until(
      `软件读到开播时长 ${sec} 秒`,
      async () => {
        const want = await app.js<number>('page', `(() => { const m = window.__mock; if (!m.__e2eElapsed || m.__e2eElapsed.sec !== ${sec}) { m.state.startedAt = Date.now() - ${sec} * 1000; m.__e2eElapsed = { sec: ${sec} } } return m.state.startedAt })()`)
        const got = (await k.state()).liveStartedAt
        return got !== undefined && Math.abs(got - want) < 5000
      },
      30_000
    )
  }
  afterAll(async () => {
    await app?.close()
  })

  it('到点之前：控制台“即将执行”和提词屏“下一个脚本动作”里能看到', async () => {
    const upcoming = await until('即将执行里有福袋和秒杀', async () => {
      const u = (await k.state()).upcoming
      return u.length >= 4 ? u : undefined
    })
    expect(upcoming.map((u) => u.ruleId)).toEqual(expect.arrayContaining(['bag-13', 'bag-14', 'flash-3', 'flash-4']))
    await until('控制台显示即将执行', async () => (await k.consoleText()).includes('发放福袋「开场福袋」'))
    await k.clickFooter('提词屏')
    await until('提词屏显示下一个脚本动作', async () => /福袋|秒杀/.test(await k.prompterText().catch(() => '')))
    expect((await k.page()).clicks).toBe(0)
  })

  let bag: ActionRecord
  let flash3: ActionRecord
  let flash5: ActionRecord

  it('第 13 分钟到点：福袋和 3 号秒杀进入待确认；4 号秒杀超出上下限，被拦下并告警', async () => {
    // 还没到点：没有任何脚本动作触发过
    expect(app.logs().filter((l) => (l['reason'] as { type?: string } | undefined)?.type === 'timeline')).toEqual([])
    await setElapsed(12 * 60 + 55)
    liveStartedAt = (await k.state()).liveStartedAt
    bag = await k.waitPending('开场福袋', (r) => r.kind === 'grantLuckyBag', 45_000)
    flash3 = await k.waitPending('3 号秒杀', (r) => r.kind === 'flashStart' && r.cartIndex === 3)
    flash5 = await k.waitPending('5 号秒杀', (r) => r.kind === 'flashStart' && r.cartIndex === 5)
    expect(bag.reason).toMatchObject({ type: 'timeline', ruleId: 'bag-13' })
    expect(flash3).toMatchObject({ toPrice: 99, fromPrice: 129, toStock: 20, productId: '10003' })

    const s = await k.state()
    const flash4 = s.recent.find((r) => r.kind === 'flashStart' && r.cartIndex === 4)
    expect(flash4?.status).toBe('blocked')
    expect(flash4?.detail).toContain('超出上下限（30–71 元）')
    expect(s.alerts.find((a) => a.code === 'priceOutOfRange')?.message).toContain('4 号目标价 9 元超出上下限')
    await until('控制台显示改价被拦下的告警', async () => (await k.consoleText()).includes('改价被拦下'))
    // 还没人确认：页面一下都没被点
    expect((await k.page()).clicks).toBe(0)
  })

  it('确认福袋 → 页面上“已发放”，回读成功', async () => {
    await k.confirm(bag)
    const done = await k.waitRecent('福袋发放结果', (r) => r.id === bag.id && (r.status === 'succeeded' || r.status === 'failed'))
    expect(done.status).toBe('succeeded')
    expect(done.detail).toContain('页面显示已发放')
    const page = await k.page()
    expect(page.bags.find((b) => b.name === '开场福袋')?.status).toBe('granted')
    // 别的福袋和券没被碰
    expect(page.bags.find((b) => b.name === '整点福袋')?.status).toBe('ready')
    expect(page.coupons.map((c) => c.status)).toEqual(['ready', 'ready', 'soldout'])
    expect(page.clicks).toBe(1)
  })

  it('确认 3 号秒杀 → 页面上价格改成 99、库存 20，回读成功', async () => {
    await k.confirm(flash3)
    const done = await k.waitRecent('3 号改价结果', (r) => r.id === flash3.id && (r.status === 'succeeded' || r.status === 'failed'), 20_000)
    expect(done.status).toBe('succeeded')
    expect(done.detail).toContain('页面回读一致')
    const page = await k.page()
    expect(page.cart.find((p) => p.index === 3)).toMatchObject({ price: 99, stock: 20 })
    expect(page.saves).toBe(1)
    expect(page.editing).toBe(0)
    // 4 号（被拦下的）一分钱没动
    expect(page.cart.find((p) => p.index === 4)).toMatchObject({ price: 59, stock: 99 })
  })

  it('确认 5 号秒杀：页面上 5 号的标题和商品表对不上 → 不改价，告警，停掉这个商品的自动执行', async () => {
    await k.confirm(flash5)
    const done = await k.waitRecent('5 号改价结果', (r) => r.id === flash5.id && (r.status === 'succeeded' || r.status === 'failed'), 30_000)
    expect(done.status).toBe('failed')
    expect(done.detail).toContain('不是同一个商品')
    const page = await k.page()
    expect(page.cart.find((p) => p.index === 5)).toMatchObject({ price: 39, stock: 92 })
    expect(page.saves).toBe(1)
    expect((await k.state()).alerts.some((a) => a.code === 'pageActionFailed' && a.feature === 'F1')).toBe(true)
  })

  it('第 14 分钟：同一个福袋 5 分钟内再触发，被拦下，页面没被点', async () => {
    const blocked = await k.waitRecent('第二次福袋被拦下', (r) => r.kind === 'grantLuckyBag' && r.reason.type === 'timeline' && r.reason.ruleId === 'bag-14', 90_000)
    expect(blocked.status).toBe('blocked')
    expect(blocked.detail).toBe('同一个福袋或券两次发放至少间隔 5 分钟')
  }, 100_000)

  it('3 号秒杀到 1 分钟：提交“恢复原价”→ 确认 → 页面上价格回到 129，回读成功', async () => {
    const end = await k.waitPending('3 号恢复原价', (r) => r.kind === 'flashEnd' && r.cartIndex === 3, 30_000)
    expect(end).toMatchObject({ toPrice: 129, fromPrice: 99 })
    await k.confirm(end)
    const done = await k.waitRecent('3 号恢复原价结果', (r) => r.id === end.id && (r.status === 'succeeded' || r.status === 'failed'), 20_000)
    expect(done.status).toBe('succeeded')
    expect((await k.page()).cart.find((p) => p.index === 3)?.price).toBe(129)
  })

  it('之后 12 秒：每条规则只触发过一次，开播时间没有往后跳，没有多余的点击', async () => {
    const clicks = (await k.page()).clicks
    await sleep(12_000)
    const s = await k.state()
    // 开播时间取“最早的一次估计”：页面计时显示滞后时，它只会被修正得更早一点（慢的机器上差几秒），不会往后跳
    expect(s.liveStartedAt).toBeDefined()
    expect(s.liveStartedAt!).toBeLessThanOrEqual(liveStartedAt!)
    expect(liveStartedAt! - s.liveStartedAt!).toBeLessThan(10_000)
    const fired = app.logs().filter((l) => (l['status'] === 'pendingConfirm' || l['status'] === 'blocked' || l['status'] === 'hinted') && (l['reason'] as { type?: string } | undefined)?.type === 'timeline')
    const count = (ruleId: string, kind: string): number => fired.filter((l) => (l['reason'] as { ruleId?: string }).ruleId === ruleId && l['kind'] === kind).length
    expect(count('bag-13', 'grantLuckyBag')).toBe(1)
    expect(count('bag-14', 'grantLuckyBag')).toBe(1)
    expect(count('flash-3', 'flashStart')).toBe(1)
    expect(count('flash-3', 'flashEnd')).toBe(1)
    expect(count('flash-4', 'flashStart')).toBe(1)
    // 没人确认的动作不会自己执行
    const page = await k.page()
    expect(page.clicks).toBe(clicks)
    expect(page.cart.find((p) => p.index === 3)?.price).toBe(129)
  })

  it('改价的日志带商品、原价、目标价，能看出“改了、也恢复了”', () => {
    const ok = app.logs().filter((l) => l['status'] === 'succeeded' && l['cartIndex'] === 3)
    expect(ok.map((l) => [l['kind'], l['fromPrice'], l['toPrice']])).toEqual([
      ['flashStart', 129, 99],
      ['flashEnd', 99, 129]
    ])
    for (const l of ok) expect(l['reason']).toMatchObject({ type: 'timeline', ruleId: 'flash-3', ruleName: '3 号秒杀' })
  })

  it('全程没有往外发任何网络请求，主进程和界面没有报错', async () => {
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  })
})
