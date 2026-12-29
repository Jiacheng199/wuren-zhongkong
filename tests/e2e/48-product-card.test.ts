/**
 * 链路 48：弹商品信息（RD-0103）。中控在控制台点一下，提词屏整屏换成正在讲解的那一款的资料，几秒后回到原来的样子。
 *
 * 常驻资料跟当前商品走，关闭实时评论的旧配置也能看到五项，换到表里没有的直接清空。
 * 1. 手动弹：没开提词屏、没在讲解、表里没有，都不弹并就地说为什么；弹出来盖满整个窗口，价格、库存这些内部列不在里面；
 *    紧急的话看得到，普通的话不丢；到点收起、再点重新计时、提前收起；一键接管暂停中照样弹；弹着时换了商品跟着换，换到表里没有的说一声；
 *    弹着时关掉提词屏，再点说提词屏没开。
 * 2. 自动弹：在开播配置“提词屏”页真的点开开关、改成 3 秒、保存；换商品弹一次，同一款续弹讲解卡不再弹。
 * 3. 小窗口里正在写评论回复，又弹着商品信息、刚给主播发过一句：输入框整个露着；收起回复，两行都在，滚到底最后一行没被盖住。
 *    窗口够高、评论折叠起来、提词屏没显示出来时，写着回复也两行都在。
 *    列表只读到一部分时弹，说还没读到谁在讲解。
 *
 * 界面上全用真的鼠标点，窗口用最小的。全程不碰百应页面。
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_PROMPTER_SCREEN } from '@shared/prompterScreen'
import type { SessionConfig } from '@shared/types'
import { launchApp, launchWithScreen, sleep, until, type App, type LaunchOptions } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

/** 10003、10005 是假页面上 3 号、5 号的商品 ID；4 号表里没有 */
const ROWS = [
  ['货号', '商品ID', '商品名称', '颜色', '内里材料', '内里是否加绒', '加绒款克数和密度', '跟高（cm）', '尺码建议', '尺码范围', '售卖价格（元）', '成本价', '库存', '工厂货号', '决策说明', '鞋面材料', '大底材料', '中底材料', '已确认卖点'],
  ['HAO-三', '10003', '三号测试鞋', '黑色', '三号内里乙', '是', '350g/㎡', '3.5', '按皮鞋的码拍', '38-44', '731.5', '219.9', '8642', 'GC-三', '内部说明三', '头层牛皮', '橡胶', 'EVA', '三号轻便透气'],
  ['HAO-三', '10003', '三号测试鞋', '棕色', '三号内里乙', '是', '350g/㎡', '3.5', '按皮鞋的码拍', '38-44', '731.5', '219.9', '8642', 'GC-三', '内部说明三', '头层牛皮', '橡胶', 'EVA', '三号轻便透气'],
  ['HAO-五', '10005', '五号测试鞋', '白色', '五号内里丁', '否', '无', '6', '', '35-40', '732.5', '218.9', '8643', 'GC-五', '内部说明五', '反绒皮', '发泡底', '', '']
]
const PRIVATE = /73[12]\.5|21[89]\.9|864[23]|GC-|内部说明/

async function start(launch: (options: LaunchOptions) => Promise<App>, config: Partial<SessionConfig> = {}): Promise<App> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'wzk-e2e-'))
  mkdirSync(join(dataRoot, 'user-data'))
  writeFileSync(join(dataRoot, 'user-data', 'product-catalog.json'), JSON.stringify({ version: 1, source: '联调用.xlsx', updatedAt: Date.now(), rows: ROWS }))
  return launch({ dataRoot, config: mockConfig({ products: [], ...config }), replay: '01:59 欢迎大家' })
}

function cardKit(app: App) {
  const k = kit(app)
  /** 元素滚到看得见的地方、停稳、没被盖住，返回中心点（同链路 44） */
  const spot = (target: 'console' | 'config', what: string, find: string): Promise<{ x: number; y: number }> =>
    until(what, () =>
      app.js(target, `(async () => {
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
  const click = async (target: 'console' | 'config', what: string, find: string): Promise<void> => {
    const at = await spot(target, what, find)
    await app.run('return h.mouseClick(arg.target, arg.x, arg.y)', { target, ...at })
  }
  const button = (label: string): string => `[...document.querySelectorAll('.pmsg button')].find((b) => b.innerText.trim() === ${JSON.stringify(label)})`
  const press = (label: string): Promise<void> => click('console', `控制台上点“${label}”`, button(label))
  const pop = (): Promise<void> => press('弹商品信息')
  const problem = (): Promise<string> => app.js('console', "document.querySelector('.pmsg [role=alert]')?.innerText ?? ''")
  const row = (): Promise<string> => app.js('console', "document.querySelector('.pmsg-popped')?.innerText ?? ''")
  /** 提词屏上盖满整个窗口的那一块写着什么；没弹、没盖满（四角和中间都要是它）返回空的 */
  const card = (): Promise<string> =>
    app.js('prompter', `(() => {
      const el = document.querySelector('[data-testid="prompter-product-card"]')
      const spots = [[2, 2], [innerWidth - 3, 2], [2, innerHeight - 3], [innerWidth - 3, innerHeight - 3], [innerWidth / 2, innerHeight / 2]]
      return el && spots.every(([x, y]) => el.contains(document.elementFromPoint(x, y))) ? el.innerText : ''
    })()`)
  /** 这句话现在主播看得见：在窗口里、没被盖住 */
  const visible = (text: string): Promise<boolean> =>
    app.js('prompter', `(() => {
      const el = [...document.querySelectorAll('[data-message-id]')].find((m) => m.innerText.includes(${JSON.stringify(text)}))
      if (!el) return false
      const r = el.getBoundingClientRect()
      return r.top >= 0 && r.bottom <= innerHeight && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    })()`)
  async function openPrompter(): Promise<void> {
    await press('打开提词屏')
    await until('提词屏打开', () => app.js('prompter', "!!document.querySelector('.pp-top')"))
    // 测试里窗口藏着，关掉后台节流才正常出帧（同链路 37）
    await app.run("h.need('prompter').setBackgroundThrottling(false)")
    await until('控制台知道提词屏开着', async () => (await app.js<string>('console', "document.querySelector('.pmsg').innerText")).includes('打字'))
  }
  async function explain(n: number): Promise<void> {
    await k.operatorClicksExplain(n)
    await until(`${n} 号在讲解`, async () => (await k.state()).currentExplain?.cartIndex === n)
  }
  /** “一键接管”整个在窗口里、没被盖住 */
  const takeoverOpen = (): Promise<boolean> =>
    app.js('console', `(() => { const b = document.querySelector('button.takeover'), r = b.getBoundingClientRect(); return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && r.right <= innerWidth && b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) })()`)
  const cardLogs = () => app.logs().filter((l) => l['kind'] === 'productCard').map((l) => [l['summary'], l['status']])
  async function begin(): Promise<void> {
    await app.run(`
      const wc = h.need('console')
      wc.setBackgroundThrottling(false)
      h.electron.BaseWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === wc)).setSize(960, 640)
    `)
    await until('窗口变小', () => app.js<boolean>('console', 'innerHeight <= 640'))
    await k.switchPage('static=1')
    await k.resume()
    await until('商品都读到了', async () => ((await k.state()).cart?.length ?? 0) >= 12)
  }
  return { k, click, press, pop, problem, row, card, visible, openPrompter, explain, takeoverOpen, cardLogs, begin }
}

describe.skipIf(!enabled)('联调：弹商品信息', { timeout: 120_000 }, () => {
  it('打开已有讲解的提词屏，五项资料常驻，切款和暂停不串款', async () => {
    requireBuild()
    const prompterScreen = { ...DEFAULT_PROMPTER_SCREEN, liveComments: { enabled: false, showUser: false }, orderAlert: { enabled: false } }
    const app = await start(launchApp, { prompterScreen })
    try {
      const m = cardKit(app)
      await m.begin()
      await m.explain(3)
      await m.openPrompter()
      const details = (): Promise<string[]> => app.js('prompter', `[...document.querySelectorAll('[data-testid="prompter-product-details"] dd')].map((el) => {
        const r = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) ? el.innerText : ''
      })`)
      await until('打开即显示正在讲解的款', async () => (await details())[0] === '3.5 厘米')
      expect(await details()).toEqual(['3.5 厘米', '三号内里乙 · 加绒 · 350g/㎡', '头层牛皮', '大底 橡胶 · 中底 EVA', '三号轻便透气'])
      await m.k.takeover()
      await m.explain(5)
      await until('暂停中切到 5 号', async () => (await details())[0] === '6 厘米')
      expect(await details()).toEqual(['6 厘米', '五号内里丁 · 不加绒', '反绒皮', '大底 发泡底', '未填写'])
      await m.explain(4)
      await until('表里没有的款也保留五个位置，旧值全部清空', async () => {
        const values = await details()
        return values.length === 5 && values.every((v) => v === '暂无资料')
      })
      expect(m.cardLogs()).toEqual([])
      expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('手动弹：不能弹的说原因，弹出来盖满提词屏，紧急的话看得到，到点回去，暂停中照样弹，换了商品跟着换', async () => {
    requireBuild()
    const app = await start(launchApp)
    try {
      const m = cardKit(app)
      await m.begin()

      await m.pop()
      await until('说提词屏没开', async () => (await m.problem()) === '提词屏没开，主播看不到，没弹')
      await m.openPrompter()
      await m.pop()
      await until('说没在讲解', async () => (await m.problem()) === '现在没有正在讲解的商品，没弹')
      await m.explain(4)
      await m.pop()
      await until('说表里没有', async () => (await m.problem()) === '产品信息表里没有 4 号这一款，没弹')
      expect(await m.card()).toBe('')

      await m.explain(3)
      const { clicks } = await m.k.page()
      await m.pop()
      const shown = await until('1 秒内盖满提词屏', m.card, 1_000)
      const at = Date.now()
      for (const text of ['3', '三号测试鞋', '货号 HAO-三', '3.5 厘米', '三号内里乙', '加绒', '350g/㎡', '按皮鞋的码拍', '38-44', '黑色、棕色']) expect(shown).toContain(text)
      expect(shown).not.toMatch(PRIVATE)
      expect(await m.problem()).toBe('')
      await until('控制台写还剩几秒', async () => /3 号 三号测试鞋\s*剩 [1-5] 秒\s*收起/.test(await m.row()), 3_000)
      expect(await m.takeoverOpen()).toBe(true)

      // 弹着的时候中控发话：紧急的看得到，普通的也没丢
      await m.press('语速放慢一点')
      await app.js('console', "window.wzkPrompter.messages.send({ text: '价格说错了，先更正', level: 'urgent' })")
      await until('两条都看得到', async () => (await m.visible('价格说错了，先更正')) && (await m.visible('语速放慢一点')), 1_000)
      expect(await m.card()).toContain('三号测试鞋')

      await until('到点收起来', async () => !(await m.card()), 8_000)
      const lasted = Date.now() - at
      expect(lasted).toBeGreaterThan(3_800)
      expect(lasted).toBeLessThan(6_500)
      expect(await app.js('prompter', "!!document.querySelector('[data-testid=\"prompter-product-card\"]')")).toBe(false)
      expect(await app.js('prompter', `document.querySelector('[data-testid="prompter-product-details"]').innerText`)).toContain('三号轻便透气')
      expect(await m.visible('价格说错了，先更正')).toBe(true)
      expect(await m.visible('语速放慢一点')).toBe(true)

      // 再点一次重新计时，打字的时候也行；提前收起
      await m.pop()
      await until('又弹出来', m.card, 1_000)
      await m.press('打字')
      await sleep(3_000)
      await m.press('再弹一次')
      await sleep(3_000)
      expect(await m.card()).toContain('三号测试鞋')
      // 两个“收起”：先是商品信息那一条的，它没了才是打字的
      await m.press('收起')
      await until('马上收起来', async () => !(await m.card()), 1_000)
      await m.press('收起')
      await until('不打字了', () => app.js<boolean>('console', "!document.querySelector('.pmsg input')"))

      // 一键接管：暂停中照样弹，也不会因为弹了就恢复
      await m.k.takeover()
      await until('已经暂停', async () => (await m.k.state()).mode === 'paused')
      await m.pop()
      await until('暂停中也弹', m.card, 1_000)
      expect(await m.k.state()).toMatchObject({ mode: 'paused', pausedBy: 'button' })
      expect((await m.k.page()).clicks).toBe(clicks)

      await m.explain(5)
      const next = await until('跟着换成 5 号', async () => ((await m.card()).includes('五号测试鞋') ? m.card() : ''), 4_000)
      for (const text of ['6 厘米', '五号内里丁', '不加绒', '35-40']) expect(next).toContain(text)
      // 没填的列不出现
      expect(next).not.toMatch(/加绒克数|尺码建议|三号/)
      expect(next).not.toMatch(PRIVATE)
      // 藏着的测试窗口在 Windows 上出帧很慢，“画出来了”要晚一两秒才报回来；报到了再换
      const followed = ['换了商品，跟着弹商品信息：5 号（货号 HAO-五）', 'succeeded']
      await until('5 号回报画出来了', async () => m.cardLogs().some((l) => JSON.stringify(l) === JSON.stringify(followed)), 3_500)
      // 重新计时：不然换商品前就到点收起了，那样不用说原因
      await m.pop()
      await m.explain(4)
      await until('换成表里没有的，收起来，不留着上一款', async () => !(await m.card()), 4_000)
      expect(await until('控制台说为什么收起了', m.problem, 2_000)).toBe('换了商品，上一款收起了：产品信息表里没有 4 号这一款，没弹')

      const logs = m.cardLogs()
      expect(logs.slice(0, 3)).toEqual([['弹商品信息', 'failed'], ['弹商品信息', 'failed'], ['弹商品信息：4 号', 'failed']])
      // 弹了 4 次都记了。藏着的测试窗口出帧慢，提前收起、马上再弹的那次可能来不及回报，不要求次次都是成功
      const manual = logs.filter(([s]) => s === '弹商品信息：3 号（货号 HAO-三）').map(([, status]) => status)
      expect(manual).toHaveLength(4)
      expect(manual).toContain('succeeded')
      expect(JSON.stringify(app.logs())).not.toMatch(/内里乙|内里丁|按皮鞋的码拍/)

      // 弹着时关掉提词屏：再点就说没开，不当成弹出去了
      await m.explain(3)
      await m.pop()
      await until('关之前先弹出来', m.card, 1_000)
      await app.js('console', "window.wzk.closeWindow('prompter')")
      await until('控制台知道提词屏关了', async () => (await app.js<string>('console', "document.querySelector('.pmsg').innerText")).includes('打开提词屏'))
      await m.pop()
      await until('说提词屏没开', async () => (await m.problem()) === '提词屏没开，主播看不到，没弹')
      expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('正在写评论回复：商品信息那一行先让开，输入框整个露着；收起回复就回来，滚到底最后一行也没被盖住', async () => {
    requireBuild()
    const app = await start(launchApp, { prompterScreen: { ...mockConfig().prompterScreen, productCard: { seconds: 30, autoOnSwitch: false } } as SessionConfig['prompterScreen'] })
    try {
      const m = cardKit(app)
      await m.begin()
      await m.openPrompter()
      await m.explain(3)
      await app.js('page', "window.__mock.addComment('联调观众甲', '这双鞋偏大还是偏小呀')")
      await until('控制台读到了评论', () => app.js('console', "!!document.querySelector('.comment-activity summary')"))
      await m.click('console', '点开“最近评论”', "document.querySelector('.comment-activity summary')")
      const inRow = (label: string): string => `[...([...document.querySelectorAll('.ca-row')].find((r) => r.innerText.includes('偏大还是偏小'))?.querySelectorAll('button') ?? [])].find((b) => b.innerText.trim() === '${label}')`
      await m.click('console', '点这条的“回复”', inRow('回复'))
      // 紧急的留 1 分钟，下面这一串做完它还在
      await app.js('console', "window.wzkPrompter.messages.send({ text: '语速放慢一点', level: 'urgent' })")
      await m.pop()
      const popped = (): Promise<boolean> => app.js('console', "(document.querySelector('.pmsg-popped')?.offsetHeight ?? 0) > 0")
      await until('提词屏上弹出来了', m.card, 1_000)
      await until('控制台知道弹着，发过的那句也在', () => app.js('console', "!!document.querySelector('.pmsg-popped') && document.querySelector('.pmsg-pop').innerText.includes('语速放慢一点')"))
      expect(await popped()).toBe(false)
      expect(await app.js('console', `(() => { const el = document.querySelector('.ca-form textarea'), r = el.getBoundingClientRect(); return [r.top + 2, r.top + r.height / 2, r.bottom - 2].map((y) => el.contains(document.elementFromPoint(r.x + r.width / 2, y))) })()`)).toEqual([true, true, true])

      // 不挡的时候照样显示：评论折叠起来了，窗口够高
      const summary = "document.querySelector('.comment-activity summary')"
      await m.click('console', '折叠“最近评论”', summary)
      await until('折叠起来就两行都在', popped, 1_000)
      await m.click('console', '再点开“最近评论”', summary)
      await until('又让开', async () => !(await popped()), 1_000)
      const consoleHeight = async (height: number): Promise<void> => {
        await app.run(`
          const wc = h.need('console')
          const view = h.electron.BaseWindow.getAllWindows().flatMap((w) => w.contentView.children).find((v) => v.webContents === wc)
          h.small ??= view.getBounds().height
          view.setBounds({ ...view.getBounds(), height: arg || h.small })
        `, height)
        await until('控制台换了高度', () => app.js('console', `innerHeight ${height ? `=== ${height}` : '<= 640'}`))
      }
      await consoleHeight(806)
      expect(await popped()).toBe(true)
      expect(await app.js('console', "document.querySelector('.ca-form').offsetHeight > 0")).toBe(true)
      // 上面有等你处理的，滚动区会被挤矮：又让开（只看样式，放一块空的顶着）
      await app.js('console', "document.querySelector('.wzk-fixed').insertAdjacentHTML('beforeend', '<div class=\"pending\"></div>')")
      expect(await popped()).toBe(false)
      await app.js('console', "document.querySelector('.wzk-fixed > .pending').remove()")
      await consoleHeight(0)
      expect(await popped()).toBe(false)

      // 提词屏没画出来：小窗口里也要看得到
      await app.run("h.ack = h.electron.ipcMain.listeners('productCard:shown'); h.electron.ipcMain.removeAllListeners('productCard:shown')")
      await m.pop()
      await until('写明没显示出来', async () => (await m.row()).includes('没显示出来') && (await popped()), 6_000)
      await app.run("h.ack.forEach((l) => h.electron.ipcMain.on('productCard:shown', l))")
      await m.pop()
      await until('这次显示出来了，又让开', async () => (await m.row()).includes('剩') && !(await popped()), 6_000)

      await app.js('console', `${inRow('收起')}.click()`)
      await until('不写回复了，商品信息那一行回来', popped)
      expect(await m.row()).toContain('三号测试鞋')
      expect(await app.js('console', `(() => {
        const area = document.querySelector('.wzk-scroll')
        area.scrollTop = area.scrollHeight
        return document.querySelector('.pmsg-pop').getBoundingClientRect().top - area.lastElementChild.getBoundingClientRect().bottom
      })()`)).toBeGreaterThanOrEqual(0)

      // 商品列表只画出前几行、没看到谁在讲解：说没读到，不说没有
      await m.k.switchPage('?variant=real&live=1&static=1&listHeight=420&count=30', { waitRead: false })
      await until('只读到一部分，没有正在讲解的', async () => {
        const s = await m.k.state()
        return s.cartPartial && !s.currentExplain
      })
      await m.pop()
      await until('说还没读到', async () => (await m.problem()) === '还没读到谁在讲解，没弹。在操作台点“读全部商品”，读到再点一次')
      expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })

  it('自动弹：在开播配置里打开、改成 3 秒；换商品弹一次，同一款续弹讲解卡不再弹', async () => {
    requireBuild()
    // 续弹讲解卡要百应原页藏在后面才点，所以先打开直播大屏
    const app = await start((options) => launchWithScreen(options, true), { levels: { F1: 'hint', F2: 'confirm', F3: 'hint' }, keepExplain: { enabled: true, intervalSec: 10 } })
    try {
      const m = cardKit(app)
      await m.k.resume()
      await m.openPrompter()

      await app.js('console', "window.wzk.openWindow('config', 'prompter')")
      const field = `document.querySelector('input[aria-label="商品信息显示几秒"]')`
      await m.click('config', '点“显示几秒”的输入框', field)
      await app.js('config', `${field}.select()`)
      // 藏着的窗口没有系统焦点，点别处不算离开输入框，所以按回车交上来
      await app.run(`
        const wc = h.need('config')
        await wc.insertText('3')
        for (const type of ['keyDown', 'char', 'keyUp']) wc.sendInputEvent({ type, keyCode: type === 'char' ? '\\r' : 'Enter' })
      `)
      await m.click('config', '打开“换商品时自动弹一次”', "[...document.querySelectorAll('label.ui-row-main')].find((l) => l.querySelector('b')?.textContent === '换商品时自动弹一次')?.querySelector('input')")
      await m.click('config', '点“保存”', "[...document.querySelectorAll('button')].find((b) => b.innerText.trim().startsWith('保存'))")
      await until('存下来了', async () => {
        const saved = JSON.parse(readFileSync(join(app.userData, 'session-config.json'), 'utf8')) as SessionConfig
        return JSON.stringify(saved.prompterScreen?.productCard) === '{"seconds":3,"autoOnSwitch":true}'
      })
      await app.js('console', "window.wzk.closeWindow('config')")

      const explainNow = (n: number) => app.js('console', `window.wzk.explainNow(${n})`)
      expect(await explainNow(3)).toMatchObject({ ok: true })
      expect(await until('自己弹出来', m.card)).toContain('三号测试鞋')
      const at = Date.now()
      await until('3 秒后收起来', async () => !(await m.card()), 6_000)
      expect(Date.now() - at).toBeLessThan(4_500)

      // 持续讲解反复点 3 号的“弹出讲解卡”，提词屏不跟着再弹
      await until('续弹了一次讲解卡', async () => (await m.k.state()).keepExplain?.count, 25_000)
      await sleep(2_000)
      expect(await m.card()).toBe('')
      expect(m.cardLogs()).toEqual([['自动弹商品信息：3 号（货号 HAO-三）', 'succeeded']])

      expect(await explainNow(5)).toMatchObject({ ok: true })
      expect(await until('换了商品又弹一次', m.card)).toContain('五号测试鞋')
      await until('5 号也收起来', async () => !(await m.card()), 6_000)
      // 没人点过按钮，自动弹没弹成也要说
      expect(await explainNow(4)).toMatchObject({ ok: true })
      expect(await until('说为什么没弹', m.problem)).toBe('自动弹：产品信息表里没有 4 号这一款，没弹')
      expect(await m.k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
})
