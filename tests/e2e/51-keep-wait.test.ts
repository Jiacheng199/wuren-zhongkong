/**
 * 链路 51：点“恢复”时核对不到谁在讲解，先等着，核对到了再接上持续讲解；主播说到正在讲解的号也能接上（RD-0105）。
 *
 * 1. 1 号在讲解，列表滚到别处、1 号那一行读不到时点“恢复” → 控制台写明在等 → 滚回来就接上，隔一个间隔再弹，不碰“讲解”按钮。
 * 2. 页面的商品列表还没读到时点“恢复” → 写明在等；读全了没有商品在讲解就不等了。再等一次时点“不接了”：滚回来、主播再说这个号都不接。
 * 3. 直播中途才打开持续讲解，没在续弹：主播说到正在讲解的 1 号，就接上。
 *
 * 4. 照直播现场的样子：软件刚打开，60 个商品（一行和真实的一样高）正在自动读，1 号那一行被滚走了，这时点“恢复” → 读完滚回来就接上。
 * 5. 同样的列表，8 号在讲解但不在第一屏，商品列表还没读到就点了“恢复”：第一屏里没有它也接着等，读到 8 号就接上；
 *    等的时候点了“不接了”，读到 8 号也不接、不弹。
 * 6. 同样的列表，等着续弹 1 号时页面上其实已经换成 17 号、两行都没画出来：点“现在接上”不会把讲解换回 1 号；
 *    点“不接了”以后读到 17 号也不接、不弹；点了“不接了”又点“接上持续讲解”，也不会把讲解换回 1 号。
 *
 * 控制台上的按钮都用真的鼠标点。假页面用虚拟列表：滚出去的行连元素都没有，和真实中控台一样。
 */
import { expect, it } from 'vitest'
import { BAIYING_RULES } from '../../src/preload/page/defaultRules'
import { launchApp, launchWithScreen, sleep, until, type App } from './app'
import { cycleScript, enabled, kit, mockConfig, requireBuild } from './kit'

const LIST = '?variant=real&live=1&pair=1&static=1&listHeight=420&count=30'
/** 和真实中控台一样：没有商品编号、只有行标识，一行 208 像素，60 个商品 */
const LONG_LIST = '?variant=real&live=1&rowKeys=1&listHeight=420&rowHeight=208&count=60'
const config = mockConfig({ products: [], levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, keepExplain: { enabled: true, intervalSec: 10 } })
const button = (label: string): string => `[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === ${JSON.stringify(label)})`

function waitKit(app: App) {
  const k = kit(app)
  /** 找到元素、滚到看得见的地方、等位置停稳，用鼠标点它的中心；double 是隔 0.2 秒在同一个地方再点一下 */
  const click = async (target: 'console' | 'page', what: string, find: string, double = false): Promise<void> => {
    const at = await until(what, () =>
      app.js<{ x: number; y: number } | null>(target, `(async () => {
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
    await app.run('return h.mouseClick(arg.target, arg.x, arg.y)', { target, ...at })
    if (!double) return
    await sleep(200)
    await app.run('return h.mouseClick(arg.target, arg.x, arg.y)', { target, ...at })
  }
  const resume = async (): Promise<void> => {
    await click('console', '点“恢复”', "document.querySelector('button.resume')")
    await until('等着点第二下', () => app.js('console', "!!document.querySelector('button.resume.is-armed')"))
    await sleep(400)
    await click('console', '再点一下“恢复”', "document.querySelector('button.resume')")
    await until('运行中', async () => (await k.state()).mode === 'running')
  }
  /** 1 号在讲解（像是在手机上点的）。不用鼠标点：Windows 上藏着的窗口页面很窄，按钮会被右边那一栏盖住 */
  const explainOne = async (): Promise<void> => {
    await until('假页面好了', () => app.js('page', '!!window.__mock'))
    await app.js('page', '__mock.state.explaining = 1; __mock.scrollListTo(0)')
    await until('读到 1 号在讲解', async () => (await k.state()).currentExplain?.cartIndex === 1)
  }
  const scrollTo = (px: number): Promise<unknown> => app.js('page', `__mock.scrollListTo(${px})`)
  /** 列表滚到别处，讲解中的 1 号那一行没了 */
  const scrollAway = async (): Promise<void> => {
    await scrollTo(1500)
    await until('1 号那一行读不到了', async () => (await k.state()).currentExplain?.unverifiedSince !== undefined)
  }
  const scrollBack = async (): Promise<void> => {
    await scrollTo(0)
    await until('又读到 1 号在讲解', async () => {
      const cur = (await k.state()).currentExplain
      return cur?.cartIndex === 1 && cur.unverifiedSince === undefined
    })
  }
  const bar = (): Promise<string> => app.js('console', "document.querySelector('.keep-resume')?.innerText ?? ''")
  const logged = (text: string): boolean => app.logs().some((l) => `${String(l['summary'])}｜${String(l['detail'])}`.includes(text))
  const explaining = (): Promise<number> => app.js('page', '__mock.state.explaining')
  /** 软件在后台工作页上弹过哪几号的讲解卡；后台页还没开就是没弹过 */
  const pops = (): Promise<number[]> => app.run("return h.find('background') ? h.js('background', '__mock.state.pops') : []")
  /**
   * 百应页面收在后台时，打开 60 个商品的列表，第 n 号正在讲解，列表停在最上面。
   * hold：先不让页面拿到规则，软件什么都读不到（和页面刚打开时一样），h.letRead() 以后才读得到
   */
  const openLongList = async (n: number, hold = false): Promise<void> => {
    await app.run(`
      h.need('console').setBackgroundThrottling(false)
      const wc = h.need('page')
      const send = wc.send.bind(wc)
      let held = arg.hold ? [] : undefined
      h.letRead = () => { const last = held.at(-1); held = undefined; send(...last) }
      wc.send = (name, msg) => {
        if (name === 'page:setRules') {
          msg.payload = { ...msg.payload, rules: arg.rules }
          if (held) return void held.push([name, msg])
        }
        send(name, msg)
      }
      wc.once('dom-ready', () => void wc.executeJavaScript('__mock.state.explaining = ' + arg.n + '; __mock.scrollListTo(0)'))
    `, { rules: BAIYING_RULES.rules, n, hold })
    await k.switchPage(LONG_LIST, { waitRead: false })
  }
  return { k, click, resume, explainOne, scrollAway, scrollBack, bar, logged, explaining, pops, openLongList }
}

it.skipIf(!enabled)('讲解中的那一行读不到时点恢复：控制台写明在等，滚回来就自动接上，最窄的窗口里也放得下', { timeout: 90_000 }, async () => {
  requireBuild()
  const app = await launchApp({ config, replay: cycleScript(['讲解3号链接'], 6) })
  try {
    const m = waitKit(app)
    await m.k.switchPage(LIST, { waitRead: false })
    await m.explainOne()
    await app.run(`
      const wc = h.need('console')
      wc.setBackgroundThrottling(false)
      h.electron.BaseWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === wc)).setSize(960, 640)
    `)
    await until('窗口变小', () => app.js('console', 'innerHeight <= 640'))
    const clicks = (await m.k.page()).clicks
    await m.scrollAway()
    await m.resume()
    await until('控制台写明在等 1 号', async () => (await m.bar()).includes('等着续弹 1 号'))
    expect(await m.bar()).toContain('这一行读不到，读到就接')
    expect(await app.js('console', "document.querySelector('.tile-note')?.innerText")).toBe('等着续弹')
    expect(m.logged('恢复后先等着接持续讲解（页面上暂时核对不到 1 号）')).toBe(true)
    // 两个按钮、一键接管、待确认卡片的“确认”都整个露着、没被盖住，横着不超
    await until('出了 3 号的确认卡片', () => app.js('console', "!!document.querySelector('.pcard .btn-confirm')"), 20_000)
    expect(await app.js('console', `(() => {
      const seen = (el) => { const r = el.getBoundingClientRect(); return r.height > 0 && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }
      const bar = document.querySelector('.keep-resume')
      // 两行字都没被省略号吃掉、没换行；序号是两位数也放得下
      const text = document.querySelector('.keep-resume-text > span')
      const sub = document.querySelector('.keep-resume-sub')
      const room = document.querySelector('.keep-resume-main').clientWidth
      return {
        takeover: seen(document.querySelector('button.takeover')), confirm: seen(document.querySelector('.pcard .btn-confirm')), join: seen(${button('现在接上')}), stop: seen(${button('不接了')}),
        fits: bar.scrollWidth <= bar.clientWidth && document.documentElement.scrollWidth <= innerWidth,
        text: text.scrollWidth <= text.clientWidth && text.scrollWidth + 10 <= room, sub: sub.clientHeight < 24
      }
    })()`)).toEqual({ takeover: true, confirm: true, join: true, stop: true, fits: true, text: true, sub: true })
    await sleep(3000)
    expect((await m.k.state()).keepExplain).toBeUndefined()

    await m.scrollBack()
    const keep = await until('接上 1 号', async () => (await m.k.state()).keepExplain)
    expect(keep).toMatchObject({ cartIndex: 1, count: 0 })
    expect((await m.k.state()).keepWaiting).toBeUndefined()
    await until('控制台换成正在持续讲解', () => app.js('console', "!document.querySelector('.keep-resume') && document.querySelector('.keep')?.innerText.includes('正在持续讲解 1 号')"))
    expect(m.logged('来源：恢复后等到页面核对上，自动接上')).toBe(true)
    expect(await m.pops()).toEqual([])
    await until('隔一个间隔再弹一次', async () => (await m.k.state()).keepExplain?.count === 1, 25_000)
    expect(await m.pops()).toEqual([1])
    // 3 号的卡片没人确认，软件一次“讲解”都没点
    expect((await m.k.state()).recent.filter((r) => r.kind === 'explain' && r.status !== 'expired' && r.status !== 'blocked')).toEqual([])
    expect(await m.explaining()).toBe(1)
    expect((await m.k.page()).clicks).toBe(clicks)
    expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally {
    await app.close()
  }
})

it.skipIf(!enabled)('列表还没读到时先等，读全了没有商品在讲解就不等；点了“不接了”，滚回来、主播再说这个号都不接', { timeout: 90_000 }, async () => {
  requireBuild()
  const app = await launchApp({ config, replay: cycleScript(['1号链接是纯棉的'], 7) })
  try {
    const m = waitKit(app)
    await app.run("h.need('console').setBackgroundThrottling(false)")
    await m.k.switchPage('?fault=login', { waitRead: false })
    await until('商品列表没读到', async () => ((await m.k.state()).cart?.length ?? 0) === 0)
    await m.resume()
    await until('控制台写明在等商品列表', async () => (await m.bar()).includes('还没读到谁在讲解，读到就自动接'))
    expect(await app.js('console', `!!${button('现在接上')}`)).toBe(false)

    await m.k.switchPage(LIST, { waitRead: false })
    await until('读全了、没有商品在讲解，不再等', async () => (await m.k.state()).keepWaiting === undefined, 20_000)
    expect(m.logged('恢复后没有接上持续讲解（页面上没看到正在讲解的商品）｜读到有商品在讲解时会自动接上')).toBe(true)
    await m.explainOne()
    await until('运营讲解了 1 号，自动开始续弹', async () => (await m.k.state()).keepExplain?.cartIndex === 1)

    await m.click('console', '点“一键接管”', "document.querySelector('button.takeover')")
    await until('已暂停', async () => (await m.k.state()).mode === 'paused')
    await m.scrollAway()
    await m.resume()
    // 习惯性双击：第二下落在换上来的“接上持续讲解”上，不能又接上
    await m.click('console', '连点两下“不接了”', button('不接了'), true)
    await until('不再等', async () => (await m.k.state()).keepWaiting === undefined)
    expect(m.logged('恢复后没有接上持续讲解（运营点了停止）')).toBe(true)
    await m.scrollBack()
    const said = (): number => app.logs().filter((l) => l['summary'] === '口令未提交（1 号）').length
    const before = said()
    await until('主播又说了一遍 1 号', async () => said() > before, 20_000)
    expect((await m.k.state()).keepExplain).toBeUndefined()

    // 不想等：点“现在接上”，软件自己去页面上找到这一行，核对是在讲解就接上，不会把讲解点掉
    await m.click('console', '点“一键接管”', "document.querySelector('button.takeover')")
    await until('已暂停', async () => (await m.k.state()).mode === 'paused')
    await m.scrollAway()
    await m.resume()
    await m.click('console', '点“现在接上”', button('现在接上'))
    await until('接上 1 号', async () => (await m.k.state()).keepExplain?.cartIndex === 1, 15_000)
    expect(await m.explaining()).toBe(1)
    expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally {
    await app.close()
  }
})

it.skipIf(!enabled)('没在续弹时主播说到正在讲解的 1 号：接上持续讲解，不点“讲解”', { timeout: 90_000 }, async () => {
  requireBuild()
  const app = await launchApp({ config: { ...config, keepExplain: { enabled: false, intervalSec: 10 } }, replay: cycleScript(['1号链接是纯棉的'], 7) })
  try {
    const m = waitKit(app)
    await app.run("h.need('console').setBackgroundThrottling(false)")
    await m.k.switchPage(LIST, { waitRead: false })
    await m.resume()
    await m.explainOne()
    const clicks = (await m.k.page()).clicks
    await until('主播说了 1 号，没开持续讲解就不接', async () => m.logged('口令未提交（1 号）｜正在讲解的就是这个商品'), 20_000)
    expect((await m.k.state()).keepExplain).toBeUndefined()

    await app.js('console', 'window.wzk.getConfig().then((c) => window.wzk.setConfig({ ...c, keepExplain: { enabled: true, intervalSec: 10 } }))')
    await until('主播再说一遍就接上', async () => (await m.k.state()).keepExplain?.cartIndex === 1, 20_000)
    expect(m.logged('口令未提交（1 号）｜正在讲解的就是这个商品，已接上持续讲解')).toBe(true)
    await until('隔一个间隔再弹一次', async () => (await m.k.state()).keepExplain?.count === 1, 25_000)
    expect(await m.pops()).toEqual([1])
    expect(await m.explaining()).toBe(1)
    expect((await m.k.page()).clicks).toBe(clicks)
    expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally {
    await app.close()
  }
})

it.skipIf(!enabled)('软件刚打开、60 个商品还在自动读时点恢复：读完滚回来，自动接上 1 号', { timeout: 90_000 }, async () => {
  requireBuild()
  const app = await launchWithScreen({ config, replay: '01:59 欢迎大家' })
  try {
    const m = waitKit(app)
    await m.openLongList(1)
    await until('读到 1 号在讲解', async () => (await m.k.state()).currentExplain?.cartIndex === 1)
    await until('自动读把 1 号那一行滚走了', async () => (await m.k.state()).currentExplain?.unverifiedSince !== undefined)
    await m.resume()
    const keep = await until('接上 1 号', async () => (await m.k.state()).keepExplain, 30_000)
    expect(keep).toMatchObject({ cartIndex: 1, pageTarget: { rowId: expect.any(String), title: expect.any(String) } })
    expect((await m.k.state()).cart).toHaveLength(60)
    await until('隔一个间隔再弹一次', async () => (await m.k.state()).keepExplain?.count === 1, 25_000)
    expect(await m.explaining()).toBe(1)
    expect(await app.js('page', '__mock.state.pops')).toEqual([1])
    expect((await m.k.page()).clicks).toBe(1)
    expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally {
    await app.close()
  }
})

it.skipIf(!enabled)('列表还没读到就点了恢复，讲解中的 8 号不在第一屏：读到它之前一直等，读到就接上', { timeout: 90_000 }, async () => {
  requireBuild()
  const app = await launchWithScreen({ config, replay: '01:59 欢迎大家' })
  try {
    const m = waitKit(app)
    await m.openLongList(8, true)
    await until('商品列表没读到', async () => ((await m.k.state()).cart?.length ?? 0) === 0)
    await m.resume()
    await until('控制台写明在等', async () => (await m.bar()).includes('还没读到谁在讲解，读到就自动接'))
    await app.run('h.letRead()')
    expect(await until('接上 8 号', async () => (await m.k.state()).keepExplain, 30_000)).toMatchObject({ cartIndex: 8, pageTarget: { rowId: expect.any(String), title: expect.any(String) } })
    expect(m.logged('来源：恢复后等到页面核对上，自动接上')).toBe(true)
    // 第一屏里没有 8 号，没有就此说“没看到”
    expect(m.logged('页面上没看到正在讲解的商品')).toBe(false)
    expect(await m.explaining()).toBe(8)
    expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally {
    await app.close()
  }
})

it.skipIf(!enabled)('列表还没读到就点了恢复，又点了“不接了”：后来读到 8 号在讲解也不接、不弹', { timeout: 90_000 }, async () => {
  requireBuild()
  const app = await launchWithScreen({ config, replay: '01:59 欢迎大家' })
  try {
    const m = waitKit(app)
    await m.openLongList(8, true)
    await until('商品列表没读到', async () => ((await m.k.state()).cart?.length ?? 0) === 0)
    await m.resume()
    // 控制台够高时“一键接管”排在这一条下面：连点两下，第二下不能点中它。Windows 测试桌面拉不出这么高的窗口，直接拉高控制台这一块
    await app.run(`
      const wc = h.need('console')
      const view = h.electron.BaseWindow.getAllWindows().flatMap((w) => w.contentView.children).find((v) => v.webContents === wc)
      view.setBounds({ ...view.getBounds(), height: 946 })
    `)
    await until('控制台拉高了', () => app.js('console', 'innerHeight === 946'))
    expect(await app.js('console', `${button('不接了')}.getBoundingClientRect().bottom < document.querySelector('button.takeover').getBoundingClientRect().top`)).toBe(true)
    await m.click('console', '连点两下“不接了”', button('不接了'), true)
    await until('不再等', async () => (await m.k.state()).keepWaiting === undefined)
    await until('过一会儿这一条自己收起来', () => app.js('console', "!document.querySelector('.keep-resume')"))
    expect((await m.k.state()).mode).toBe('running')
    expect(m.logged('恢复后没有接上持续讲解（运营点了停止）')).toBe(true)

    await app.run('h.letRead()')
    await until('读到 8 号在讲解', async () => (await m.k.state()).currentExplain?.cartIndex === 8, 30_000)
    await until('60 个读全了', async () => {
      const s = await m.k.state()
      return s.cart?.length === 60 && !s.cartPartial
    }, 30_000)
    // 之后列表又滚到 8 号，一样不接
    await app.js('page', '__mock.scrollListTo(6 * 208)')
    await until('8 号就在屏幕上', async () => {
      const cur = (await m.k.state()).currentExplain
      return cur?.cartIndex === 8 && cur.unverifiedSince === undefined
    })
    await sleep(11_000)
    expect((await m.k.state()).keepExplain).toBeUndefined()
    expect(m.logged('开始持续讲解')).toBe(false)
    expect(await app.js('page', '__mock.state.pops')).toEqual([])
    expect(await m.explaining()).toBe(8)
    // 想接还是可以自己点
    await until('控制台有“接上持续讲解”', () => app.js('console', `!!${button('接上持续讲解')}`))
    expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally {
    await app.close()
  }
})

it.skipIf(!enabled)('等着续弹 1 号、页面上其实已经换成 17 号：点“现在接上”不会把讲解换回 1 号；点了“不接了”，读到 17 号也不接', { timeout: 120_000 }, async () => {
  requireBuild()
  const app = await launchWithScreen({ config, replay: '01:59 欢迎大家' })
  try {
    const m = waitKit(app)
    await m.openLongList(1)
    await until('60 个读全了，1 号在讲解', async () => {
      const s = await m.k.state()
      return s.cart?.length === 60 && !s.cartPartial && s.currentExplain?.cartIndex === 1
    }, 30_000)
    /** 列表停在 30 多号，1 号和 17 号都没画出来；讲解在别处（浏览页、手机）换成了 n 号 */
    const switchedAway = async (n: number): Promise<void> => {
      await m.click('console', '点“一键接管”', "document.querySelector('button.takeover')")
      await until('已暂停', async () => (await m.k.state()).mode === 'paused')
      await app.js('page', `__mock.scrollListTo(0); __mock.state.explaining = 1; __mock.scrollListTo(208); __mock.scrollListTo(0)`)
      await until('1 号核对过', async () => { const cur = (await m.k.state()).currentExplain; return cur?.cartIndex === 1 && cur.unverifiedSince === undefined })
      await app.js('page', `__mock.scrollListTo(32 * 208)`)
      await until('1 号那一行读不到了', async () => (await m.k.state()).currentExplain?.unverifiedSince !== undefined)
      await app.js('page', `__mock.state.explaining = ${n}`)
      await m.resume()
      await until('控制台写明在等 1 号', async () => (await m.bar()).includes('等着续弹 1 号'))
    }
    await m.resume()
    await switchedAway(17)
    await m.click('console', '点“现在接上”', button('现在接上'))
    const pop = await m.k.waitRecent('去看过 1 号的结果', (r) => r.cartIndex === 1 && r.reason.type === 'manual' && r.status !== 'executing', 20_000)
    expect(await m.explaining()).toBe(17)
    expect(pop).toMatchObject({ kind: 'explainPop', status: 'failed', detail: expect.stringContaining('1 号现在不在讲解中') })
    expect((await m.k.page()).clicks).toBe(0)
    // 找 1 号的路上读到了 17 号在讲解：续 17 号
    await until('接上 17 号', async () => (await m.k.state()).keepExplain?.cartIndex === 17)

    await switchedAway(17)
    await m.click('console', '点“不接了”', button('不接了'))
    await until('不再等', async () => (await m.k.state()).keepWaiting === undefined)
    const pops = await app.js('page', '__mock.state.pops')
    await app.js('page', '__mock.scrollListTo(0)')
    await until('1 号不在讲解了', async () => (await m.k.state()).currentExplain === undefined)
    await app.js('page', '__mock.scrollListTo(15 * 208)')
    await until('读到 17 号在讲解', async () => (await m.k.state()).currentExplain?.cartIndex === 17)
    await sleep(11_000)
    expect((await m.k.state()).keepExplain).toBeUndefined()
    expect(await app.js('page', '__mock.state.pops')).toEqual(pops)
    expect(await m.explaining()).toBe(17)

    await switchedAway(17)
    await m.click('console', '点“不接了”', button('不接了'))
    await m.click('console', '点“接上持续讲解”', button('接上持续讲解'))
    const again = await m.k.waitRecent('又去看过 1 号的结果', (r) => r.id !== pop.id && r.cartIndex === 1 && r.reason.type === 'manual' && r.status !== 'executing', 20_000)
    expect(await m.explaining()).toBe(17)
    expect(again).toMatchObject({ kind: 'explainPop', status: 'failed', detail: expect.stringContaining('1 号现在不在讲解中') })
    expect((await m.k.page()).clicks).toBe(0)
    // 看过一眼就不再当成 1 号在讲解，真想换到 1 号，那一行的按钮已经变回“讲解”
    await until('不再写 1 号在讲解', async () => (await m.k.state()).currentExplain?.cartIndex !== 1)
    expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
  } finally {
    await app.close()
  }
})
