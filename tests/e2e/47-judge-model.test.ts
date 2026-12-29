/**
 * 链路 47：判断口令、判断播素材的模型没答上来（RD-0102）。
 *
 * 1. 模型一直不答 → 控制台告警写清是哪个模型、为什么、怎么办（不再笼统说“连不上”），口令照规则出卡片；原因变了告警跟着换。
 * 2. 最小的窗口里点告警上的“去设置” → 直接停在“AI 模型”页判断口令用的模型那一格，亮着，写着最近为什么没答上来。
 * 3. 在那一格点“试一下”，通过了 → 写通了、用了多久，不再写“已经连着几次没答上来”；直播里还没再问过模型，控制台两条告警就收掉。
 * 4. 反馈里有一行：各用哪个模型、答上来几次、最后一次为什么没答上来。
 * 5. 告警挂着、已经暂停（不会再问模型）：关掉“讲解口令”，讲解口令那条当场收掉；换个模型，剩下那条也收掉。
 * 6. 回复评论的模型连着 3 次没答上来 → 告警；又答上来了 → 自己收掉。
 *
 * 模型接口是假的（换掉主进程的 fetch），不连外网；地址、模型名、密钥都是现编的。界面上用真的鼠标点。
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Alert, ModelApiStatus, ModelHealth } from '../../src/shared/types'
import { launchWithScreen, until, type App } from './app'
import { cycleScript, enabled, kit, mockConfig, requireBuild } from './kit'

const KEY = 'e2e-fake-key-47-9c1d'

describe.skipIf(!enabled)('联调：判断口令的模型没答上来', { timeout: 180_000 }, () => {
  let app: App
  let k: ReturnType<typeof kit>

  beforeAll(async () => {
    requireBuild()
    const dataRoot = mkdtempSync(join(tmpdir(), 'wzk-e2e-'))
    const media = join(dataRoot, 'user-data', 'media')
    mkdirSync(media, { recursive: true })
    writeFileSync(join(media, 'cue.wav'), 'x')
    writeFileSync(
      join(dataRoot, 'user-data', 'media-cues.json'),
      JSON.stringify({ version: 1, voiceTrigger: true, echoGuardMs: 0, cues: [{ id: 'c1', name: '已备注加急', enabled: true, triggers: ['备注加急'], source: { type: 'audio', file: 'cue.wav', originalName: 'cue.wav' }, cooldownSec: 3, volume: 0 }] })
    )
    const base = mockConfig()
    app = await launchWithScreen({
      dataRoot,
      config: { ...base, levels: { ...base.levels, F2: 'confirm' }, limits: { ...base.limits, explainDedupeSec: 0, confirmExpireSec: 3 }, voiceIntentModel: { enabled: true, media: true } },
      replay: cycleScript(['讲解3号链接', '帮这位宝宝备注加急', '讲解5号链接', '这位宝宝也备注加急'], 3.5),
      env: { WZK_MEDIA_MUTE: '1' }
    })
    k = kit(app)
    await model('slow')
    const status = await app.js<ModelApiStatus>('console', `window.wzk.setModelApi({ url: 'https://llm.example.test/v1', model: 'reply-model', intentModel: 'judge-model', key: ${JSON.stringify(KEY)} })`)
    expect(status).toMatchObject({ hasKey: true, intentModel: 'judge-model' })
  })
  afterAll(async () => {
    await app?.close()
  })

  /** 假接口：slow 一直不答（和真的 fetch 一样，中止了才报错）；key 密钥不对；try 只答得上“试一下”那句，直播里的还是密钥不对；ok 答得又快又对 */
  const model = (mode: 'slow' | 'key' | 'try' | 'ok'): Promise<unknown> =>
    app.run(
      `globalThis.fetch = (_url, init) => {
        if (arg === 'slow') return new Promise((_, no) => init.signal.addEventListener('abort', () => no(init.signal.reason)))
        const said = JSON.parse(init.body).messages.at(-1).content
        if (arg === 'key' || (arg === 'try' && !said.includes('我们来看 3 号链接'))) return Promise.resolve(new Response('{"error":{"message":"Authentication Fails"}}', { status: 401 }))
        const n = Number(/候选号码：(\\d+)/.exec(said)?.[1])
        return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(n ? { explain: true, cartIndex: n, why: '要讲' } : { play: false, why: '不播' }) } }] })))
      }`,
      mode
    )
  const alerts = async (): Promise<Alert[]> => (await k.state()).alerts.filter((a) => a.code === 'voiceJudgeDown')
  const alertAbout = (what: string, text: RegExp, ms = 60_000): Promise<Alert> => until(`告警：${what}`, async () => (await alerts()).find((a) => a.message.includes(what) && text.test(a.message)), ms)

  /** 找到元素、滚到看得见的地方、等位置停稳、没被盖住，再用鼠标点 */
  const click = async (where: 'console' | 'config', what: string, find: string): Promise<void> => {
    const at = await until(what, () =>
      app.js<{ x: number; y: number } | null>(
        where,
        `(async () => {
          const el = ${find}
          if (!el || el.disabled) return null
          el.scrollIntoView({ block: 'nearest' })
          const at = () => { const r = el.getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)] }
          const before = at()
          await new Promise((done) => setTimeout(done, 100))
          const [x, y] = at()
          if (x !== before[0] || y !== before[1]) return null
          return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null
        })()`
      )
    )
    await app.run('return h.mouseClick(arg.where, arg.x, arg.y)', { where, ...at })
  }
  const alertRow = (what: string): string => `[...document.querySelectorAll('.alert')].find((a) => a.innerText.includes(${JSON.stringify(what)}))`
  const intentRow = `[...document.querySelectorAll('.ai-model')].find((r) => r.innerText.includes('判断口令和播素材'))`

  it('一直不答：告警写清哪个模型、为什么、怎么办，口令照规则走；换了原因跟着换；播素材的另有一条', async () => {
    await k.resume()
    const slow = await alertAbout('判断讲解口令的模型（judge-model）', /没按时答/)
    expect(slow.message).toContain('等了 1.5 秒还没答完（上限 1.5 秒）。多半是这个模型太慢，换个快的。现在只按规则判断')
    const said = await k.waitRecent('口令照规则出了卡片（没人点，过期）', (r) => r.kind === 'explain' && r.reason.type === 'voice', 20_000)
    expect(said.status).toBe('expired')
    expect((await alertAbout('判断播素材的模型（judge-model）', /没按时答/)).message).toContain('现在说到触发词就直接播')

    await model('key')
    expect((await alertAbout('判断讲解口令', /密钥不对/)).message).toContain('（HTTP 401），服务商说：“Authentication Fails”。到“模型接口”里换密钥')
    await alertAbout('判断播素材', /密钥不对/)
    expect(await alerts()).toHaveLength(2)
    const text = await k.consoleText()
    expect(text).toContain('AI 模型没答上来，按规则走')
    expect(text).not.toContain('连不上')
  })

  it('最小的窗口里点“去设置”：直接停在那一格，亮着，写着为什么；“一键接管”没被挤掉', async () => {
    await app.run(`
      const wc = h.need('console')
      wc.setBackgroundThrottling(false)
      h.electron.BaseWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === wc)).setSize(960, 640)
    `)
    await until('窗口变小', () => app.js('console', 'innerHeight <= 640'))
    expect(
      await app.js('console', `(() => { const b = document.querySelector('button.takeover'), r = b.getBoundingClientRect(); return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && r.right <= innerWidth && b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) })()`)
    ).toBe(true)
    // 先翻到别的页，免得本来就停在“AI 模型”
    await app.js('console', "window.wzk.openWindow('config', 'computer')")
    await until('开播配置打开', () => app.js<boolean>('config', "document.querySelector('nav.side .on')?.dataset.tab === 'computer'"))
    await app.run("h.need('config').setBackgroundThrottling(false)")
    await click('console', '告警上的“去设置”', `${alertRow('判断讲解口令')}?.querySelector('.alert-go')`)
    const look = (): Promise<{ tab: string; lit: boolean; whole: boolean; text: string }> =>
      app.js(
        'config',
        `(() => {
          const row = ${intentRow}, r = row?.getBoundingClientRect(), page = document.querySelector('.content').getBoundingClientRect(), save = document.querySelector('.ai-save')?.getBoundingClientRect()
          return { tab: document.querySelector('nav.side .on')?.dataset.tab, lit: !!row?.classList.contains('lit'), whole: !!r && r.height > 0 && r.top >= page.top && r.bottom <= Math.min(page.bottom, save.top), text: row?.innerText ?? '' }
        })()`
      )
    await until('停在“AI 模型”页，那一格亮着', async () => {
      const s = await look()
      return s.tab === 'ai' && s.lit
    })
    await until('写着最近没答上来，整个看得见，没被底下的保存条挡住', async () => {
      const s = await look()
      return s.whole && s.text.includes('没答上来')
    })
    const { text: seen } = await look()
    expect(seen).toContain('当前模型：judge-model')
    expect(seen).toMatch(/讲解口令：\d\d:\d\d 没答上来，已经连着 \d+ 次。原因：密钥不对（HTTP 401）/)
    expect(seen).toMatch(/播素材：\d\d:\d\d 没答上来/)
  })

  const health = (): Promise<ModelHealth> => app.js<ModelHealth>('console', 'window.wzk.getModelHealth()')

  it('在那一格点“试一下”：写通了、用了多久，两条告警当场收掉；直播里又答上来了，写最近一次用了多久', async () => {
    expect(await alerts()).toHaveLength(2)
    await model('try')
    await click('config', '那一格的“试一下”', `[...${intentRow}.querySelectorAll('button')].find((b) => b.innerText.trim() === '试一下')`)
    const passed = await until('写着通了', () => app.js<string | null>('config', `(() => { const t = ${intentRow}.innerText; return /通了，答对了，用时 \\d+ 毫秒/.test(t) ? t : null })()`))
    expect(passed).not.toContain('已经连着')
    await until('告警收掉', async () => (await alerts()).length === 0, 3_000)
    // 直播里还一次都没答上来过：收掉告警的只能是“试一下”
    const { explain, media } = await health()
    expect([explain!.ok, media!.ok]).toEqual([0, 0])
    await model('ok')
    await until('写着最近一次用了多久', () => app.js<boolean>('config', `/讲解口令：\\d\\d:\\d\\d 答上来了，用了 [\\d.]+ 秒/.test(${intentRow}.innerText)`), 30_000)
    expect(await alerts()).toEqual([])
  })

  it('反馈里有一行：各用哪个、几次、最后一次为什么；哪里都没有密钥', async () => {
    const now = await health()
    expect(now.explain!.failed).toBeGreaterThanOrEqual(4)
    expect(await k.clickFooter('反馈')).toBe(true)
    const basic = await until('反馈读出运行状态', () => app.js<string>('feedback', "window.wzkFeedback.preview().then((p) => p.sections.find((s) => s.id === 'basic').text)").catch(() => null), 20_000)
    const line = basic.split('\n').find((l) => l.startsWith('AI 模型：'))!
    expect(line).toContain('评论 reply-model（llm.example.test），还没用过')
    expect(line).toMatch(/讲解口令 judge-model（llm\.example\.test），\d\d:\d\d:\d\d 起答上来 \d+ 次、没答上来 \d+ 次，平均 [\d.]+ 秒，.*最近没答上来 \d\d:\d\d:\d\d：密钥不对（HTTP 401）/)
    const logs = readdirSync(join(app.userData, 'logs')).map((n) => readFileSync(join(app.userData, 'logs', n), 'utf8')).join('')
    for (const text of [basic, logs, app.output(), JSON.stringify(now)]) expect(text).not.toContain(KEY)
    // 1.5 秒没答完、密钥不对，都只是告警，一直在运行
    expect((await k.state()).mode).toBe('running')
  })

  it('告警挂着时关掉“讲解口令”、换个模型：各自的告警当场收掉，不用等下一次问模型', async () => {
    await model('key')
    await alertAbout('判断讲解口令', /密钥不对/)
    await alertAbout('判断播素材', /密钥不对/)
    // 暂停以后不再问模型：下面收掉告警的只能是改设置这一下
    await k.takeover()
    await until('已暂停', async () => (await k.state()).mode === 'paused')
    expect(await alerts()).toHaveLength(2)
    await app.js('console', 'window.wzk.getConfig().then((c) => window.wzk.setConfig({ ...c, voiceIntentModel: { ...c.voiceIntentModel, enabled: false } }))')
    const left = await until('讲解口令那条收掉', async () => {
      const a = await alerts()
      return a.length === 1 ? a : null
    }, 3_000)
    expect(left[0]!.message).toContain('判断播素材')
    await app.js('console', "window.wzk.setModelApi({ url: 'https://llm.example.test/v1', model: 'reply-model', intentModel: 'faster-model' })")
    await until('换了模型，剩下那条也收掉', async () => (await alerts()).length === 0, 3_000)
    expect(await health()).toEqual({})
  })
})

it.skipIf(!enabled)('回复评论的模型连着 3 次没答上来就告警；又答上来了自己收掉，不用点“×”', { timeout: 120_000 }, async () => {
  requireBuild()
  const app = await launchWithScreen({
    config: mockConfig({ commentReply: { enabled: true, level: 'confirm', source: 'model', minIntervalSec: 10, maxPerSession: 60 }, comments: { answers: [], knowledge: { text: '整机保修一年。' } } }),
    replay: '01:59 欢迎大家'
  })
  try {
    const k = kit(app)
    const answer = (status: number, body: string): Promise<unknown> => app.run('globalThis.fetch = () => Promise.resolve(new Response(arg.body, { status: arg.status }))', { status, body })
    await answer(401, '{"error":{"message":"Authentication Fails"}}')
    await app.js('console', `window.wzk.setModelApi({ url: 'https://llm.example.test/v1', model: 'reply-model', key: ${JSON.stringify(KEY)} })`)
    await k.switchPage('static=1')
    await k.resume()
    await until('过了评论助手的启动宽限期', async () => (await k.uptime()) > 14, 30_000)
    const ask = (n: number): Promise<unknown> => app.js('page', `window.__mock.addComment('联调观众${n}', '第${n}个问题，保修多久')`)
    const used = async (): Promise<ModelHealth['reply']> => (await app.js<ModelHealth>('console', 'window.wzk.getModelHealth()')).reply
    const down = async (): Promise<Alert | undefined> => (await k.state()).alerts.find((a) => a.message.startsWith('回复模型连续'))
    for (const n of [1, 2, 3]) {
      await ask(n)
      await until(`第 ${n} 次没答上来`, async () => (await used())?.failed === n)
    }
    expect((await until('告警', down)).message).toContain('Authentication Fails')
    await answer(200, JSON.stringify({ choices: [{ message: { content: '{"reply":false,"why":"闲聊，与商品无关"}' } }] }))
    await ask(4)
    await until('又答上来了', async () => (await used())?.ok === 1)
    await until('告警自己收掉', async () => (await down()) === undefined, 3_000)
    expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally {
    await app.close()
  }
})
