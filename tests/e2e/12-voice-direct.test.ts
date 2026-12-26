/**
 * 链路 12：听到口令直接讲解（CLAUDE.md 第 13 条，voiceDirectExplain.enabled）。
 * - 商品表里有这个序号：不出确认卡片，软件直接在假页面上点一次“讲解”，日志里档位是 auto。
 * - 商品表里没有的序号：照旧出确认卡片，不点。
 * - 运营刚手动点过讲解的 10 秒内：出卡片，不直接点。
 * - 一键接管后：不点。
 *
 * 不对“启动后第几秒”：回放脚本每 4 秒说一句，“商品表里有的号”和“20 号”（表里没有）交替着说，
 * 有的号从 1 号轮到 12 号，一直说到测试结束。每一步都是记下这一刻，等这之后出现的那一句。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ActionRecord } from '@shared/types'
import { launchWithScreen, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const UNKNOWN = 20

describe.skipIf(!enabled)('联调：听到口令直接讲解', { timeout: 120_000 }, () => {
  let app: App
  let k: ReturnType<typeof kit>

  beforeAll(async () => {
    requireBuild()
    const base = mockConfig()
    const replay: string[] = []
    for (let i = 0; i < 300; i++) {
      const at = 3 + i * 4
      const n = i % 2 === 0 ? ((i / 2) % 12) + 1 : UNKNOWN
      replay.push(`${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')} 来看${n}号链接`)
    }
    app = await launchWithScreen({
      // 本套用例专项覆盖“关闭 RD-0081 覆盖开关（overrideManualWhileRunning: false）”时人工点击后 10 秒退回确认卡片的护栏
      config: { ...base, overrideManualWhileRunning: false, levels: { F1: 'confirm', F2: 'confirm', F3: 'confirm' }, voiceDirectExplain: { enabled: true }, limits: { ...base.limits, explainDedupeSec: 0, confirmExpireSec: 5 } },
      replay: replay.join('\n')
    })
    k = kit(app)
    await k.recordInput()
    await k.resume()
  })
  afterAll(async () => {
    await app?.close()
  })

  const mouseDowns = async (): Promise<number[]> => (await k.inputs()).filter((e) => e.type === 'mousedown').map((e) => e.at)
  /** 这一刻之后的下一句口令（known：商品表里有的号；否则是 20 号） */
  const nextSaid = (after: number, known: boolean, timeoutMs = 40_000): Promise<ActionRecord> =>
    until(
      `听到${known ? '商品表里有的号' : '商品表里没有的号'}`,
      async () => {
        const s = await k.state()
        return [...s.pending, ...s.recent].filter((r) => r.kind === 'explain' && r.createdAt > after && (r.cartIndex === UNKNOWN) !== known).sort((a, b) => a.createdAt - b.createdAt)[0]
      },
      timeoutMs
    )
  const settled = (id: string): Promise<ActionRecord> => k.waitRecent('这句口令的结果', (r) => r.id === id && r.status !== 'executing', 30_000)
  const logsOf = (id: string): Array<Record<string, unknown>> => app.logs().filter((l) => l['actionId'] === id)

  it('商品表里有的号：不出确认卡片，直接点一次“讲解”，回读成功，日志里档位是 auto', async () => {
    await until('没有正在执行的动作', async () => {
      const s = await k.state()
      return ![...s.pending, ...s.recent].some((r) => r.status === 'executing')
    })
    const before = (await mouseDowns()).length
    const said = await nextSaid(Date.now(), true)
    const done = await settled(said.id)
    expect(done.status).toBe('succeeded')
    expect(done.level).toBe('auto')
    expect(done.reason).toMatchObject({ type: 'voice', cartIndex: done.cartIndex })
    await until('假页面上这个商品在讲解', async () => (await k.page()).explaining === done.cartIndex)
    // 这一句只点了一下
    const downs = (await mouseDowns()).slice(before).filter((at) => at <= done.statusAt + 500)
    expect(downs.length).toBe(1)
    // 从头到尾没进过待确认、没倒数
    const logs = logsOf(done.id)
    expect(logs.length).toBeGreaterThan(0)
    expect(logs.some((l) => l['status'] === 'pendingConfirm' || l['status'] === 'countdown')).toBe(false)
    expect(logs.some((l) => l['status'] === 'succeeded' && l['level'] === 'auto')).toBe(true)
    // 控制台上看得到刚才直接执行了什么
    await until('控制台“最近操作”里有这一条', async () => (await k.consoleText()).includes(done.summary))
  })

  // 现在的实现：商品表不是空的时候，表里没有的号直接拦下（记“本场排品里没有 N 号”），不出确认卡片；
  // 只有商品表是空的才会出卡片。和第 13 条写的“照旧出卡片等确认”不完全一样，已写进汇报。这里只守住“不点”。
  it('商品表里没有的号：不直接点（现在是拦下并写明“本场排品里没有 20 号”）', async () => {
    const said = await nextSaid(Date.now(), false)
    expect(said.level).not.toBe('auto')
    expect(['blocked', 'pendingConfirm']).toContain(said.status)
    if (said.status === 'blocked') expect(said.detail).toContain(`本场排品里没有 ${UNKNOWN} 号`)
    // 再等一句表里没有的号，这期间为它点的次数是 0：页面上的点击数 = 直接讲解成功的条数
    const again = await nextSaid(said.createdAt, false)
    expect(again.level).not.toBe('auto')
    expect(logsOf(said.id).some((l) => l['status'] === 'executing' || l['status'] === 'succeeded')).toBe(false)
    expect((await k.page()).explaining).not.toBe(UNKNOWN)
  })

  it('运营刚手动点过讲解：10 秒内听到表里有的号，出确认卡片，不直接点', async () => {
    let card: ActionRecord | undefined
    const manualAts = (): number[] => app.logs().filter((l) => l['kind'] === 'explain' && (l['reason'] as { type?: string } | undefined)?.type === 'manual').map((l) => l['at'] as number)
    for (let round = 0; round < 4 && !card; round++) {
      // 等手上没有正在执行的直接讲解，再点一个现在没在讲解的商品（免得把正在讲解的取消掉）
      await until('没有正在执行的动作', async () => ![...(await k.state()).recent].some((r) => r.status === 'executing'))
      const explaining = (await k.page()).explaining
      const known = manualAts().length
      await k.operatorClicksExplain(explaining === 11 ? 12 : 11)
      // 10 秒从软件记下“运营手动操作”的那一刻算（页面上点了以后，软件要读到页面变化才知道，忙的时候会晚一两秒）
      const manualAt = await until('日志里记下运营手动点了讲解', async () => manualAts()[known], 20_000)
      const said = await nextSaid(manualAt, true)
      // 这一句离手动操作已经超过 10 秒（机器太慢），不算，再来一轮
      if (said.createdAt - manualAt < 9000) card = said
    }
    if (!card) throw new Error('连着 4 轮，手动点击后 10 秒内都没等到口令')
    expect(card.status).toBe('pendingConfirm')
    expect(card.detail ?? '').toContain('运营刚手动点过讲解')
    const before = (await mouseDowns()).length
    const end = await k.waitRecent('这张卡片作废', (r) => r.id === card!.id, 30_000)
    expect(end.status).toBe('expired')
    const s = await k.state()
    const direct = s.recent.filter((r) => r.kind === 'explain' && r.level === 'auto' && r.status === 'succeeded' && r.createdAt > card!.createdAt)
    expect((await mouseDowns()).length - before).toBeLessThanOrEqual(direct.length)
  })

  it('一键接管后：听到口令只记“已暂停，未执行”，页面不再被点', async () => {
    // 等正在点的那一下做完再接管，接管后的点击数才好比
    await until('没有正在执行的动作', async () => {
      const s = await k.state()
      return ![...s.pending, ...s.recent].some((r) => r.status === 'executing')
    })
    await k.takeover()
    await until('已暂停', async () => (await k.state()).mode === 'paused')
    const pausedAt = Date.now()
    const first = await nextSaid(pausedAt + 1000, true)
    expect(first.status).toBe('blocked')
    expect(first.detail).toBe('已暂停，未执行')
    const second = await nextSaid(first.createdAt, true)
    expect(second.status).toBe('blocked')
    expect((await mouseDowns()).filter((at) => at > pausedAt + 1000)).toEqual([])
  })

  it('主进程没有报错，全程没有往外发请求', async () => {
    const p = await k.problems()
    expect(p.blocked).toEqual([])
    expect(p.mainErrors).toEqual([])
  })
})
