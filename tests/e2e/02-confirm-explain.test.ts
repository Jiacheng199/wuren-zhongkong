/**
 * 链路 2：F2 确认档 + 人工优先 + “停一下”。
 * - “讲解 3 号链接” → 控制台出现待确认 → 点确认 → 假页面 3 号变成讲解中 → 回读成功 → 日志四要素齐全。
 * - 运营自己在页面上点了“讲解” → 10 秒内再说口令，软件不再自动点讲解；过了 10 秒恢复正常。
 * - 主播说“停一下”：等同一键接管，等确认的动作取消。
 *
 * 不对“启动后第几秒”：回放脚本把几句口令轮着说、一直说到测试结束，每一步记下这一刻，等这之后出现的那一句；
 * 人工优先的 10 秒从日志里“运营手动操作”那一条的时间算，口令落在窗口外（机器太慢）就再来一轮。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ActionRecord } from '@shared/types'
import { launchApp, launchWithScreen, until, type App } from './app'
import { cycleScript, enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：确认档讲解、人工优先', { timeout: 120_000 }, () => {
  let app: App
  let k: ReturnType<typeof kit>

  beforeAll(async () => {
    requireBuild()
    const base = mockConfig()
    app = await launchWithScreen({
      // 档位在界面上调（见第一个用例），这里先是默认的提示档。
      // 确认请求 5 秒作废：同一个号每 9 秒说一次，上一张卡片一定已经作废，不会被“相同的动作正在处理中”挡掉
      // 本套用例专项覆盖“关闭 RD-0081 覆盖开关（overrideManualWhileRunning: false）”时的 10 秒人工优先护栏
      config: { ...base, overrideManualWhileRunning: false, limits: { ...base.limits, confirmExpireSec: 5 } },
      replay: cycleScript(['讲解3号链接', '讲解7号链接', '讲解 8 号链接'], 3)
    })
    k = kit(app)
  })
  afterAll(async () => {
    await app?.close()
  })

  /** 这一刻之后的下一条某个号的讲解（可以再加条件） */
  const nextExplain = (cartIndex: number, after: number, extra: (r: ActionRecord) => boolean = () => true, timeoutMs = 40_000): Promise<ActionRecord> =>
    until(
      `听到“讲解 ${cartIndex} 号”`,
      async () => {
        const s = await k.state()
        return [...s.pending, ...s.recent].filter((r) => r.kind === 'explain' && r.cartIndex === cartIndex && r.createdAt > after && extra(r)).sort((a, b) => a.createdAt - b.createdAt)[0]
      },
      timeoutMs
    )

  it('在开播配置把 F2 调到确认档并保存：引擎和控制台马上跟着变', async () => {
    await k.clickFooter('开播配置')
    await until('开播配置显示讲解档位', async () => (await app.js<string>('config', 'document.body.innerText').catch(() => '')).includes('我确认后再讲'), 30_000)
    // 和点“保存”走的是同一条线：开播配置 → config:set → 存盘 → 引擎
    await app.js('config', 'window.wzk.getConfig().then((c) => window.wzk.setConfig({ ...c, levels: { ...c.levels, F2: "confirm" } }))')
    await until('引擎变成确认档', async () => (await k.state()).levels.F2 === 'confirm')
    await k.resume()
    await until('控制台显示讲解是确认档', async () => /讲解\s*确认/.test(await k.consoleText()))
  })

  let confirmedId = ''

  it('“讲解 3 号链接” → 待确认 → 确认 → 页面上 3 号讲解中 → 回读成功', async () => {
    let done: ActionRecord | undefined
    let after = Date.now()
    for (let round = 0; round < 6 && !done; round++) {
      const pending = await nextExplain(3, after, (r) => r.status === 'pendingConfirm' || r.status === 'expired')
      after = pending.createdAt
      if (pending.status !== 'pendingConfirm') continue
      expect(pending.productId).toBe('10003')
      // 还没确认：页面没被点
      expect((await k.page()).clicks).toBe(0)
      await until('控制台显示待确认', async () => (await k.consoleText()).includes('该切到 3 号了'))
      await k.confirm(pending).catch(() => undefined)
      const end = await k.waitRecent('讲解 3 号的结果', (r) => r.id === pending.id && r.status !== 'executing' && r.status !== 'pendingConfirm', 30_000)
      // 点到之前就作废了（机器太慢）：等下一轮
      if (end.status !== 'expired') done = end
    }
    if (!done) throw new Error('连着 6 轮都没来得及确认“讲解 3 号”')
    expect(done.status).toBe('succeeded')
    expect(done.detail).toContain('页面显示讲解中')
    confirmedId = done.id
    const page = await k.page()
    expect(page.explaining).toBe(3)
    expect(page.clicks).toBe(1)
    // 页面状态回到引擎：当前讲解 3 号
    const current = await until('引擎知道当前讲解 3 号', async () => (await k.state()).currentExplain)
    expect(current).toMatchObject({ cartIndex: 3, productId: '10003' })
  })

  it('日志里这一次操作有：时间、触发原因、动作、结果', () => {
    const logs = app.logs().filter((l) => l['actionId'] === confirmedId)
    expect(logs.map((l) => l['status'])).toEqual(['pendingConfirm', 'executing', 'succeeded'])
    for (const l of logs) {
      expect(typeof l['at']).toBe('number')
      expect(l['reason']).toMatchObject({ type: 'voice', text: '讲解3号链接', verb: '讲解', cartIndex: 3 })
    }
    expect(logs[2]!['detail']).toContain('讲解中')
  })

  it('软件自己点的那一下，不会被当成运营手动点击', () => {
    expect(app.logs().filter((l) => (l['reason'] as { type?: string } | undefined)?.type === 'manual')).toEqual([])
  })

  /** 运营手动点讲解时，引擎记下的时间（日志里 reason.type 是 manual 的那一条） */
  const manualLogAts = (): number[] => app.logs().filter((l) => l['kind'] === 'explain' && (l['reason'] as { type?: string } | undefined)?.type === 'manual').map((l) => l['at'] as number)
  let manualAt = 0

  it('运营自己在页面上点了“讲解” → 10 秒内说“讲解 7 号链接”，软件不点', async () => {
    let blocked: ActionRecord | undefined
    for (let round = 0; round < 4 && !blocked; round++) {
      const target = (await k.page()).explaining === 5 ? 6 : 5
      const clicksBefore = (await k.page()).clicks
      const known = manualLogAts().length
      await k.operatorClicksExplain(target)
      await until(`页面上 ${target} 号讲解中`, async () => (await k.page()).explaining === target)
      // 运营那一下页面收到了，软件把它记成了“运营手动操作”
      manualAt = await until('日志里记下运营手动点了讲解', async () => manualLogAts()[known])
      expect((await k.page()).clicks).toBe(clicksBefore + 1)
      const seven = await nextExplain(7, manualAt)
      // 口令落在 10 秒窗口外（机器太慢）：不算，再来一轮
      if (seven.createdAt - manualAt < 9000) blocked = seven
    }
    if (!blocked) throw new Error('连着 4 轮，运营点过之后 10 秒内都没等到“讲解 7 号”')
    expect(blocked.status).toBe('blocked')
    expect(blocked.detail).toContain('运营刚手动操作过')
    expect((await k.state()).pending.filter((r) => r.cartIndex === 7)).toEqual([])
    // 窗口里软件一下都没点：页面点击数只有确认 3 号那 1 下 + 运营自己点的
    expect((await k.page()).clicks).toBe(1 + manualLogAts().length)
  })

  it('过了 10 秒，同类口令恢复正常（重新进入待确认）', async () => {
    const pending = await nextExplain(8, manualAt + 10_000, (r) => r.status !== 'blocked')
    expect(pending.status === 'pendingConfirm' || pending.status === 'expired').toBe(true)
    expect(pending.level).toBe('confirm')
  })

  it('全程没有往外发任何网络请求，主进程和界面没有报错', async () => {
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  })
})

describe.skipIf(!enabled)('联调：主播说“停一下”', { timeout: 120_000 }, () => {
  let app: App
  let k: ReturnType<typeof kit>

  beforeAll(async () => {
    requireBuild()
    const base = mockConfig()
    // “讲解 8 号链接”和“停一下”轮着说，每 3 秒一句。恢复之后，下一句要是“停一下”（这时还没有待确认的），
    // 就再恢复一次，直到先有一张 8 号的卡片、再听到“停一下”
    app = await launchApp({
      config: { ...base, levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' }, limits: { ...base.limits, explainDedupeSec: 0, confirmExpireSec: 30 } },
      replay: cycleScript(['讲解 8 号链接', '停一下'], 3)
    })
    k = kit(app)
  })
  afterAll(async () => {
    await app?.close()
  })

  it('等同一键接管：等确认的动作取消，之后不再自动操作', async () => {
    let cancelled: ActionRecord | undefined
    let s = await k.state()
    for (let round = 0; round < 5 && !cancelled; round++) {
      await k.resume()
      const resumedAt = Date.now()
      s = await until(
        '听到“停一下”后暂停',
        async () => {
          const now = await k.state()
          return now.mode === 'paused' && (now.pausedAt ?? 0) > resumedAt ? now : undefined
        },
        30_000
      )
      cancelled = s.recent.find((r) => r.kind === 'explain' && r.cartIndex === 8 && r.status === 'cancelled' && r.createdAt > resumedAt)
    }
    if (!cancelled) throw new Error('连着 5 轮，“停一下”之前都没有 8 号的待确认')
    expect(s.pausedBy).toBe('voice')
    expect(s.pending).toEqual([])
    expect(cancelled.detail).toBe('一键接管，已取消')
    expect(app.logs().find((l) => l['kind'] === 'takeover')?.['summary']).toContain('主播口令')
    await until('控制台显示已暂停', async () => (await k.consoleText()).includes('已暂停'))
    // 暂停期间说的口令只记“已暂停，未执行”
    const pausedAt = s.pausedAt ?? 0
    const later = await until('暂停后又听到 8 号', async () => (await k.state()).recent.find((r) => r.kind === 'explain' && r.cartIndex === 8 && r.createdAt > pausedAt), 20_000)
    expect(later.status).toBe('blocked')
    expect(later.detail).toBe('已暂停，未执行')
    expect((await k.page()).clicks).toBe(0)
  })

  it('全程没有往外发任何网络请求，主进程和界面没有报错', async () => {
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  })
})
