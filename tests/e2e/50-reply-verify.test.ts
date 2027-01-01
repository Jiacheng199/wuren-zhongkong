/**
 * 链路 50：回复到底发没发出去，说准（RD-0104）。
 *
 * 1. 自动发送，三种情况接着来：
 *    - 平台不让发：提示 1 秒就没了，照样写进结果；昵称是“用户+13 位数字”的不带 @。
 *    - 晚 8 秒才出现：先算没确认（正好是连着第 2 次，自动回复停了），后来看到了改成已发出，停用的重新打开，告警收掉。
 *    - 一直不出现：接着看的时候运营点讲解照常讲；看完写没发出去、原因不知道，不重发。
 *    - 字已经打进回复框时运营点了讲解：按完回车就去讲，平台半秒后才弹的提示照样写进结果。
 * 2. 最窄的窗口里手动回复：昵称带一长串数字的默认不勾 @，写明为什么；平台的提示就写在这条下面；
 *    还没有结论时再点“发送”不会发第二遍，晚到的自己收起来。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ActionRecord } from '@shared/types'
import { launchWithScreen, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const RISKY = '用户1234567890123'
const TIP = '平台提示：评论发送失败，内容包含敏感信息'
const ANSWERS = { warranty: '整机保修一年，有问题联系客服', invoice: '可以开发票，下单时备注抬头', gift: '今天下单都送一双袜子', wash: '可以机洗，水温别超过三十度' }

function verifyKit(app: App) {
  const k = kit(app)
  const js = <T>(code: string): Promise<T> => app.js<T>('console', code)
  const viewerSays = (user: string, text: string): Promise<unknown> => app.js('page', `window.__mock.addComment(${JSON.stringify(user)}, ${JSON.stringify(text)})`)
  const replies = (): Promise<string[]> => app.js('page', '[...window.__mock.state.replies]')
  /** 不刷新页面，只留这一个故障 */
  const fault = (name?: 'replyblocked' | 'replylate' | 'replylost'): Promise<unknown> =>
    app.js('page', `for (const f of ['replyblocked', 'replylate', 'replylost']) window.__mock.setFault(f, f === ${JSON.stringify(name ?? '')})`)
  /** 找到元素、滚到看得见的地方，等它停稳，返回中心点；被别的东西盖住就还不算 */
  const spot = (what: string, find: string): Promise<{ x: number; y: number }> =>
    until(what, () =>
      js(`(async () => {
        const el = ${find}
        if (!el || el.disabled) return null
        el.scrollIntoView({ block: 'nearest' })
        const at = () => { const r = el.getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)] }
        const before = at()
        await new Promise((done) => setTimeout(done, 100))
        const [x, y] = at()
        if (x !== before[0] || y !== before[1]) return null
        return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null
      })()`)
    )
  const click = async (what: string, find: string): Promise<void> => {
    const at = await spot(what, find)
    await app.run('return h.mouseClick("console", arg.x, arg.y)', at)
  }
  const type = (text: string): Promise<unknown> => app.run('return h.need("console").insertText(arg)', text)
  const row = (text: string): string => `[...document.querySelectorAll('.ca-row')].find((r) => r.innerText.includes(${JSON.stringify(text)}))`
  const buttonIn = (within: string, label: string): string => `[...(${within}?.querySelectorAll('button') ?? [])].find((b) => b.innerText.trim() === ${JSON.stringify(label)})`
  const explain = (n: number): Promise<void> => click(`点操作台 ${n} 号的“讲解”`, `[...document.querySelectorAll('.op-row')].find((r) => r.querySelector('.op-idx').innerText.trim() === '${n}')?.querySelector('.op-btn')`)
  /** 发到页面上、第一次回读有了结果的那条 */
  const tried = (text: string): Promise<ActionRecord> => k.waitRecent(`回复“${text}”第一次的结果`, (r) => r.kind === 'replyComment' && r.replyText === text && r.status !== 'executing', 30_000)
  const settled = (id: string): Promise<ActionRecord> => k.waitRecent('接着看完的结果', (r) => r.id === id && !r.checking, 30_000)
  const recordOf = async (id: string): Promise<ActionRecord> => (await k.state()).recent.find((r) => r.id === id)!
  const alerts = async (): Promise<string[]> => (await k.state()).alerts.map((a) => a.message)
  const allLogs = (): string => readdirSync(join(app.userData, 'logs')).map((n) => readFileSync(join(app.userData, 'logs', n), 'utf8')).join('')
  return { k, js, viewerSays, replies, fault, click, type, row, buttonIn, explain, tried, settled, recordOf, alerts, allLogs }
}

describe.skipIf(!enabled)('联调：回复发没发出去说得准', { timeout: 180_000 }, () => {
  it('后台自动回复 50 字，第一次输入未落入空框时完整填入，回车只按一次', async () => {
    requireBuild()
    const text = '这款鞋子可以正常保修'.repeat(5)
    expect([...text]).toHaveLength(50)
    const base = mockConfig()
    const app = await launchWithScreen({
      config: {
        ...base,
        levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
        limits: { ...base.limits, autoCountdownSec: 0 },
        commentReply: { enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 60, mentionAuthor: false },
        comments: { answers: [{ id: 'warranty', answer: text, keywords: ['保修'] }] }
      },
      replay: '01:59 欢迎大家'
    })
    try {
      const m = verifyKit(app)
      await app.run("h.need('console').setBackgroundThrottling(false)")
      await m.k.switchPage('static=1')
      await m.k.resume()
      await until('已能自动回复', async () => (await m.k.uptime()) > 14, 30_000)
      await app.js('page', `(() => {
        const box = window.__mock.replyBox()
        box.maxLength = 50
        window.attempts = { writes: 0, enters: 0 }
        box.addEventListener('beforeinput', e => {
          if (e.inputType === 'insertText' && ++window.attempts.writes === 1) e.preventDefault()
        })
        box.addEventListener('keydown', e => { if (e.key === 'Enter') window.attempts.enters++ })
      })()`)
      await m.viewerSays('模拟观众', '这个有保修吗')
      const result = await m.tried(text)
      const attempts = await app.js('page', 'window.attempts')
      expect({ attempts, status: result.status }, result.detail).toEqual({ attempts: { writes: 2, enters: 1 }, status: 'succeeded' })
      expect(await m.replies()).toEqual([text])
      expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('自动发送：平台不让发写原话；晚 8 秒才出现改成已发出、停用的重新打开；一直没有写没发出去，不挡讲解', async () => {
    requireBuild()
    const base = mockConfig()
    const app = await launchWithScreen({
      config: {
        ...base,
        levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
        limits: { ...base.limits, autoCountdownSec: 0 },
        commentReply: { enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 60, mentionAuthor: true },
        comments: {
          answers: [
            { id: 'warranty', answer: ANSWERS.warranty, keywords: ['保修'] },
            { id: 'invoice', answer: ANSWERS.invoice, keywords: ['发票'] },
            { id: 'gift', answer: ANSWERS.gift, keywords: ['赠品'] },
            { id: 'wash', answer: ANSWERS.wash, keywords: ['机洗'] }
          ]
        }
      },
      replay: '01:59 欢迎大家'
    })
    try {
      const m = verifyKit(app)
      await app.run("h.need('console').setBackgroundThrottling(false)")
      await m.k.switchPage('static=1')
      await m.k.resume()
      await until('过了评论助手的启动宽限期', async () => (await m.k.uptime()) > 14, 30_000)
      /** 两次自动发送至少隔 10 秒 */
      const afterGap = async (from: ActionRecord): Promise<unknown> => until('离上一条发送满 11 秒', async () => Date.now() - from.createdAt > 11_000, 30_000)

      await m.fault('replyblocked')
      await m.viewerSays(RISKY, '这个有保修吗')
      const blocked = await m.tried(ANSWERS.warranty)
      expect(await m.replies()).toEqual([ANSWERS.warranty])
      expect(blocked).toMatchObject({ status: 'failed', checking: true, detail: expect.stringMatching(new RegExp(`^没发出去：.*${TIP}$`)) })
      // 提示早就不在页面上了
      expect(await app.js('page', "document.querySelectorAll('.auxo-message-notice').length")).toBe(0)
      expect(await m.alerts()).toEqual([expect.stringContaining(TIP)])
      await until('控制台上看得到平台的原话', async () => (await m.k.consoleText()).includes(TIP))
      const tag = (): Promise<string> => m.js("document.querySelector('.row-reply .tag')?.innerText.trim() ?? ''")
      expect(await tag()).toBe('失败')

      await afterGap(blocked)
      await m.fault('replylate')
      await m.viewerSays('联调观众乙', '可以开发票吗')
      const late = await m.tried(`@联调观众乙 ${ANSWERS.invoice}`)
      expect(late).toMatchObject({ status: 'failed', checking: true })
      expect((await m.k.state()).degraded).toEqual({ replyAuto: true, reply: true })
      expect(await m.settled(late.id)).toMatchObject({ status: 'succeeded', detail: expect.stringContaining('秒才在评论列表里看到') })
      expect((await m.k.state()).degraded).toBeUndefined()
      // 平台不让发的那条告警还在，不再提停用
      expect(await m.alerts()).toEqual([expect.stringContaining(TIP)])
      expect((await m.alerts())[0]).not.toContain('停用')

      await afterGap(late)
      await m.fault('replylost')
      await m.viewerSays('联调观众丙', '有赠品吗')
      const lost = await m.tried(`@联调观众丙 ${ANSWERS.gift}`)
      expect(lost).toMatchObject({ status: 'failed', checking: true })
      await until('最近操作里标着确认中', async () => (await tag()) === '确认中')
      await m.explain(5)
      expect(await m.k.waitRecent('5 号讲解的结果', (r) => r.kind === 'explain' && r.cartIndex === 5 && r.status !== 'executing')).toMatchObject({ status: 'succeeded' })
      expect((await m.k.page()).explaining).toBe(5)
      expect((await m.recordOf(lost.id)).checking).toBe(true)
      expect(await m.settled(lost.id)).toMatchObject({ status: 'failed', detail: expect.stringMatching(/^没发出去：按了回车，但 20 秒内.*没看到平台提示，原因不知道$/) })
      expect((await m.k.state()).degraded).toBeUndefined()

      await afterGap(lost)
      await m.fault('replyblocked')
      await m.viewerSays('联调观众丁', '可以机洗吗')
      await until('回复打进了百应的回复框', async () => (await app.js<string>('page', "window.__mock.replyBox()?.value ?? ''")) !== '')
      await m.explain(3)
      const gaveWay = await m.tried(`@联调观众丁 ${ANSWERS.wash}`)
      expect(gaveWay).toMatchObject({ status: 'failed', checking: true, detail: expect.stringContaining('运营点了讲解') })
      expect(await m.k.waitRecent('3 号讲解的结果', (r) => r.kind === 'explain' && r.cartIndex === 3 && r.status !== 'executing')).toMatchObject({ status: 'succeeded' })
      expect(await m.settled(gaveWay.id)).toMatchObject({ status: 'failed', detail: expect.stringMatching(new RegExp(`^没发出去：按了回车，但 20 秒内.*${TIP}$`)) })

      expect(await m.replies()).toEqual([ANSWERS.warranty, `@联调观众乙 ${ANSWERS.invoice}`, `@联调观众丙 ${ANSWERS.gift}`, `@联调观众丁 ${ANSWERS.wash}`])
      expect(m.allLogs()).toContain(TIP)
      expect(m.allLogs()).not.toMatch(/联调观众|1234567890123/)
      expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('最窄的窗口里手动回复：长数字昵称默认不带 @；平台的提示写在这条下面；晚到的自己收起来', async () => {
    requireBuild()
    const app = await launchWithScreen({ config: mockConfig({ commentReply: { enabled: false, level: 'confirm', minIntervalSec: 30, maxPerSession: 60, mentionAuthor: true } }), replay: '01:59 欢迎大家' })
    try {
      const m = verifyKit(app)
      await app.run(`
        const wc = h.need('console')
        wc.setBackgroundThrottling(false)
        h.electron.BaseWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === wc)).setSize(960, 640)
      `)
      await until('窗口变小', () => m.js('innerHeight <= 640'))
      await m.k.switchPage('static=1')
      await m.k.resume()
      await m.viewerSays(RISKY, '平时穿40拍多大')
      await until('摘要里有这条', () => m.js("document.querySelector('.comment-activity summary')?.innerText.includes('评论回复未开启')"))
      await m.click('点开“最近评论”', "document.querySelector('.comment-activity summary')")
      const mine = m.row('平时穿40拍多大')
      await m.click('点“回复”', m.buttonIn(mine, '回复'))
      const form = (): Promise<{ mention: boolean; value: string; text: string } | null> =>
        m.js(`(() => { const f = ${mine}?.querySelector('.ca-form'); return f && { mention: f.querySelector('input[type=checkbox]').checked, value: f.querySelector('textarea').value, text: f.innerText } })()`)
      expect(await until('输入框展开', form)).toMatchObject({ mention: false, text: expect.stringContaining('昵称里有一长串数字，带 @ 可能发不出去，默认不带') })
      await until('输入框拿到焦点', () => m.js(`document.activeElement === ${mine}.querySelector('textarea')`))
      await m.type('平时穿40就拍40')
      expect(await m.js(`(() => {
        const r = document.querySelector('button.takeover').getBoundingClientRect(), list = document.querySelector('.ca-list')
        return { inside: r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && r.right <= innerWidth, open: document.querySelector('button.takeover').contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)), fits: list.scrollWidth <= list.clientWidth + 1 }
      })()`)).toEqual({ inside: true, open: true, fits: true })

      const problem = (): Promise<string> => m.js(`${mine}?.querySelector('[role=alert]')?.innerText ?? ''`)
      await m.fault('replyblocked')
      await m.click('点“发送”', m.buttonIn(mine, '发送'))
      await until('这条下面写着平台的原话', async () => (await problem()).includes(TIP), 15_000)
      expect(await problem()).toMatch(/^没发出去：/)
      expect(await m.replies()).toEqual(['平时穿40就拍40'])
      expect((await form())!.value).toBe('平时穿40就拍40')

      await m.fault('replylate')
      await m.click('点回输入框', `${mine}?.querySelector('textarea')`)
      await until('输入框拿到焦点', () => m.js(`document.activeElement === ${mine}.querySelector('textarea')`))
      await m.js(`(() => { const t = ${mine}.querySelector('textarea'); t.setSelectionRange(t.value.length, t.value.length) })()`)
      await m.type('码')
      await until('字接上了', async () => (await form())?.value === '平时穿40就拍40码')
      await m.click('再点“发送”', m.buttonIn(mine, '发送'))
      await until('写着还在接着看', async () => (await problem()).includes('再接着看 15 秒'), 15_000)
      expect(await m.alerts()).toHaveLength(1)
      await m.click('没有结论就又点“发送”', m.buttonIn(mine, '发送'))
      await until('写着等结果出来', async () => (await problem()).includes('还在看有没有发出去'))
      await until('看到发出去了，自己收起来', async () => (await form()) === null, 15_000)
      expect(await m.js(`${mine}.innerText`)).toContain('已回复')
      expect(await problem()).toBe('')
      expect(await m.alerts()).toEqual([])
      expect(await m.replies()).toEqual(['平时穿40就拍40', '平时穿40就拍40码'])
      expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
})
