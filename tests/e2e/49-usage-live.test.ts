/**
 * 链路 49：直播中看用量（RD-0091）。
 *
 * 1. 旧版留下的用量文件接着用；不用点开就看得到今天的语音识别时长，写清从哪天起记、哪些不含。
 * 2. 直播中模型超时：不点任何刷新，几秒内“今天”和“本场”都写出有一次没拿到用量。
 * 3. 软件被强行结束后重开：累计和本场都还在。
 * 4. 一阵子没有新用量时正常退出：写下“刚才还在播”，重开后本场接着算；下播后写“上一场”，说明不含哪些。
 *
 * 按钮全用真的鼠标点。模型接口是假的，永远不回；语音只用预先写好的用量（联调不开麦克风）。
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { launchApp, sleep, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const today = (): string => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)

function panel(app: App) {
  const ui = <T>(code: string): Promise<T> => app.js<T>('config', code)
  const spot = (what: string, find: string): Promise<{ x: number; y: number }> =>
    until(what, () =>
      ui(`(async () => {
        const el = ${find}
        if (!el || el.disabled) return null
        el.scrollIntoView({ block: 'center' })
        const at = () => { const r = el.getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)] }
        const before = at()
        await new Promise((done) => setTimeout(done, 100))
        const [x, y] = at()
        if (x !== before[0] || y !== before[1]) return null
        return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null
      })()`)
    )
  return {
    ui,
    async open(): Promise<void> {
      await app.js('console', "window.wzk.openWindow('config', 'ai')")
      await until('用量那一栏', () => ui<boolean>("!!document.querySelector('.usage')").catch(() => false))
    },
    async click(what: string, find: string): Promise<void> {
      await app.run('return h.mouseClick("config", arg.x, arg.y)', await spot(what, find))
    },
    text: () => ui<string>("document.querySelector('.usage').innerText"),
    /** 表里一行，按列拆开：今天、本场、近 7 天 */
    row: (name: string) => ui<string[]>(`[...([...document.querySelectorAll('.usage-overview tbody tr')].find((r) => r.cells[0].innerText === ${JSON.stringify(name)})?.cells ?? [])].slice(1).map((c) => c.innerText.replace(/\\s+/g, ' ').trim())`)
  }
}

describe.skipIf(!enabled)('联调：直播中看用量', { timeout: 180_000 }, () => {
  it('旧记录接着用、超时自动算进来；强行结束、正常退出后重开都还在，本场接着算', async () => {
    requireBuild()
    const dataRoot = mkdtempSync(join(tmpdir(), 'wzk-e2e-'))
    const dir = join(dataRoot, 'user-data')
    mkdirSync(dir)
    const row = { calls: 1, input: 0, output: 0, missing: 0, seconds: 900 }
    writeFileSync(join(dir, 'model-usage.json'), JSON.stringify([['paraformer-realtime-v2', row]]))
    writeFileSync(join(dir, 'model-usage-daily.json'), JSON.stringify([{ ...row, day: today(), model: 'paraformer-realtime-v2', feature: 'asr', priced: 1, costE8: 900 * 24_000 }]))
    const launch = { dataRoot, config: mockConfig() }

    let quitAt = 0
    let app = await launchApp(launch)
    try {
      const p = panel(app)
      await until('假页面在直播', async () => (await kit(app).state()).liveStartedAt !== undefined)
      await app.run("globalThis.fetch = (_u, init) => new Promise((_, no) => init.signal.addEventListener('abort', () => no(init.signal.reason)))")
      expect(await app.js('console', "window.wzk.setModelApi({ url: 'https://example.test/v1', model: 'mock-flash', key: 'mock-usage' })")).toMatchObject({ hasKey: true })
      await p.open()
      await until('没点开就看得到今天的语音识别', async () => (await p.text()).includes('语音识别 15 分 0 秒，约 ¥0.22'))
      await p.click('点开用量', "document.querySelector('.usage .ui-fold-head')")
      await until('表格出来', () => p.ui("!!document.querySelector('.usage-overview')"))
      const [, month, day] = today().split('-').map(Number)
      const text = await p.text()
      expect(text).toContain(`从 ${month} 月 ${day} 日起（那天只记了一部分）`)
      expect(text).toContain('之前的和别的电脑上的不含')
      expect(await p.ui("document.querySelector('.usage-overview thead').innerText")).toMatch(/本场\s*\d+ 月 \d+ 日 \d\d:\d\d 起记/)
      expect(await p.row('语音识别')).toEqual(['15 分 0 秒 约 ¥0.22', '—', '15 分 0 秒 约 ¥0.22'])
      expect(await p.row('对话模型')).toEqual(['—', '—', '—'])
      expect(await p.row('素材配音')).toEqual([])

      // “判断口令和播素材”的“试一下”：走的是直播时同一段代码，最多等 10 秒就中止
      await p.click('点“判断口令和播素材”的“试一下”', "[...document.querySelectorAll('.ai-model')].find((m) => m.innerText.includes('判断口令和播素材'))?.querySelector('.ai-model-ctl > button')")
      await until('不用刷新就算进来', async () => (await p.row('对话模型')).join('|') === '1 次没拿到用量|1 次没拿到用量|1 次没拿到用量', 20_000)
      expect(await p.text()).toContain('可能已收费，也可能没送到')

      await p.click('点开对账办法', "[...document.querySelectorAll('.usage summary')].find((s) => s.innerText.includes('对账'))")
      await until('看得到比哪个数', async () => (await p.text()).includes('费用用量 → 模型用量'))
      expect(await p.ui("document.documentElement.scrollWidth <= innerWidth && document.querySelector('.usage .table-wrap').scrollWidth <= document.querySelector('.usage .table-wrap').clientWidth + 1")).toBe(true)
      expect(await app.run('return h.mainErrors')).toEqual([])
      await sleep(5500) // 最多攒 5 秒写一次盘
    } finally {
      await app.kill({ keepData: true })
    }

    app = await launchApp(launch)
    try {
      const p = panel(app)
      await until('假页面在直播', async () => (await kit(app).state()).liveStartedAt !== undefined)
      await p.open()
      await p.click('点开用量', "document.querySelector('.usage .ui-fold-head')")
      await until('重开后还在', async () => (await p.row('对话模型')).join('|') === '1 次没拿到用量|1 次没拿到用量|1 次没拿到用量')
      expect((await p.row('语音识别'))[0]).toBe('15 分 0 秒 约 ¥0.22')
      expect(await app.run('return h.blocked')).toEqual([])
      await sleep(6500) // 开播那次写盘已经过了，之后没有新用量
    } finally {
      quitAt = Date.now()
      await app.close({ keepData: true })
    }
    const { session } = JSON.parse(readFileSync(join(dir, 'model-usage-info.json'), 'utf8')) as { session: { at: number; ended: boolean } }
    expect(session.ended).toBe(false)
    expect(session.at).toBeGreaterThanOrEqual(quitAt)

    app = await launchApp(launch)
    try {
      const p = panel(app)
      await until('假页面在直播', async () => (await kit(app).state()).liveStartedAt !== undefined)
      await p.open()
      await p.click('点开用量', "document.querySelector('.usage .ui-fold-head')")
      await until('正常退出再开，本场还在', async () => (await p.row('对话模型'))[1] === '1 次没拿到用量')
      expect(await p.text()).not.toContain('归类')
      await app.js('page', "[...document.querySelectorAll('span')].find((e) => e.textContent === '直播中').textContent = '已下播'; true")
      await until('下播后写成上一场', () => p.ui("document.querySelector('.usage-overview thead').innerText.includes('上一场')"))
      expect((await p.row('对话模型'))[1]).toBe('1 次没拿到用量')
      expect(await p.text()).toContain('下播后给评论归类用的对话模型不在“上一场”里')
      expect(await app.run('return h.blocked')).toEqual([])
    } finally {
      await app.close()
    }
  })
})
