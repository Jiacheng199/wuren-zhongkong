/**
 * 链路 17：下播复盘（CLAUDE.md 第 26 条）。
 * 直播中：一句口令讲成、一句“感谢下单”没触发、运营在页面上点了讲解、一键接管 → 打开复盘窗口能看到这些；
 * 下播后刷新，场次变成已下播。复盘只读：打开、刷新都不往假页面上点。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RecapReport, RecapSession } from '@shared/recap'
import { launchWithScreen, until, type App } from './app'
import { cycleScript, enabled, kit, mockConfig, requireBuild } from './kit'

describe.skipIf(!enabled)('联调：下播复盘', { timeout: 120_000 }, () => {
  let app: App
  let k: ReturnType<typeof kit>

  beforeAll(async () => {
    requireBuild()
    const base = mockConfig()
    app = await launchWithScreen({
      config: { ...base, levels: { ...base.levels, F2: 'auto' }, limits: { ...base.limits, explainDedupeSec: 0 } },
      replay: cycleScript(['讲解3号链接', '感谢下单8号链接'], 6)
    })
    k = kit(app)
  })
  afterAll(async () => {
    await app?.close()
  })

  const list = (): Promise<RecapSession[]> => app.js('console', 'window.wzk.listRecaps()')
  const latest = async (): Promise<RecapReport | null> => {
    const s = (await list())[0]
    return s ? app.js<RecapReport | null>('console', `window.wzk.getRecap(${JSON.stringify(s.id)})`) : null
  }
  const windowText = (): Promise<string> => app.js<string>('recap', 'document.body.innerText').catch(() => '')

  it('直播中：口令讲成、没触发的提法、页面上手动点、接管都算进去', async () => {
    await k.resume()
    await until('口令讲成一次', async () => (await latest())?.voice.outcomes.succeeded, 60_000)
    await until('记到“感谢下单 8 号链接”没触发', async () => ((await latest())?.voice.ignoredMentions ?? 0) >= 1, 40_000)
    await k.operatorClicksExplain(7)
    await until('记到运营在页面上点了', async () => ((await latest())?.operator.manualOnPage ?? 0) >= 1, 20_000)
    await k.takeover()
    const r = await until('记到接管', async () => {
      const x = await latest()
      return x?.operator.takeovers.length ? x : undefined
    })
    expect(r.session.state).toBe('live')
    expect(r.operator.takeovers).toEqual([{ label: '控制台按钮', count: 1 }])
    expect(r.voice.latencyDirect!.p50).toBeGreaterThan(0)
    expect(r.products[0]).toMatchObject({ cartIndex: 3 })
    // 假页面显示已开播 12 分多，软件是刚打开的：之前那段算“没在自动工作”
    expect(r.pausedMs).toBeGreaterThan(11 * 60_000)
    expect(r.pausedMs).toBeLessThan(r.durationMs)
  })

  it('控制台点“复盘”打开窗口，看得到这一场；不往页面上点', async () => {
    const clicks = (await k.page()).clicks
    expect(await k.clickFooter('复盘')).toBe(true)
    const text = await until('复盘窗口读出内容', async () => {
      const t = await windowText()
      return t.includes('人工干预') ? t : undefined
    }, 30_000)
    expect(text).toContain('听成讲解口令')
    expect(text).toContain('正在播')
    expect((await k.page()).clicks).toBe(clicks)
  })

  it('下播后刷新：场次变成已下播', async () => {
    await k.switchPage('variant=real', { waitRead: false })
    await until('软件认定已下播', async () => (await k.state()).liveStartedAt === undefined, 30_000)
    // 不调用任何复盘查询也要自动生成。
    const dir = join(app.userData, 'transcripts')
    const file = await until('自动生成下播报表', async () => readdirSync(dir).find((f) => /^话术-.*\.json$/.test(f)))
    const saved = JSON.parse(readFileSync(join(dir, file), 'utf8'))
    expect(saved.explains).toBeGreaterThan(0)
    await until('场次记到下播', async () => (await list())[0]?.state === 'ended', 20_000)
    await app.js('recap', `[...document.querySelectorAll('button')].find((b) => b.textContent === '刷新').click()`)
    await until('窗口里不再是正在播', async () => {
      const t = await app.js<string>('recap', `document.querySelector('select').selectedOptions[0].textContent`)
      return !t.includes('正在播')
    })
    expect(await list()).toHaveLength(1)
    expect(await windowText()).toContain(saved.summary)
    const body = await windowText()
    expect(body).toMatch(/直播经营[\s\S]*主播表现[\s\S]*中控台运行复盘/)
    expect(body).toContain('未接入')
    expect(await app.js('recap', 'document.documentElement.scrollWidth <= window.innerWidth')).toBe(true)
    // 没过时写清那段时间页面上谁在讲
    const steps = JSON.stringify([saved.talks, (await app.js<{ at: number; kind: string; summary: string; status?: string }[]>('console', 'window.wzk.recentLogs(200)')).map((l) => [l.at, l.summary, l.status])])
    expect(saved.talks.starts, steps).toContainEqual(expect.objectContaining({ cartIndex: 3, to: expect.any(Number) }))
    expect((await latest())?.saved).toEqual(saved)
  })

  it('主进程和界面没有报错，全程没有往外发请求', async () => {
    const p = await k.problems()
    expect(p.blocked).toEqual([])
    expect(p.mainErrors).toEqual([])
    expect(p.uiErrors).toEqual([])
  })
})
