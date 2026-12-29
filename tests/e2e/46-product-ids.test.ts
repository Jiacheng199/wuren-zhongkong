/**
 * 链路 46：操作台和开播配置“商品”页的每个商品附上公司货号和抖店商品 ID（RD-0101）。
 *
 * 产品信息表是编的，只有几款。主窗口缩到最小（960×640），量每一行放不放得下时再拉宽到 1400 看一遍。
 * 1. 普通的假页面：按货号找到 5 号，点“讲解”照样讲得过去，货号不进操作日志。
 * 2. 换成贴近真实的页面，60 个商品，每一行只有行标识（真实百应就是这样，它和抖店商品 ID 是同一个数）：
 *    货号和 ID 看得见，“讲解”没被挤掉；鼠标点一下 ID 就整个选中；按货号、按 ID、按序号都找得到。开播配置里也一样。
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BAIYING_RULES } from '../../src/preload/page/defaultRules'
import { launchWithScreen, sleep, until } from './app'
import { enabled, kit, mockConfig, requireBuild } from './kit'

/** 贴近真实的假页面上 n 号的行标识；普通假页面上 5 号的商品 ID 是 10005 */
const idOf = (n: number): string => '18000000000000' + (10000 + n)
/** 2 号两个颜色两个货号；3 号表里有、货号没填；其余的表里都没有 */
const ROWS = [
  ['货号', 'SKU货号', '商品ID', '鞋面材料'],
  ['HAO-2-黑', 'HAO-2-棕', idOf(2), '牛反绒'],
  [`ID${idOf(3)}`, '', idOf(3), '织物'],
  ['HAO-5', '', '10005', '真丝']
]

describe.skipIf(!enabled)('联调：商品附上货号和商品 ID', { timeout: 120_000 }, () => {
  it('操作台、开播配置都看得到、选得中；操作台按货号和 ID 找得到，照样能讲解', async () => {
    requireBuild()
    const dataRoot = mkdtempSync(join(tmpdir(), 'wzk-e2e-'))
    mkdirSync(join(dataRoot, 'user-data'))
    writeFileSync(join(dataRoot, 'user-data', 'product-catalog.json'), JSON.stringify({ version: 1, source: '联调用.xlsx', updatedAt: Date.now(), rows: ROWS }))
    // 百应页面收在后面，操作台的“讲解”才会去点
    const app = await launchWithScreen({ dataRoot, config: mockConfig({ products: [] }) })
    type Panel = 'console' | 'config'
    const js = <T>(code: string, where: Panel = 'console'): Promise<T> => app.js<T>(where, code)
    /** 滚到看得见的地方、停稳了、没被盖住，再用鼠标点（同链路 44） */
    const click = async (what: string, find: string, where: Panel = 'console'): Promise<void> => {
      const at = await until(what, () => js<{ x: number; y: number } | null>(`(async () => {
        const el = ${find}
        if (!el || el.disabled) return null
        el.scrollIntoView({ block: 'nearest' })
        const at = () => { const r = el.getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)] }
        const before = at()
        await new Promise((done) => setTimeout(done, 100))
        const [x, y] = at()
        if (x !== before[0] || y !== before[1]) return null
        return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null
      })()`, where))
      await app.run('return h.mouseClick(arg.where, arg.x, arg.y)', { where, ...at })
    }
    const opRow = (n: number): string => `[...document.querySelectorAll('.op-row')].find((r) => r.querySelector('.op-idx').innerText.trim() === '${n}')`
    const opText = (n: number): Promise<string> => js(`${opRow(n)}?.innerText ?? ''`)
    const indexes = (): Promise<number[]> => js("[...document.querySelectorAll('.op-row .op-idx')].map((x) => Number(x.innerText))")
    /** 点进查找框，全选后用键盘打字；text 是空的就是清空 */
    const search = async (text: string): Promise<void> => {
      const input = "document.querySelector('.op-search .op-input')"
      await click('点查找框', input)
      // 焦点、全选都隔着一会儿才生效，抢在前面打的字会丢，或者接在旧的后面
      await until('查找框有了输入焦点', () => js(`document.activeElement === ${input}`))
      await app.run(`h.need('console').selectAll()`)
      await until('旧的字全选中了', () => js(`${input}.selectionStart === 0 && ${input}.selectionEnd === ${input}.value.length`))
      await app.run(`const wc = h.need('console'); arg ? wc.insertText(arg) : wc.delete()`, text)
      await until(`查找框里是“${text}”`, () => js(`${input}.value === ${JSON.stringify(text)}`))
    }
    /** 点一下某一行的商品 ID，整个选中；上面的提示条刚好冒出来把这一行顶开、点空了，就再点一次 */
    const selectId = (n: number, row: string, where: Panel = 'console'): Promise<unknown> =>
      until(`${n} 号的商品 ID 整个选中了`, async () => {
        await click(`点 ${n} 号的商品 ID`, `${row}?.querySelector('.pid-num')`, where)
        await sleep(300)
        return (await js('String(getSelection())', where)) === idOf(n)
      })
    /** 改主窗口大小，等控制台跟着变：窗口窄于 1200 时控制台宽 368，不然 420 */
    const resize = async (width: number, height: number): Promise<void> => {
      await app.run(
        `const wc = h.need('console')
         h.electron.BaseWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === wc)).setSize(arg.width, arg.height)`,
        { width, height }
      )
      await until(`窗口变成 ${width}×${height}`, () => js(`innerWidth === ${width < 1200 ? 368 : 420} && innerHeight <= ${height}`))
    }
    /**
     * 宽窄两种窗口里每一行都放得下：ID 一位不少、“讲解”整个在列表里、还是两行字那么高；“一键接管”没被挤出去。
     * 标题独占第一行，价格不和 ID 叠在一起；最窄时价格才放在标题右边。“讲解中”不占标题的地方
     */
    const expectFits = async (digits: number): Promise<void> => {
      for (const [width, height] of [[1400, 900], [960, 640]] as const) {
        await resize(width, height)
        expect(await js(`(() => {
          const box = (el) => el.getBoundingClientRect(), list = document.querySelector('.op-list'), rows = [...list.querySelectorAll('.op-row')], t = box(document.querySelector('button.takeover'))
          const fits = (row) => {
            const main = box(row.querySelector('.op-main')), id = row.querySelector('.pid-num'), btn = box(row.querySelector('.op-btn'))
            const title = box(row.querySelector('.op-title')), price = box(row.querySelector('.op-price')), tag = row.querySelector('.op-tag')
            const titleFits = ${width} < 1200 ? title.right >= price.left - 8 : title.right >= main.right - 0.5 && box(id).right <= price.left
            return titleFits && title.left <= main.left + 0.5 && price.right <= main.right + 0.5 && (!tag || box(tag).right <= main.left) &&
              id.innerText.length === ${digits} && box(id).right <= main.right + 0.5 && btn.left >= main.right && btn.right <= box(list).right && btn.width >= 64 && row.offsetHeight <= 52
          }
          return { rows: rows.length > 0, bad: rows.filter((r) => !fits(r)).map((r) => r.innerText + ' 高 ' + r.offsetHeight), wide: list.scrollWidth > list.clientWidth, takeover: t.height > 0 && t.top >= 0 && t.bottom <= innerHeight && t.right <= innerWidth }
        })()`), `窗口宽 ${width}`).toEqual({ rows: true, bad: [], wide: false, takeover: true })
      }
    }
    try {
      const k = kit(app)
      await app.run(`h.need('console').setBackgroundThrottling(false)`)
      await resize(960, 640)
      await k.switchPage('static=1')
      await k.resume()
      await until('5 号的货号出来了', async () => (await opText(5)).includes('HAO-5'))
      await search('hao-5')
      await until('按货号只剩 5 号', async () => (await indexes()).join() === '5')
      await click('点 5 号的“讲解”', `${opRow(5)}?.querySelector('.op-btn')`)
      await k.waitRecent('讲解 5 号', (r) => r.kind === 'explain' && r.cartIndex === 5 && r.status === 'succeeded', 20_000)
      expect((await k.page()).explaining).toBe(5)
      await until('5 号写着讲解中', async () => /讲解中[^]*再弹一次/.test(await opText(5)))
      await expectFits(5)
      await search('')
      expect(readdirSync(join(app.userData, 'logs')).map((n) => readFileSync(join(app.userData, 'logs', n), 'utf8')).join('')).not.toContain('HAO')

      // 换成真实百应的规则，行标识才读得到（同链路 40）
      await app.run(
        `const wc = h.need('page')
         const send = wc.send.bind(wc)
         wc.send = (name, msg) => { if (name === 'page:setRules') msg.payload = { ...msg.payload, rules: arg }; send(name, msg) }`,
        BAIYING_RULES.rules
      )
      await k.switchPage('?variant=real&live=1&rowKeys=1&static=1&count=60', { waitRead: false })
      await until('60 个商品都读到了', async () => (await k.state()).cart?.length === 60, 20_000)
      // 换了页面软件会先停下
      await k.resume()
      await until('货号出来了', async () => (await opText(2)).includes('HAO-2-黑'))
      expect(await opText(2)).toContain(idOf(2))
      expect(await opText(3)).toMatch(new RegExp(`没读到[^]*${idOf(3)}`))
      expect(await opText(1)).toMatch(new RegExp(`表里没有[^]*${idOf(1)}`))
      await expectFits(idOf(1).length)

      await selectId(1, opRow(1))
      // 界面一秒刷新好几次，选中的不能丢，不然来不及复制
      await sleep(1000)
      expect(await js('String(getSelection())')).toBe(idOf(1))

      await search('HAO-2-棕')
      await until('按另一个颜色的货号也找得到', async () => (await indexes()).join() === '2')
      await search(idOf(57))
      await until('按商品 ID 只剩 57 号', async () => (await indexes()).join() === '57')
      await search('5')
      await until('短数字还是按序号', async () => (await indexes()).join() === '5,50,51,52,53,54,55,56,57,58,59')
      await search('')

      expect(await k.clickFooter('开播配置')).toBe(true)
      await click('打开“商品”页', `document.querySelector('[data-tab="products"]')`, 'config')
      const cells = (n: number): string => `[...document.querySelectorAll('.session-products tbody tr')].find((r) => r.cells[0].innerText.trim() === '${n}')`
      await until('商品页也出来了', () => js(`${cells(2)}?.innerText.includes('HAO-2-黑、HAO-2-棕')`, 'config'))
      expect(await js(`${cells(1)}.innerText`, 'config')).toMatch(new RegExp(`货号 表里没有\\s+ID ${idOf(1)}`))
      await selectId(1, cells(1), 'config')

      expect(await k.problems()).toEqual({ blocked: [], mainErrors: [], uiErrors: [] })
    } finally {
      await app.close()
    }
  })
})
