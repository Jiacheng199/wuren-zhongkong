/**
 * 链路 16：“各功能档位”里手动选的自动档（CLAUDE.md 第 17 条，levels.F2 = 'auto'）。
 * - 配置里存的 auto 不再被降成确认：软件读进来仍是 auto。
 * - 商品表里有的号：进倒数（不是待确认），3 秒后软件自己在假页面上点一次“讲解”，回读成功。
 * - 倒数中点取消：不点。
 * - 商品表里没有的号：不倒数，不点。
 * - 一键接管后：不点。
 *
 * 不对“启动后第几秒”：回放脚本每 6 秒说一句，“商品表里有的号”和“20 号”（表里没有）交替着说。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ActionRecord } from '@shared/types'
import { launchWithScreen, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const UNKNOWN = 20

describe.skipIf(!enabled)('联调：手动选的自动档（讲解）', { timeout: 150_000 }, () => {
  let app: App
  let k: ReturnType<typeof kit>

  beforeAll(async () => {
    requireBuild()
    const base = mockConfig()
    const replay: string[] = []
    for (let i = 0; i < 300; i++) {
      const at = 3 + i * 6
      const n = i % 2 === 0 ? ((i / 2) % 12) + 1 : UNKNOWN
      replay.push(`${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')} 来看${n}号链接`)
    }
    app = await launchWithScreen({
      config: { ...base, levels: { F1: 'confirm', F2: 'auto', F3: 'confirm' }, limits: { ...base.limits, explainDedupeSec: 0, confirmExpireSec: 5 } },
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
  const nextSaid = (after: number, known: boolean, timeoutMs = 50_000): Promise<ActionRecord> =>
    until(
      `听到${known ? '商品表里有的号' : '商品表里没有的号'}`,
      async () => {
        const s = await k.state()
        return [...s.pending, ...s.recent].filter((r) => r.kind === 'explain' && r.createdAt > after && (r.cartIndex === UNKNOWN) !== known).sort((a, b) => a.createdAt - b.createdAt)[0]
      },
      timeoutMs
    )
  const ended = (id: string): Promise<ActionRecord> => k.waitRecent('这句口令的结果', (r) => r.id === id && r.status !== 'executing', 30_000)
  const logsOf = (id: string): Array<Record<string, unknown>> => app.logs().filter((l) => l['actionId'] === id)

  it('配置里选的自动档照认：软件里 F2 是 auto，不被降成确认', async () => {
    expect((await k.state()).levels.F2).toBe('auto')
  })

  it('商品表里有的号：倒数 3 秒后软件自己点一次“讲解”，回读成功', async () => {
    const said = await nextSaid(Date.now(), true)
    const done = await ended(said.id)
    expect(done.status).toBe('succeeded')
    expect(done.level).toBe('auto')
    await until('假页面上这个商品在讲解', async () => (await k.page()).explaining === done.cartIndex)
    const logs = logsOf(done.id)
    // 进过倒数，没进过待确认
    expect(logs.some((l) => l['status'] === 'countdown')).toBe(true)
    expect(logs.some((l) => l['status'] === 'pendingConfirm')).toBe(false)
    // 倒数满 3 秒才点
    expect(done.statusAt - done.createdAt).toBeGreaterThanOrEqual(2900)
    // 只数这一句的：测试开始时上一句可能还在倒数，它的点击不算（两句隔 12 秒，不会重叠）
    const downs = (await mouseDowns()).filter((at) => at >= done.createdAt && at <= done.statusAt + 500)
    expect(downs.length).toBe(1)
  })

  it('倒数中点取消：不点', async () => {
    const said = await nextSaid(Date.now(), true)
    const before = (await mouseDowns()).length
    await until('这一句在倒数', async () => (await k.state()).pending.some((r) => r.id === said.id && r.status === 'countdown'), 5_000)
    // 像运营一样在控制台的倒数卡片上点“取消”
    const done = await until(
      '这一句被取消',
      async () => {
        const s = await k.state()
        if (s.pending.some((r) => r.id === said.id && r.status === 'countdown')) {
          await app.js('console', `(() => { const btn = document.querySelector('.pcard-countdown .btn-cancel-auto'); if (btn) btn.click() })()`)
          return undefined
        }
        return s.recent.find((r) => r.id === said.id)
      },
      10_000
    )
    expect(done.status).toBe('cancelled')
    await new Promise((r) => setTimeout(r, 4000))
    expect((await mouseDowns()).length).toBe(before)
  })

  // 商品表不是空的时候，表里没有的号引擎直接拦下（“本场排品里没有 N 号”）；商品表是空的才出确认卡片（单元测试里有）。这里只守住“不倒数、不点”。
  it('商品表里没有的号：不倒数，不点页面', async () => {
    const said = await nextSaid(Date.now(), false)
    expect(['blocked', 'pendingConfirm']).toContain(said.status)
    if (said.status === 'blocked') expect(said.detail).toContain(`本场排品里没有 ${UNKNOWN} 号`)
    const again = await nextSaid(said.createdAt, false)
    expect(again.status).not.toBe('countdown')
    const logs = logsOf(said.id)
    expect(logs.some((l) => l['status'] === 'countdown' || l['status'] === 'executing' || l['status'] === 'succeeded')).toBe(false)
    expect((await k.page()).explaining).not.toBe(UNKNOWN)
  })

  it('一键接管后：倒数中的作废，之后说的也不点', async () => {
    const said = await nextSaid(Date.now(), true)
    await until('这一句在倒数', async () => (await k.state()).pending.some((r) => r.id === said.id && r.status === 'countdown'), 5_000)
    await k.takeover()
    await until('已暂停', async () => (await k.state()).mode === 'paused', 5_000)
    const before = (await mouseDowns()).length
    const after = Date.now()
    await new Promise((r) => setTimeout(r, 14_000))
    expect((await mouseDowns()).length).toBe(before)
    const s = await k.state()
    expect(s.mode).toBe('paused')
    const later = [...s.pending, ...s.recent].filter((r) => r.kind === 'explain' && r.createdAt > after)
    expect(later.every((r) => r.status === 'blocked')).toBe(true)
    const first = [...s.pending, ...s.recent].find((r) => r.id === said.id)
    expect(first?.status).not.toBe('succeeded')
  })
})
