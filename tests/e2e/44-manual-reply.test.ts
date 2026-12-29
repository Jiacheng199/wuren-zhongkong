/**
 * 链路 44：运营在控制台看观众评论原话，并手动回复某一条（RD-0026）。
 *
 * 1. 假页面来评论 → 控制台看到原话 → 打字时又来一批新评论，写的字和位置都不动 → 连点两下“发送” → 假页面评论区出现这句话，只有一条 → 控制台写已回复。
 * 2. 暂停中、百应页面在前面显示着：点“发送”不会发，就地说原因。
 * 3. 回复发到一半、还排着队的时候，运营点操作台的“讲解”：两件事都做成，回复框里不留字。
 * 4. 写到一半软件给另一条评论出了确认卡片：输入框还看得见、点得到；先手动回这条，再点卡片的“确认发送”，两条都发出去。
 *
 * 界面上全用真的鼠标点、键盘打，不直接调接口；前三条自动回复关着。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { launchApp, launchWithScreen, sleep, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const config = mockConfig({ commentReply: { enabled: false, level: 'confirm', minIntervalSec: 30, maxPerSession: 60, mentionAuthor: true } })

function replyKit(app: App) {
  const k = kit(app)
  const js = <T>(code: string): Promise<T> => app.js<T>('console', code)
  const viewerSays = (user: string, text: string): Promise<unknown> => app.js('page', `window.__mock.addComment(${JSON.stringify(user)}, ${JSON.stringify(text)})`)
  const replies = (): Promise<string[]> => app.js('page', '[...window.__mock.state.replies]')
  /** 找到元素、滚到看得见的地方，返回中心点；被别的东西盖住、还在挪位置就还不算（脚本点得比人快得多，差几个像素就点空了） */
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
  const click = async (what: string, find: string, times = 1): Promise<void> => {
    const at = await spot(what, find)
    for (let i = 0; i < times; i++) await app.run('return h.mouseClick("console", arg.x, arg.y)', at)
  }
  const row = (text: string): string => `[...document.querySelectorAll('.ca-row')].find((r) => r.innerText.includes(${JSON.stringify(text)}))`
  const buttonIn = (within: string, label: string): string => `[...(${within}?.querySelectorAll('button') ?? [])].find((b) => b.innerText.trim() === ${JSON.stringify(label)})`
  const rowText = (text: string): Promise<string> => js(`${row(text)}?.innerText ?? ''`)
  /** 往控制台里有输入焦点的地方打字 */
  const type = (text: string): Promise<unknown> => app.run('return h.need("console").insertText(arg)', text)
  const box = (): Promise<{ value: string; focused: boolean; top: number } | null> =>
    js(`(() => { const t = document.querySelector('.ca-row textarea'); return t && { value: t.value, focused: document.activeElement === t, top: Math.round(t.getBoundingClientRect().top) } })()`)
  const expand = async (): Promise<void> => {
    await click('点开“最近评论”', `document.querySelector('.comment-activity summary')`)
    await until('列表展开', () => js("!!document.querySelector('.ca-row')"))
  }
  const openReply = async (text: string): Promise<void> => {
    await click(`点“${text}”那条的“回复”`, buttonIn(row(text), '回复'))
    await until('输入框展开并拿到焦点', async () => (await box())?.focused)
  }
  /** “一键接管”整个在窗口里、没被盖住；列表横着放得下 */
  const expectLayout = async (selector: string): Promise<void> => {
    expect(await js(`(() => {
      const b = document.querySelector(${JSON.stringify(selector)}), r = b.getBoundingClientRect(), list = document.querySelector('.ca-list')
      return { inside: r.height > 0 && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth, open: b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
        fits: list.scrollWidth <= list.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth }
    })()`)).toEqual({ inside: true, open: true, fits: true })
  }
  /** 操作台上某个号的“讲解” */
  const explain = (n: number): Promise<void> => click(`点操作台 ${n} 号的“讲解”`, `[...document.querySelectorAll('.op-row')].find((r) => r.querySelector('.op-idx').innerText.trim() === '${n}')?.querySelector('.op-btn')`)
  const replyBox = (): Promise<string> => app.js('page', `document.querySelector('textarea[placeholder^="回复观众"]').value`)
  const allLogs = (): string => readdirSync(join(app.userData, 'logs')).map((n) => readFileSync(join(app.userData, 'logs', n), 'utf8')).join('')
  return { k, js, viewerSays, replies, click, row, buttonIn, rowText, type, box, expand, openReply, expectLayout, explain, replyBox, allLogs }
}

/** 主窗口最小的时候控制台也最窄 */
async function smallest(app: App): Promise<void> {
  await app.run(`
    const wc = h.need('console')
    wc.setBackgroundThrottling(false)
    h.electron.BaseWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === wc)).setSize(960, 640)
  `)
  await until('窗口变小', () => app.js('console', 'innerHeight <= 640'))
}

describe.skipIf(!enabled)('联调：控制台看评论、手动回复', { timeout: 120_000 }, () => {
  it('看到原话，写到一半来了一批新评论也不受影响，连点两下只发一条，控制台写已回复', async () => {
    requireBuild()
    const app = await launchWithScreen({ config, replay: '01:59 欢迎大家' })
    try {
      const m = replyKit(app)
      await smallest(app)
      await m.k.switchPage('static=1')
      await m.k.resume()
      await m.viewerSays('联调观众甲', '这双鞋偏大还是偏小呀')
      await until('摘要里有这条的处理结果', () => m.js("document.querySelector('.comment-activity summary')?.innerText.includes('评论回复未开启')"))
      expect(await m.js("document.querySelector('.comment-activity').innerText")).not.toMatch(/联调观众|偏大/)
      await m.expand()
      expect(await m.rowText('这双鞋偏大还是偏小呀')).toMatch(/\d\d:\d\d:\d\d[\s\S]*联调观众甲[\s\S]*这双鞋偏大还是偏小呀[\s\S]*评论回复未开启/)

      await m.openReply('这双鞋偏大还是偏小呀')
      await m.type('正常码')
      const before = (await until('字打进去了', async () => ((await m.box())?.value === '正常码' ? m.box() : null)))!
      for (let i = 0; i < 40; i++) await m.viewerSays(`路过的${i}`, `随便说一句${i}`)
      await until('控制台知道又来了评论', () => m.js("/又来了 \\d+/.test(document.querySelector('.comment-activity summary').innerText)"))
      await sleep(500)
      const after = (await m.box())!
      expect(after).toMatchObject({ value: '正常码', focused: true })
      // 取整会差 1 像素；跳一行至少几十像素
      expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2)
      await m.type('，放心拍')
      await until('接着打的字接在后面', async () => (await m.box())?.value === '正常码，放心拍')
      expect(await m.js("document.querySelector('.ca-count').innerText")).toBe('14 / 50 字')
      await m.expectLayout('button.takeover')

      await m.click('连点两下“发送”', m.buttonIn(m.row('这双鞋偏大还是偏小呀'), '发送'), 2)
      await until('假页面评论区出现这句话', async () => (await m.replies()).length > 0)
      await until('控制台收起输入框', async () => (await m.box()) === null, 15_000)
      await sleep(2500)
      expect(await m.replies()).toEqual(['@联调观众甲 正常码，放心拍'])
      expect(await app.js('page', `[...document.querySelectorAll('.cl_w8 > *')].filter((x) => x.textContent.includes('正常码，放心拍')).length`)).toBe(1)
      // 收起以后显示新的 30 条，自己发的那句不在里面
      const list = await m.js<string[]>("[...document.querySelectorAll('.ca-row')].map((r) => r.innerText)")
      expect(list).toHaveLength(30)
      expect(list[0]).toContain('随便说一句39')
      expect(list.join()).not.toContain('正常码')
      const record = (await m.k.state()).recent.find((r) => r.kind === 'replyComment')!
      expect(record).toMatchObject({ status: 'succeeded', reason: { type: 'comment', text: '这双鞋偏大还是偏小呀', byOperator: true } })

      // 再回最上面一条，就在列表里看结果；这次不带 @
      await m.openReply('随便说一句39')
      await m.click('去掉“带 @昵称”', `${m.row('随便说一句39')}?.querySelector('input[type=checkbox]')`)
      await m.click('点回输入框', `${m.row('随便说一句39')}?.querySelector('textarea')`)
      await m.type('欢迎')
      await app.run(`for (const type of ['keyDown', 'char', 'keyUp']) h.need('console').sendInputEvent({ type, keyCode: 'Enter' })`)
      await until('列表里写已回复', async () => (await m.rowText('随便说一句39')).includes('已回复'), 15_000)
      expect(await m.replies()).toEqual(['@联调观众甲 正常码，放心拍', '欢迎'])

      // 日志记了手动回复、评论和回复内容，不写昵称；没有出过卡片
      const logs = m.allLogs()
      expect(logs).toContain('运营手动回复“这双鞋偏大还是偏小呀”：正常码，放心拍')
      expect(logs).not.toMatch(/联调观众甲|路过的/)
      expect(logs).not.toContain('pendingConfirm')
      expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('暂停中点“发送”不会发；恢复后百应页面还在前面显示着也不发；都就地说原因，写的字还在', async () => {
    requireBuild()
    const app = await launchApp({ config, replay: '01:59 欢迎大家' })
    try {
      const m = replyKit(app)
      await app.run("h.need('console').setBackgroundThrottling(false)")
      await m.k.switchPage('static=1')
      await m.k.recordInput()
      expect((await m.k.state()).mode).toBe('paused')
      await m.viewerSays('联调观众乙', '有没有黑色的')
      await until('摘要里有这条', () => m.js("document.querySelector('.comment-activity summary')?.innerText.includes('已暂停')"))
      await m.expand()
      // 前面 switchPage 等于刷新了一遍百应页面：首屏那几条又读了一遍，列表里各只有一条
      expect(await m.js("[...document.querySelectorAll('.ca-text')].filter((x) => x.innerText === '3 号链接多少钱').length")).toBe(1)
      await m.openReply('有没有黑色的')
      await m.type('有的')
      const send = (): Promise<void> => m.click('点“发送”', m.buttonIn(m.row('有没有黑色的'), '发送'))
      const why = (): Promise<string> => m.js(`${m.row('有没有黑色的')}?.querySelector('[role=alert]')?.innerText ?? ''`)
      await send()
      await until('就地写着已暂停', async () => (await why()).includes('已暂停'))
      await m.expectLayout('button.resume')

      await m.k.resume()
      await send()
      await until('就地写着页面在前面', async () => (await why()).includes('百应页面正在前面显示着'))
      await sleep(3000)
      expect(await m.replies()).toEqual([])
      expect(await m.k.inputs()).toEqual([])
      expect((await m.box())?.value).toBe('有的')
      const s = await m.k.state()
      expect(s.mode).toBe('running')
      expect([...s.pending, ...s.recent]).toEqual([])
      expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
  it('回复发到一半、还排着队时点讲解：都做成，回复框里不留字，也不说是接管', async () => {
    requireBuild()
    const app = await launchWithScreen({ config: { ...config, levels: { F1: 'hint', F2: 'confirm', F3: 'hint' } }, replay: '01:59 欢迎大家' })
    try {
      const m = replyKit(app)
      await app.run("h.need('console').setBackgroundThrottling(false)")
      await m.k.switchPage('static=1')
      await m.k.resume()
      await m.viewerSays('联调观众甲', '这双鞋偏大还是偏小呀')
      await m.viewerSays('联调观众乙', '有没有黑色的')
      await until('摘要里有评论', () => m.js("document.querySelector('.comment-activity summary')?.innerText.includes('评论回复未开启')"))
      await m.expand()
      const done = (n: number) => m.k.waitRecent(`${n} 号讲解的结果`, (r) => r.kind === 'explain' && r.cartIndex === n && r.status !== 'executing')

      await m.openReply('这双鞋偏大还是偏小呀')
      await m.type('正常码')
      await m.click('点“发送”', m.buttonIn(m.row('这双鞋偏大还是偏小呀'), '发送'))
      // 字已经打进百应的回复框、还没按回车：这时候停手就会留在框里
      await until('回复打进了百应的回复框', async () => (await m.replyBox()) !== '')
      await m.explain(5)
      expect(await done(5)).toMatchObject({ status: 'succeeded' })
      expect(await m.replies()).toEqual(['@联调观众甲 正常码'])
      expect(await m.replyBox()).toBe('')
      expect((await m.k.page()).explaining).toBe(5)

      // 软件刚点完 2 号，回复还在等 1 秒的点击间隔，运营又换成 7 号
      await m.openReply('有没有黑色的')
      await m.type('有的')
      await m.explain(2)
      await m.click('点“发送”', m.buttonIn(m.row('有没有黑色的'), '发送'))
      await m.explain(7)
      expect(await done(7)).toMatchObject({ status: 'succeeded' })
      // 没过时写清停在哪一步
      const steps = JSON.stringify([(await m.k.state()).recent.map((r) => [r.summary, r.status, r.detail, r.createdAt]), await m.js("document.querySelector('.comment-activity').innerText")])
      expect(await m.replies(), steps).toEqual(['@联调观众甲 正常码', '@联调观众乙 有的'])
      expect(await m.replyBox()).toBe('')
      expect((await m.k.page()).explaining).toBe(7)
      const s = await m.k.state()
      expect(s.recent.filter((r) => r.kind === 'replyComment').map((r) => r.status)).toEqual(['succeeded', 'succeeded'])
      expect(s.alerts).toEqual([])
      expect(m.allLogs()).not.toContain('已中止')
      expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('写到一半出了别的评论的卡片：输入框还看得见、点得到；先手动回，再确认卡片，两条都发出去', async () => {
    requireBuild()
    const ANSWER = '今天下单的话，四十八小时内从仓库发出，周末和节假日顺延，具体到货时间看快递'
    const app = await launchWithScreen({
      config: { ...config, limits: { ...config.limits, confirmExpireSec: 60 }, commentReply: { ...config.commentReply, enabled: true }, comments: { answers: [{ id: 'ship', keywords: ['发货'], answer: ANSWER }] } },
      replay: '01:59 欢迎大家'
    })
    try {
      const m = replyKit(app)
      await smallest(app)
      await m.k.switchPage('static=1')
      await m.k.resume()
      await until('过了评论助手的启动宽限期', async () => (await m.k.uptime()) > 14, 30_000)
      await m.viewerSays('联调观众甲', '这双鞋偏大还是偏小呀')
      await until('摘要里有评论', () => m.js("document.querySelector('.comment-activity summary')?.innerText.includes('未识别为问题')"))
      await m.expand()
      await m.openReply('这双鞋偏大还是偏小呀')
      await m.type('正常码')
      await m.viewerSays('联调观众乙', '什么时候发货呀')
      const card = await m.k.waitPending('给乙的回复', (r) => r.kind === 'replyComment')
      await until('卡片显示出来', () => m.js("!!document.querySelector('.pcard .btn-confirm')"))
      await sleep(300)
      // 不滚动，直接看这几样是不是都露着、没被盖住
      const seen = (find: string): Promise<boolean> =>
        m.js(`(() => { const el = ${find}, r = el.getBoundingClientRect(), x = r.x + r.width / 2
          return [r.top + 2, r.top + r.height / 2, r.bottom - 2].every((y) => el.contains(document.elementFromPoint(x, y))) })()`)
      const send = m.buttonIn(m.row('这双鞋偏大还是偏小呀'), '发送')
      expect({ box: await seen("document.querySelector('.ca-row textarea')"), send: await seen(send), confirm: await seen("document.querySelector('.pcard .btn-confirm')"), takeover: await seen("document.querySelector('button.takeover')") })
        .toEqual({ box: true, send: true, confirm: true, takeover: true })
      expect(await m.box()).toMatchObject({ value: '正常码', focused: true })

      await m.click('点“发送”', send)
      await until('手动回复发出去', async () => (await m.replies()).length === 1, 15_000)
      await m.click('点卡片的“确认发送”', "document.querySelector('.pcard .btn-confirm')")
      expect(await m.k.waitRecent('给乙的回复的结果', (r) => r.id === card.id && r.status !== 'executing')).toMatchObject({ status: 'succeeded' })
      expect(await m.replies()).toEqual(['@联调观众甲 正常码', `@联调观众乙 ${ANSWER}`])
      expect((await m.k.state()).alerts).toEqual([])
      expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
})
