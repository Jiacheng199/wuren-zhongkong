/**
 * 链路 2：F2 确认档 + 人工优先。
 * - “讲解 3 号链接” → 控制台出现待确认 → 点确认 → 假页面 3 号变成讲解中 → 回读成功 → 日志四要素齐全。
 * - 运营自己在页面上点了 5 号的“讲解” → 10 秒内再说口令，软件不再自动点讲解。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchApp, sleep, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：确认档讲解、人工优先', () => {
  let app: App
  let k: ReturnType<typeof kit>

  beforeAll(async () => {
    requireBuild()
    app = await launchApp({
      // 档位在界面上调（见第一个用例），这里先是默认的提示档
      config: mockConfig(),
      replay: ['00:12 讲解3号链接', '00:26 讲解7号链接', '00:40 讲解 8 号链接', '00:47 停一下'].join('\n')
    })
    k = kit(app)
  })
  afterAll(async () => {
    await app?.close()
  })

  it('在配置窗口把 F2 调到确认档并保存：引擎和控制台马上跟着变', async () => {
    await k.clickConsole('footer button:nth-of-type(1)')
    await sleep(1200)
    // 和点“保存”走的是同一条线：配置窗口 → config:set → 存盘 → 引擎
    await app.js('config', 'window.wzk.getConfig().then((c) => window.wzk.setConfig({ ...c, levels: { ...c.levels, F2: "confirm" } }))')
    expect((await k.state()).levels.F2).toBe('confirm')
    await k.resume()
    await until('控制台显示讲解是确认档', async () => /讲解\s*确认/.test(await k.consoleText()))
  })

  it('“讲解 3 号链接” → 待确认 → 确认 → 页面上 3 号讲解中 → 回读成功', async () => {
    const pending = await k.waitPending('讲解 3 号', (r) => r.kind === 'explain' && r.cartIndex === 3, 20_000)
    expect(pending.status).toBe('pendingConfirm')
    expect(pending.productId).toBe('10003')
    // 还没确认：页面没被点
    expect((await k.page()).clicks).toBe(0)
    await until('控制台显示待确认', async () => (await k.consoleText()).includes('该切到 3 号了'))

    await k.confirm(pending)
    const done = await k.waitRecent('讲解 3 号成功', (r) => r.id === pending.id && (r.status === 'succeeded' || r.status === 'failed'))
    expect(done.status).toBe('succeeded')
    expect(done.detail).toContain('页面显示讲解中')
    const page = await k.page()
    expect(page.explaining).toBe(3)
    expect(page.clicks).toBe(1)
    // 页面状态回到引擎：当前讲解 3 号
    const current = await until('引擎知道当前讲解 3 号', async () => (await k.state()).currentExplain)
    expect(current).toMatchObject({ cartIndex: 3, productId: '10003' })
  })

  it('日志里这一次操作有：时间、触发原因、动作、结果', () => {
    const logs = app.logs().filter((l) => l['kind'] === 'explain' && l['cartIndex'] === 3)
    expect(logs.map((l) => l['status'])).toEqual(['pendingConfirm', 'executing', 'succeeded'])
    expect(new Set(logs.map((l) => l['actionId'])).size).toBe(1)
    for (const l of logs) {
      expect(typeof l['at']).toBe('number')
      expect(l['reason']).toMatchObject({ type: 'voice', text: '讲解3号链接', verb: '讲解', cartIndex: 3 })
    }
    expect(logs[2]!['detail']).toContain('讲解中')
  })

  it('软件自己点的那一下，不会被当成运营手动点击', () => {
    expect(app.logs().filter((l) => (l['reason'] as { type?: string } | undefined)?.type === 'manual')).toEqual([])
  })

  it('运营自己在页面上点了 5 号“讲解” → 10 秒内说“讲解 7 号链接”，软件不点', async () => {
    await k.untilUptime(21)
    await k.operatorClicksExplain(5)
    await sleep(600)
    const before = await k.page()
    expect(before.explaining).toBe(5)
    expect(before.clicks).toBe(2)
    expect(app.logs().some((l) => l['kind'] === 'explain' && (l['reason'] as { type?: string } | undefined)?.type === 'manual')).toBe(true)

    const blocked = await k.waitRecent('7 号被人工优先拦下', (r) => r.kind === 'explain' && r.cartIndex === 7, 15_000)
    expect(blocked.status).toBe('blocked')
    expect(blocked.detail).toContain('运营刚手动操作过')
    expect((await k.state()).pending).toEqual([])
    await sleep(2000)
    expect((await k.page()).clicks).toBe(2)
  })

  it('过了 10 秒，同类口令恢复正常（重新进入待确认）', async () => {
    const pending = await k.waitPending('讲解 8 号', (r) => r.kind === 'explain' && r.cartIndex === 8, 25_000)
    expect(pending.status).toBe('pendingConfirm')
  })

  it('主播说“停一下”：等同一键接管，等确认的动作取消，之后不再自动操作', async () => {
    const s = await until(
      '听到“停一下”后暂停',
      async () => {
        const now = await k.state()
        return now.mode === 'paused' ? now : undefined
      },
      20_000
    )
    expect(s.pausedBy).toBe('voice')
    expect(s.pending).toEqual([])
    expect(s.recent.find((r) => r.kind === 'explain' && r.cartIndex === 8)?.status).toBe('cancelled')
    expect(app.logs().find((l) => l['kind'] === 'takeover')?.['summary']).toContain('主播口令')
    await until('控制台显示已暂停', async () => (await k.consoleText()).includes('已暂停'))
  })

  it('全程没有往外发任何网络请求，主进程和界面没有报错', async () => {
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  })
})
