/**
 * 链路 52：百应左边的导航菜单展开着盖住回复框（RD-0104，2026-12-29 用户截图）。
 *
 * 菜单是鼠标移上去才展开的浮层。运营切到别的标签时鼠标正停在上面，藏起来的原页收不到“鼠标离开”，菜单一直开着。
 * 假页面照截图摆：菜单盖住回复框的左半截，正中间刚好还露着。
 *
 * 1. 菜单开着时切走：软件只说一次“鼠标离开”，菜单自己收起来，自动回复照常点回复框正中间发出去。运营在前面看着时不插手。
 * 2. 菜单收不起来：点露着的右半截发出去。
 * 3. 整个回复框都被盖住：一下都不点，说清是左边的菜单、怎么办；连着几条都这样也不停用自动回复；菜单收起来以后照常发。
 * 4. 暂停着切走的不动页面，菜单还开着；恢复以后讲解按钮被它盖住：先让它收起来再点一次。
 * 5. 同样暂停着切走，恢复以后来了评论：先让菜单收起来，再点回复框正中间发出去。
 * 6. 盖住正中间的是没有标记的公告，不是菜单：不去点露着的地方，告诉运营被挡住了。
 */
import { describe, expect, it } from 'vitest'
import { BAIYING_RULES } from '../../src/preload/page/defaultRules'
import { launchApp, sleep, until, type App } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

const ANSWERS = { invoice: '可以备注抬头', wash: '可以机洗', gift: '今天下单送袜子', stock: '还有很多件' }
const config = mockConfig({
  products: [],
  levels: { F1: 'hint', F2: 'confirm', F3: 'hint' },
  commentReply: { enabled: true, level: 'auto', minIntervalSec: 10, maxPerSession: 60 },
  comments: {
    answers: [
      { id: 'invoice', keywords: ['开票'], answer: ANSWERS.invoice },
      { id: 'wash', keywords: ['机洗'], answer: ANSWERS.wash },
      { id: 'gift', keywords: ['赠品'], answer: ANSWERS.gift },
      { id: 'stock', keywords: ['现货'], answer: ANSWERS.stock }
    ]
  }
})

interface Input { type: string; x: number; y: number; visible: boolean }
interface Down { x: number; onBox: boolean; left: number; right: number; menuRight: number }

async function prepare(app: App, search = '') {
  const k = kit(app)
  await app.run(`
    const wc = h.home = h.need('page')
    const host = h.electron.BaseWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === wc))
    host.setOpacity(0); host.setIgnoreMouseEvents(true); host.setContentSize(1280, 800); host.showInactive()
    h.view = host.contentView.children.find((v) => v.webContents === wc)
    const send = wc.send.bind(wc)
    wc.send = (name, msg) => { if (name === 'page:setRules') msg.payload = { ...msg.payload, rules: arg }; send(name, msg) }
    // 软件往原页上发的每一下；运营的鼠标用 h.user 发，不算在里面
    h.sent = []
    h.user = wc.sendInputEvent.bind(wc)
    wc.sendInputEvent = (e) => { h.sent.push({ type: e.type, x: e.x, y: e.y, visible: h.view.getVisible() }); h.user(e) }
  `, BAIYING_RULES.rules)
  await k.switchPage(`?variant=real&live=1&static=1&rowKeys=1&menu=1${search}`, { waitRead: false })
  await until('读到商品', async () => (await k.state()).cart?.[0]?.pageRowId)
  // 每次按下鼠标时记下落点，和那一刻回复框、菜单在哪（评论多一条回复框就往下挪一点）
  await app.js('page', `window.downs = []; addEventListener('mousedown', (e) => {
    const box = window.__mock.replyBox().getBoundingClientRect(), menu = document.querySelector('.sm_T4 > div')
    window.downs.push({ x: e.clientX, onBox: e.target === window.__mock.replyBox(), left: box.left, right: box.right, menuRight: menu ? menu.getBoundingClientRect().right : 0 })
  }, true); true`)
  await k.resume()
  const mock = <T>(code: string): Promise<T> => app.js<T>('page', `window.__mock.${code}`)
  const menuOpen = (): Promise<boolean> => mock<boolean>('menuOpen()')
  const shown = (): Promise<boolean> => app.run<boolean>('return h.view.getVisible()')
  return {
    ...k,
    mock,
    menuOpen,
    /** 运营把鼠标移到左边那一条上，菜单展开 */
    hover: () =>
      until('菜单展开', async () => {
        await app.run("h.user({ type: 'mouseMove', x: 4, y: 300 })")
        return menuOpen()
      }),
    /** 运营切到别的标签，原页藏到后面；鼠标还停在原来的地方 */
    leave: async () => {
      await app.js('page', "(() => { const a = document.createElement('a'); a.href = 'screen.html'; a.target = '_blank'; document.body.append(a); a.click(); a.remove() })()")
      await until('原页藏起来', async () => !(await shown()))
    },
    downs: () => app.js<Down[]>('page', 'window.downs'),
    sent: (type: string) => app.run<Input[]>('return h.sent.filter((e) => e.type === arg)', type),
    /** 来一条评论，等自动回复的结果。两次回复至少隔 10 秒，没到就先等 */
    ask: async (text: string, answer: string) => {
      const last = (await k.state()).recent.find((r) => r.kind === 'replyComment')
      if (last) await sleep(last.statusAt + 11_000 - Date.now())
      await mock(`addComment(${JSON.stringify('观众' + text)}, ${JSON.stringify(text)})`)
      return k.waitRecent(`回复“${answer}”`, (r) => r.kind === 'replyComment' && r.replyText === answer && r.status !== 'executing', 30_000)
    },
    replies: () => mock<string[]>('state.replies'),
    /** 软件启动后、页面打开后几秒内到的评论当成旧的，不回 */
    warm: async () => {
      await k.untilUptime(12)
      await sleep(3000)
    }
  }
}
const launch = (): Promise<App> => launchApp({ config, replay: '01:59 欢迎大家' })
const clean = { blocked: [], mainErrors: [], uiErrors: [] }

describe.skipIf(!enabled)('联调：左边展开的菜单盖住回复框', { timeout: 120_000 }, () => {
  it('菜单开着时切到别的标签：告诉原页鼠标离开一次，菜单收起来，自动回复照常发；运营在前面看着时不插手', async () => {
    requireBuild()
    const app = await launch()
    try {
      const k = await prepare(app)
      // 运营还在前面：软件什么都不发
      await k.warm()
      await k.hover()
      expect(await app.run('return h.sent')).toEqual([])

      await k.leave()
      await until('菜单收起来', async () => !(await k.menuOpen()), 3000)
      const leaves = await k.sent('mouseLeave')
      expect(leaves).toEqual([{ type: 'mouseLeave', x: -1, y: -1, visible: false }])
      expect(await k.ask('能开票吗', ANSWERS.invoice)).toMatchObject({ status: 'succeeded' })
      expect(await k.replies()).toEqual([ANSWERS.invoice])
      // 点的是回复框正中间；一直没再说过“鼠标离开”，菜单也没被点到
      const downs = await k.downs()
      expect(downs).toHaveLength(1)
      expect(downs[0]).toMatchObject({ onBox: true, menuRight: 0 })
      expect(Math.abs(downs[0]!.x - (downs[0]!.left + downs[0]!.right) / 2)).toBeLessThanOrEqual(1)
      expect(await k.sent('mouseLeave')).toHaveLength(1)
      expect(await k.mock('state')).toMatchObject({ menuLeaves: 1, menuClicks: 0, clicks: 0 })
      const s = await k.state()
      expect(s.mode).toBe('running')
      expect(s.alerts).toEqual([])
      expect(await k.problems()).toEqual(clean)
    } finally {
      await app.close()
    }
  })

  it('菜单收不起来：点回复框露着的右半截，照常发出去', async () => {
    requireBuild()
    const app = await launch()
    try {
      const k = await prepare(app, '&fault=menustuck')
      await k.hover()
      await k.leave()
      await k.warm()
      expect(await k.menuOpen()).toBe(true)
      const r = await k.ask('能开票吗', ANSWERS.invoice)
      expect(r).toMatchObject({ status: 'succeeded' })
      expect(r.detail).toContain('菜单没收起来，点的是回复框露着的那一块')
      expect(await k.replies()).toEqual([ANSWERS.invoice])
      expect(await k.menuOpen()).toBe(true)
      const downs = await k.downs()
      expect(downs).toHaveLength(1)
      const at = downs[0]!
      expect(at.onBox).toBe(true)
      expect(at.menuRight).toBeGreaterThan(at.left)
      // 落点离菜单和框的边都有一段
      expect(at.x).toBeGreaterThan(at.menuRight + 15)
      expect(at.x).toBeLessThan(at.right - 15)
      expect((await k.sent('mouseDown')).map((e) => e.visible)).toEqual([false])
      expect(await k.mock('state')).toMatchObject({ menuClicks: 0, clicks: 0 })
      expect((await k.state()).alerts).toEqual([])
      expect(await k.problems()).toEqual(clean)
    } finally {
      await app.close()
    }
  })

  it('整个回复框都被菜单盖住：不点，说清原因和怎么办，连着三条都这样也不停用；菜单收起来以后照常发', async () => {
    requireBuild()
    const app = await launch()
    try {
      const k = await prepare(app, '&menuWidth=400&fault=menustuck')
      await k.hover()
      await k.leave()
      await k.warm()
      for (const [text, answer] of [['能开票吗', ANSWERS.invoice], ['可以机洗吗', ANSWERS.wash], ['有赠品吗', ANSWERS.gift]] as const) {
        const r = await k.ask(text, answer)
        expect(r).toMatchObject({ status: 'failed' })
        expect(r.detail).toBe('评论回复框被百应左边展开的菜单挡住了，没有发。请回到百应原页，把鼠标移开菜单，等它收起来再切走')
      }
      expect(await k.sent('mouseDown')).toEqual([])
      expect(await k.replies()).toEqual([])
      expect(await k.mock('replyBox().value')).toBe('')
      let s = await k.state()
      expect(s.mode).toBe('running')
      expect(s.degraded).toBeUndefined()
      // 同一阵子只告警一次
      expect(s.alerts).toHaveLength(1)
      expect(s.alerts[0]!.message).toContain('被百应左边展开的菜单挡住')

      // 菜单收起来以后照常发，告警收掉
      await app.js('page', "document.querySelector('.sm_T4 > div').remove(); true")
      expect(await k.ask('有现货吗', ANSWERS.stock)).toMatchObject({ status: 'succeeded' })
      expect(await k.replies()).toEqual([ANSWERS.stock])
      s = await k.state()
      expect(s.degraded).toBeUndefined()
      expect(s.alerts).toEqual([])
      expect(await k.problems()).toEqual(clean)
    } finally {
      await app.close()
    }
  })

  it('暂停着切走时不动页面；恢复以后“讲解”按钮被菜单盖住：先让它收起来，再点一次', async () => {
    requireBuild()
    const app = await launch()
    try {
      const k = await prepare(app, '&menuWidth=260')
      // 把商品列表挪到左边，让菜单正好盖住 2 号的“讲解”
      await app.js('page', "document.querySelector('.rl-side').style.display = 'none'; const list = document.querySelector('.rl-list'); list.style.flex = 'none'; list.style.width = '420px'; true")
      await k.takeover()
      await k.leave()
      // Mac 上藏起来那一刻，系统有时会按真的鼠标位置补一个“鼠标离开”，所以藏好以后再展开
      await k.hover()
      await sleep(1000)
      expect(await app.run('return h.sent')).toEqual([])
      const covered = await app.js<boolean>('page', "(() => { const b = [...document.querySelectorAll('button')].filter((x) => x.textContent === '讲解')[1].getBoundingClientRect(); return !!document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)?.closest('.sm_T4') })()")
      expect(covered).toBe(true)
      expect(await k.menuOpen()).toBe(true)
      await k.resume()
      const at = Date.now()
      expect(await app.js('console', 'window.wzk.explainNow(2)')).toMatchObject({ ok: true })
      const r = await k.waitRecent('讲解 2 号', (x) => x.kind === 'explain' && x.cartIndex === 2 && x.createdAt >= at && x.status !== 'executing')
      expect(r).toMatchObject({ status: 'succeeded' })
      expect(await k.sent('mouseLeave')).toEqual([{ type: 'mouseLeave', x: -1, y: -1, visible: false }])
      expect(await k.sent('mouseDown')).toHaveLength(1)
      expect(await k.mock('state')).toMatchObject({ explaining: 2, clicks: 1, menuLeaves: 1, menuClicks: 0 })
      expect((await k.state()).mode).toBe('running')
      expect(await k.problems()).toEqual(clean)
    } finally {
      await app.close()
    }
  })

  it('暂停着切走、菜单开着，恢复以后来了评论：先让菜单收起来，再点回复框正中间发出去', async () => {
    requireBuild()
    const app = await launch()
    try {
      const k = await prepare(app)
      await k.warm()
      await k.takeover()
      await k.leave()
      await k.hover()
      await k.resume()
      await sleep(1000)
      expect(await app.run('return h.sent')).toEqual([])
      expect(await k.menuOpen()).toBe(true)
      const r = await k.ask('能开票吗', ANSWERS.invoice)
      expect(r).toMatchObject({ status: 'succeeded' })
      expect(r.detail).toMatch(/百应左边展开的菜单挡着回复框，等了 [\d.]+ 秒收起来了才点/)
      expect(await k.replies()).toEqual([ANSWERS.invoice])
      expect(await k.sent('mouseLeave')).toEqual([{ type: 'mouseLeave', x: -1, y: -1, visible: false }])
      const downs = await k.downs()
      expect(downs).toHaveLength(1)
      expect(downs[0]).toMatchObject({ onBox: true, menuRight: 0 })
      expect(Math.abs(downs[0]!.x - (downs[0]!.left + downs[0]!.right) / 2)).toBeLessThanOrEqual(1)
      expect(await k.mock('state')).toMatchObject({ menuLeaves: 1, menuClicks: 0, clicks: 0 })
      expect(await k.problems()).toEqual(clean)
    } finally {
      await app.close()
    }
  })

  it('没有标记的公告盖住回复框正中间、右边还露着：不点，告诉运营被挡住了', async () => {
    requireBuild()
    const app = await launch()
    try {
      const k = await prepare(app)
      await k.leave()
      await k.warm()
      const open = await app.js<boolean>('page', `(() => {
        const box = window.__mock.replyBox().getBoundingClientRect(), notice = document.createElement('div')
        notice.style.cssText = 'position:fixed;z-index:400;background:#fff;top:200px;height:600px;left:' + box.left + 'px;width:' + box.width * 0.7 + 'px'
        notice.textContent = '本周规则有更新'
        document.body.append(notice)
        return document.elementFromPoint(box.right - 10, box.y + box.height / 2) === window.__mock.replyBox()
      })()`)
      expect(open).toBe(true)
      const r = await k.ask('能开票吗', ANSWERS.invoice)
      expect(r).toMatchObject({ status: 'failed' })
      expect(r.detail).toMatch(/^评论回复框被页面上的弹窗或浮层挡住了，没有发（挡着的是 div \d+×600，7 个字）。请先在百应页面上把它关掉$/)
      expect(await k.sent('mouseDown')).toEqual([])
      expect(await k.replies()).toEqual([])
      const s = await k.state()
      expect(s.mode).toBe('running')
      expect(s.degraded).toBeUndefined()
      expect(s.alerts).toHaveLength(1)
      expect(await k.problems()).toEqual(clean)
    } finally {
      await app.close()
    }
  })
})
