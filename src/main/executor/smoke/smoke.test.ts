/**
 * 冒烟测试：真的启动 Electron，对着假中控台页面按坐标点击并回读。
 * 默认跳过（要打包、要能开窗口，比较慢）。运行：
 *
 *   npm run test:smoke
 *   npm run test:smoke -- -t '按钮被弹窗遮住|空闲时滚一遍'
 *   npm run test:smoke -- --lastFailed  （上次断言失败；若是启动失败，Vitest 会重跑整份文件）
 *   后续运行会更新 Vitest 缓存，每轮失败的断言另记在 out/smoke/失败用例.jsonl。
 *
 * 加 WZK_SMOKE_SHOW=1 可以把窗口显示出来看着它点。只打开 mock/zhongkong/ 的假页面。
 * 用临时的用户数据目录，网络请求全部拦掉，不碰正式应用的登录状态。
 *
 * 显示缩放：sendInputEvent 的坐标和页面里量到的位置都是“逻辑像素”，和系统显示缩放无关，只和页面缩放有关
 * （这里测了页面缩放 0.8 / 1.25 / 1.5）。在 Windows 上实测时，把系统显示缩放调到 100%、125%、150% 各跑一遍；
 * 也可以加 WZK_SMOKE_SCALE=1.25 强制缩放（macOS 会忽略这个参数）。结果里会打印实际的显示缩放。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { SmokeCase } from './main'

declare module 'vitest' {
  interface TaskMeta {
    smoke?: string[]
  }
}

const enabled = process.env['WZK_SMOKE'] === '1'
const root = resolve(__dirname, '../../../..')

describe.skipIf(!enabled)('冒烟测试：Electron + 假中控台页面，真点真回读', () => {
  let cases = new Map<string, SmokeCase>()
  const startedAt = new Date().toISOString()

  // 一个断言可能依赖同一页上更早的操作。首项是要检查的场景，其余是所需的前置步骤。
  function smoke(scene: string | string[], title: string, check: (item: SmokeCase) => void): void {
    const names = typeof scene === 'string' ? [scene] : scene
    it(title, { meta: { smoke: names } }, ({ onTestFailed }) => {
      onTestFailed(() => appendFileSync(join(root, 'out/smoke/失败用例.jsonl'), JSON.stringify({ startedAt, title, scenes: names }) + '\n'))
      check(get(names[0]!))
    })
  }

  beforeAll(({}, suite) => {
    const selected = new Set<string>()
    function collect(parent: typeof suite): void {
      for (const task of parent.tasks) {
        if (task.mode === 'skip' || task.mode === 'todo') continue
        if (task.type === 'suite') collect(task)
        else {
          if (!task.meta.smoke) throw new Error(`没有指定冒烟场景：${task.name}`)
          for (const name of task.meta.smoke) selected.add(name)
        }
      }
    }
    collect(suite)
    if (!selected.size) return
    const bin = join(root, 'node_modules/.bin/electron-vite')
    execFileSync(bin, ['build', '--config', join(__dirname, 'electron.vite.config.ts')], { cwd: root, stdio: 'pipe' })
    const electron = createRequire(import.meta.url)('electron') as unknown as string
    const dir = mkdtempSync(join(tmpdir(), 'wzk-smoke-'))
    const out = join(dir, 'result.json')
    try {
      const run = spawnSync(electron, [join(root, 'out/smoke/main/index.js')], {
        cwd: root,
        env: { ...process.env, WZK_SMOKE_CASES: JSON.stringify([...selected]), WZK_SMOKE_MOCK: join(root, 'mock/zhongkong/index.html'), WZK_SMOKE_OUT: out, WZK_SMOKE_USERDATA: join(dir, 'user-data'), ELECTRON_RUN_AS_NODE: '' },
        timeout: 330_000,
        encoding: 'utf8'
      })
      const parsed = JSON.parse(readFileSync(out, 'utf8')) as { cases?: SmokeCase[]; error?: string }
      if (parsed.error) throw new Error(`冒烟测试出错：${parsed.error}\n${run.stderr}`)
      const executed = (parsed.cases ?? []).map((c) => c.name)
      expect(executed.slice().sort()).toEqual([...selected].sort())
      console.log(`Electron 实际执行 ${executed.length} 个场景`, executed.length <= 10 ? executed.join('、') : '')
      cases = new Map((parsed.cases ?? []).map((c) => [c.name, c]))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 400_000)

  const get = (name: string): SmokeCase => {
    const c = cases.get(name)
    if (!c) throw new Error(`没有这个用例的结果：${name}`)
    return c
  }

  smoke('正常：讲解 3 号', '讲解：点一次，页面变成讲解中，回读确认；软件的点击不会被当成运营手动点击', (c) => {
    expect(c.result).toEqual({ ok: true, verified: true, detail: '已点击 3 号“讲解”，页面显示讲解中' })
    expect(c.pageClicks).toBe(1)
    expect(c.snapshot.currentExplainCartIndex).toBe(3)
    expect(c.snapshot).toMatchObject({ page: 'liveConsole', loggedIn: true, cartCount: 12, missing: [] })
    expect(c.manualActions).toEqual([])
  })

  smoke(['正常：发福袋', '正常：讲解 3 号'], '发福袋：点一次，页面变成已发放', (c) => {
    expect(c.result).toMatchObject({ ok: true, verified: true })
    expect(c.pageClicks).toBe(2)
    expect(c.snapshot.grants[0]).toEqual({ kind: 'luckyBag', name: '开场福袋', available: false })
    expect(c.manualActions).toEqual([])
  })

  smoke('正常：讲解 12 号（在列表里要滚动才看得到）', '按钮要滚动才看得到：先滚进可视区再点', (c) => {
    expect(c.result).toMatchObject({ ok: true, verified: true })
    expect(c.snapshot.currentExplainCartIndex).toBe(12)
  })

  smoke(['正常：发一张被禁用的券', '正常：讲解 3 号', '正常：发福袋', '正常：讲解 12 号（在列表里要滚动才看得到）', '正常：已中止的动作'], '被禁用的券、已中止的动作：不点', (disabled) => {
    expect(disabled.result).toMatchObject({ ok: false, verified: false })
    expect(disabled.pageClicks).toBe(3)
    const aborted = get('正常：已中止的动作')
    expect(aborted.result).toEqual({ ok: false, verified: false, detail: '已中止（一键接管），没有点击' })
    expect(aborted.pageClicks).toBe(aborted.extra?.['clicksBefore'])
  })

  smoke('正常：运营手动点 2 号讲解', '运营自己点的“讲解”会上报 manualAction', (c) => {
    expect(c.manualActions).toEqual([expect.objectContaining({ kind: 'explain', cartIndex: 2, text: '讲解' })])
    expect(c.snapshot.currentExplainCartIndex).toBe(2)
  })

  smoke(['正常：评论上报和页面探查', '正常：讲解 3 号'], '评论会上报；页面探查能列出按钮和标题', (c) => {
    expect(c.extra?.['comments']).toBeGreaterThanOrEqual(5)
    expect(c.extra?.['buttons']).toEqual(expect.arrayContaining(['讲解×11', '取消讲解×1']))
    expect(c.extra?.['headings']).toEqual(expect.arrayContaining(['直播商品', '福袋', '优惠券', '实时评论']))
  })

  for (const [zoom, cartIndex] of [[1.25, 6], [1.5, 9], [0.8, 6]] as const) {
    smoke(`页面缩放 ${zoom}：讲解 ${cartIndex} 号`, `页面缩放 ${zoom}：点击坐标仍然落在按钮上，也不会被当成手动点击`, (c) => {
      expect(c.extra?.['zoom']).toBeCloseTo(zoom, 2)
      expect(c.result).toMatchObject({ ok: true, verified: true })
      expect(c.pageClicks).toBe(1)
      expect(c.snapshot.currentExplainCartIndex).toBe(cartIndex)
      expect(c.manualActions).toEqual([])
      console.log(`页面缩放 ${zoom}，本机显示缩放 ${String(c.extra?.['displayScale'])}：通过`)
    })
  }

  smoke(['改版：讲解 5 号', '改版：发券'], '改版（样式名和层级都换了）：同一套规则照样能点、能回读', (c) => {
    expect(c.result).toMatchObject({ ok: true, verified: true })
    expect(c.snapshot.currentExplainCartIndex).toBe(5)
    const coupon = get('改版：发券')
    expect(coupon.result).toMatchObject({ ok: true, verified: true })
    expect(coupon.snapshot.grants.find((g) => g.name === '满 99 减 10 券')).toMatchObject({ available: false })
    expect(coupon.manualActions).toEqual([])
  })

  smoke('点击没反应：讲解 2 号', '点击没反应：点了一次，如实报失败、未确认', (c) => {
    expect(c.result).toMatchObject({ ok: false, verified: false })
    expect(c.pageClicks).toBe(1)
    expect(c.snapshot.currentExplainCartIndex).toBeUndefined()
  })

  smoke('点击慢：讲解 4 号', '页面反应慢：等到了，成功', (c) => {
    expect(c.result).toMatchObject({ ok: true, verified: true })
    expect(c.pageClicks).toBe(1)
  })

  smoke('按钮被遮住：讲解 2 号', '按钮被弹窗遮住：不点', (c) => {
    expect(c.result).toMatchObject({ ok: false, verified: false, pageBusy: true })
    expect(c.result?.detail).toContain('2 号商品的“讲解”按钮被页面上的弹窗或浮层挡住了，等了')
    expect(c.pageClicks).toBe(0)
  })

  smoke('改版 + 列表在屏幕外：讲解 8 号', '整个列表在屏幕外：滚过去再点', (c) => {
    expect(c.result).toMatchObject({ ok: true, verified: true })
    expect(c.snapshot.currentExplainCartIndex).toBe(8)
  })

  smoke('按钮改名：讲解 1 号', '按钮改名：missing 里有购物车，不点', (c) => {
    expect(c.result).toMatchObject({ ok: false, verified: false })
    expect(c.snapshot.missing).toEqual(['cart', 'coupon', 'luckyBag'])
    expect(c.pageClicks).toBe(0)
  })

  type Product = { price: number; stock: number; editing: number; saves: number }
  const productOf = (c: SmokeCase, key = 'product'): Product => c.extra?.[key] as Product

  smoke('改价：3 号改成 59.9 元、库存 20', '改价：真实键盘填价格和库存，保存后回读一致；不会被当成运营手动改价', (c) => {
    expect(c.result).toEqual({ ok: true, verified: true, detail: '3 号已改成 59.9 元、库存 20（原来 129 元），页面回读一致' })
    expect(productOf(c)).toEqual({ price: 59.9, stock: 20, editing: 0, saves: 1 })
    expect(c.manualActions).toEqual([])
    expect(c.snapshot.missing).toEqual([])
  })

  smoke(['改价：3 号恢复原价 129 元、库存 106', '改价：3 号改成 59.9 元、库存 20', '改价：12 号只改价格（要滚动才看得到）'], '恢复原价；只改价格不改库存', (back) => {
    expect(back.result).toMatchObject({ ok: true, verified: true })
    expect(productOf(back)).toMatchObject({ price: 129, stock: 106, editing: 0 })
    const priceOnly = get('改价：12 号只改价格（要滚动才看得到）')
    expect(priceOnly.result).toMatchObject({ ok: true, verified: true })
    expect(productOf(priceOnly)).toMatchObject({ price: 88, stock: 43, editing: 0 })
  })

  smoke('改价：改到一半被中止', '改到一半一键接管：立刻停，不保存，之后也不再有任何操作', (c) => {
    expect(c.result).toMatchObject({ ok: false, verified: false })
    expect(c.result?.detail).toContain('已中止（一键接管）')
    expect(productOf(c, 'atAbort')).toMatchObject({ price: 199, stock: 113 })
    // 中止 2.5 秒后和中止当时一模一样：没有保存，窗口状态也没再变
    expect(productOf(c, 'later')).toEqual(productOf(c, 'atAbort'))
  })

  smoke('改价：改版 + 页面缩放 1.25，5 号改成 9.9 元、库存 3', '改版 + 页面缩放 1.25：同一套规则照样能改', (c) => {
    expect(c.result).toMatchObject({ ok: true, verified: true })
    expect(productOf(c)).toMatchObject({ price: 9.9, stock: 3, editing: 0 })
    expect(c.manualActions).toEqual([])
  })

  for (const [name, saves, text] of [
    ['保存没反应', 1, '点了“保存”'],
    ['保存后价格没变', 1, '改价没有生效'],
    ['输入框填不进去', 0, '输入框'],
    ['改版 + 输入框填不进去', 0, '输入框'],
    ['点击没反应', 0, '改价窗口没有出现']
  ] as const) {
    smoke(`改价故障：${name}`, `改价故障：${name} → 报失败，价格库存没动，改价窗口已关`, (c) => {
      expect(c.result).toMatchObject({ ok: false, verified: false })
      expect(c.result?.detail).toContain(text)
      expect(productOf(c)).toEqual({ price: 59, stock: 99, editing: 0, saves })
    })
  }

  smoke('真实结构（没开播）：讲解 3 号、改价 4 号', '真实中控台的规则 + 贴近真实结构的假页面（没开播）：读得出 11 行商品，讲解和改价都如实失败，一次都不点', (c) => {
    expect(c.snapshot).toMatchObject({ page: 'liveConsole', loggedIn: true, cartCount: 11, missing: [] })
    expect(c.extra).toMatchObject({ live: false, indexes: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], third: { cartIndex: 3, price: 129, stock: 106 } })
    expect(c.result).toMatchObject({ ok: false })
    expect((c.extra as { flash: { ok: boolean } }).flash.ok).toBe(false)
    expect(c.pageClicks).toBe(0)
    expect(c.manualActions).toEqual([])
  })

  smoke('真实结构（开播中）：讲解 3 号', '真实中控台的规则 + 开播中的真实结构：讲解点一次并回读确认，重复讲解不再点；评论读得到；改价如实失败', (c) => {
    expect(c.result).toMatchObject({ ok: true, verified: true })
    const extra = c.extra as { again: { ok: boolean; detail: string }; flash: { ok: boolean }; live: boolean; cartCount: number; lastComment: unknown; commentCount: number }
    expect(extra.again.ok).toBe(true)
    expect(extra.again.detail).toContain('没有重复点击')
    expect(extra.flash.ok).toBe(false)
    expect(extra).toMatchObject({ live: true, cartCount: 11, lastComment: { user: '测试观众', text: '5 号还有货吗' } })
    // 假页面自己也会刷评论，所以只看“至少读到了原有的 5 条加这 1 条”
    expect(extra.commentCount).toBeGreaterThanOrEqual(6)
    expect(c.snapshot).toMatchObject({ currentExplainCartIndex: 3, missing: [] })
    expect(c.pageClicks).toBe(1)
    expect(c.manualActions).toEqual([])
  })

  // 注意：滚轮只有测试窗口真的在出画面时才起作用。测试窗口是透明的、不抢焦点，但如果跑的时候它不在当前桌面上
  // （比如前台是一个全屏的应用），这一组会失败，报“滚轮没有反应”——换个时候再跑，或者加 WZK_SMOKE_SHOW=1。
  describe('虚拟列表（30 个商品，只画出露在列表里的几行）：滚轮是主进程发的真实滚轮事件', () => {
    type List = { top: number; drawn: number[]; explaining: number }

    smoke('虚拟列表：讲解 20 号（在下面，没画出来）', '目标在下面（讲解 20 号）：往下滚过去，出现后点击、回读；点完不滚回去', (c) => {
      const extra = c.extra as { atOpen: List; partial: boolean; totalEstimate: number; after: List; scrollSteps: string[] }
      expect(extra.atOpen).toEqual({ top: 0, drawn: [1, 2, 3, 4, 5, 6], explaining: 0 })
      expect(extra).toMatchObject({ partial: true, totalEstimate: 30 })
      expect(c.result).toEqual({ ok: true, verified: true, detail: '已点击 20 号“讲解”，页面显示讲解中' })
      expect(extra.after.explaining).toBe(20)
      expect(extra.after.drawn).toContain(20)
      expect(extra.after.top).toBeGreaterThan(1000)
      // 离得远：按号码估位置直接滚过去，不用一屏一屏滚
      expect(extra.scrollSteps.length).toBeGreaterThan(1)
      expect(extra.scrollSteps.length).toBeLessThanOrEqual(4)
      expect(extra.scrollSteps[0]).toContain('按号码估的位置')
      // “再发一次”：窗口刚露出来时第一下滚轮偶尔会丢，执行器会补发一次
      expect(extra.scrollSteps.slice(0, -1).every((s) => s.includes('往下滚') || s.includes('再发一次'))).toBe(true)
      expect(c.pageClicks).toBe(1)
      expect(c.manualActions).toEqual([])
      expect(c.snapshot.currentExplainCartIndex).toBe(20)
      console.log(`讲解 20 号：${extra.scrollSteps.join('；')}`)
    })

    smoke(['虚拟列表：讲解中的那一行滚出屏幕', '虚拟列表：讲解 20 号（在下面，没画出来）'], '讲解中的那一行滚出屏幕：页面上读不到“讲解中”，上报的仍然是 20 号，并标明没法核实', (c) => {
      const extra = c.extra as { drawn: number[]; pageExplain?: number; reported?: { cartIndex: number; unverifiedSince?: number } }
      expect(extra.drawn).toEqual([1, 2, 3, 4, 5, 6])
      expect(extra.pageExplain).toBeUndefined()
      expect(extra.reported).toMatchObject({ cartIndex: 20, unverifiedSince: expect.any(Number) })
    })

    smoke(['虚拟列表：讲解 2 号（在上面，没画出来）', '虚拟列表：讲解 20 号（在下面，没画出来）'], '目标在上面（讲解 2 号）：往上滚', (c) => {
      const extra = c.extra as { after: List; scrollSteps: string[]; reported?: { cartIndex: number; unverifiedSince?: number } }
      expect(c.result).toEqual({ ok: true, verified: true, detail: '已点击 2 号“讲解”，页面显示讲解中' })
      expect(extra.after.explaining).toBe(2)
      expect(extra.scrollSteps.slice(0, -1).every((s) => s.includes('往上滚') || s.includes('再发一次'))).toBe(true)
      expect(extra.reported).toEqual({ cartIndex: 2, title: expect.any(String) })
      expect(c.pageClicks).toBe(2)
      expect(c.manualActions).toEqual([])
    })

    smoke('虚拟列表：讲解 99 号（没有这个号）', '没有这个号（99 号）：滚到底才下结论，不点', (c) => {
      const extra = c.extra as { clicksBefore: number; after: List; scrollSteps: string[] }
      expect(c.result).toEqual({ ok: false, verified: false, detail: '购物车里没有 99 号商品（列表已经到底，最后是 30 号）' })
      expect(extra.after.drawn).toContain(30)
      expect(c.pageClicks).toBe(extra.clicksBefore)
      expect(c.manualActions).toEqual([])
    })

    smoke('虚拟列表：滚动中途被接管', '滚动中途一键接管：1 秒内停下，之后列表不再动，也不点', (c) => {
      const extra = c.extra as { clicksBefore: number; atAbort: List; later: List; stoppedMs: number; steps: number }
      expect(c.result).toEqual({ ok: false, verified: false, detail: '已中止（一键接管），列表滚到一半停下了，没有点击' })
      expect(extra.stoppedMs).toBeLessThan(1000)
      expect(extra.steps).toBe(2)
      // 接管时已经发出去的两步生效了，之后没有再滚
      expect(extra.later.top).toBe(extra.atAbort.top)
      expect(extra.later.top).toBeLessThanOrEqual(2 * 288)
      expect(extra.later.drawn).not.toContain(30)
      expect(c.pageClicks).toBe(extra.clicksBefore)
    })

    for (const zoom of [1.25, 0.8] as const) {
      smoke(`虚拟列表：页面缩放 ${zoom}`, `页面缩放 ${zoom}：让滚轮滚 96 像素，列表正好动 96 像素`, (c) => {
        const extra = c.extra as { moved: number; hadWheelPoint: boolean; zoom: number; after: List }
        expect(extra.zoom).toBeCloseTo(zoom, 2)
        expect(extra.hadWheelPoint).toBe(true)
        expect(Math.abs(extra.moved - 96)).toBeLessThanOrEqual(1)
        if (zoom === 0.8) {
          expect(c.result).toMatchObject({ ok: true, verified: true })
          expect(extra.after.explaining).toBe(17)
          expect(c.manualActions).toEqual([])
        }
      })
    }

    describe('真实页面的尺寸（1140×908，一行 208，只露出 2 整行，页面本身也能滚）：2026-12-12 用户测“讲解 19 号”失败的那种情况', () => {
      interface Shape {
        diag: { full: number; partial: number; hidden: number; tried: number; wheelHit?: string; covered: number; viewport: { width: number; height: number }; ownScroller: boolean; window?: { y: number; height: number } }
        visibleHeight: number
        rowHeight: number
        hasWheelPoint: boolean
      }
      for (const name of ['', '（滚动时行点不到）', '（每一行的正中间被压住）', '（滚动时行点不到，正中间也被压住）'] as const) {
        smoke(`真实页面的尺寸${name}：讲解 19 号`, `${name}滚过去，点 19 号的“讲解”，回读是 19 号`, (c) => {
          const extra = c.extra as { atOpen: Shape; after: List; afterShape: Shape; scrollSteps: string[]; ms: number }
          // 打开时和真实页面上探查到的一样
          expect(extra.atOpen.diag.viewport).toEqual({ width: 1140, height: 908 })
          expect(extra.atOpen.rowHeight).toBe(208)
          expect(extra.atOpen.hasWheelPoint).toBe(true)
          expect(extra.atOpen.diag.ownScroller).toBe(true)
          if (!name.includes('正中间')) {
            expect(extra.atOpen.diag).toMatchObject({ full: 2, partial: 0, wheelHit: 'row' })
            expect(extra.atOpen.visibleHeight).toBe(416)
          } else {
            // 正中间点不到（按“只看行中心”的老办法一行都看不到）：换个位置照样认得出露着 2 整行、有落点
            expect(extra.atOpen.diag).toMatchObject({ full: 2, partial: 0, wheelHit: 'row' })
            expect(extra.atOpen.diag.covered).toBeGreaterThan(0)
            expect(extra.atOpen.visibleHeight).toBe(416)
          }
          expect(c.result, JSON.stringify(c.result)).toMatchObject({ ok: true, verified: true })
          expect(extra.after.explaining).toBe(19)
          expect(extra.after.drawn).toContain(19)
          expect(extra.scrollSteps.length).toBeGreaterThan(0)
          expect(c.pageClicks).toBe(1)
          // 软件发的滚轮和点击都不算运营手动操作
          expect(c.manualActions).toEqual([])
          expect(extra.ms).toBeLessThan(15_000)
        })
      }

      for (const [name, index] of [['停 3 秒恢复', 4], ['停 3 秒恢复', 7], ['再滚一下才恢复', 12]] as const) {
        smoke(`直播反馈的尺寸（滚动后点不到，${name}）：讲解 ${index} 号`, `滚动后整层点不到（${name}）：等到能点了只点一次，讲到 ${index} 号`, (c) => {
          const extra = c.extra as { after: List; ms: number }
          expect(c.result).toMatchObject({ ok: true, verified: true })
          expect(c.pageClicks).toBe(1)
          expect(extra.after.explaining).toBe(index)
          expect(extra.ms).toBeLessThan(12_000)
        })
      }
      smoke('直播反馈的尺寸（滚动后点不到，一直不恢复）：讲解 7 号', '一直点不到：一下都不点，标明是页面暂时不收点击', (c) => {
        expect(c.result).toMatchObject({ ok: false, verified: false, pageBusy: true })
        expect(c.result?.detail).toContain('页面暂时不收点击')
        expect(c.pageClicks).toBe(0)
        expect((c.extra as { ms: number }).ms).toBeLessThan(13_000)
      })

      for (const index of [4, 14]) {
        smoke(`直播反馈的尺寸（弹窗挡住，2 秒后关掉）：讲解 ${index} 号`, `弹窗 2 秒后关掉：接着点一次，讲到 ${index} 号`, (c) => {
          expect(c.result).toMatchObject({ ok: true, verified: true })
          expect(c.pageClicks).toBe(1)
          expect((c.extra as { after: List }).after.explaining).toBe(index)
        })
      }
      smoke('直播反馈的尺寸（弹窗挡住，一直不关）：讲解 4 号', '弹窗一直不关：不点、不去关弹窗，标明是页面点不了', (c) => {
        const extra = c.extra as { ms: number; overlay: boolean }
        expect(c.result).toMatchObject({ ok: false, verified: false, pageBusy: true })
        expect(c.pageClicks).toBe(0)
        expect(extra.overlay).toBe(true)
        expect(extra.ms).toBeLessThan(10_000)
      })

      smoke('真实页面的尺寸（被弹窗挡住）：讲解 19 号', '被弹窗整个挡住：不滚、不挪页面、不点，失败说明里有诊断数字，没有商品名', (c) => {
        const extra = c.extra as { after: List; pageTopBefore: number; pageTop: number }
        expect(c.result).toMatchObject({ ok: false, verified: false })
        expect(c.result?.detail).toContain('没找到 19 号商品：商品列表被遮住了，没法滚动（已滚 0 步；画出 ')
        expect(c.result?.detail).toMatch(/整行露出 0、露出一部分 0、看不到 \d+；滚轮落点试了 \d+ 个：在屏幕外 0、被挡住 \d+，没有能用的；挡在上面的是 [a-z]+\S* \d+×\d+，\d+ 个字，不是商品列表里的东西/)
        expect(c.result?.detail).toContain('视口 1140×908')
        expect(c.result?.detail).not.toMatch(/小白鞋|测试商品|平台公告/)
        expect(extra.after.top).toBe(0)
        expect(extra.pageTop).toBe(extra.pageTopBefore)
        expect(c.pageClicks).toBe(0)
      })
    })

    describe('后台操作页（窗口透明、不拦鼠标）', () => {
      smoke('后台操作页：帧心跳', '帧心跳：页面一直在报帧，状态从 unknown 变成 ok', (c) => {
        const extra = c.extra as { statuses: string[]; beats: { frames: number; ms: number; visible: boolean }[]; info: { status: string; fps?: number } }
        expect(extra.statuses.at(-1)).toBe('ok')
        expect(extra.beats.length).toBeGreaterThanOrEqual(2)
        expect(extra.beats.some((b) => b.frames > 0)).toBe(true)
        console.log(`帧心跳：${extra.beats.map((b) => `${b.frames} 帧 / ${b.ms} 毫秒`).join('；')}`)
      })

      smoke('后台操作页：2 号在屏幕外，先滚再点', '2 号在屏幕外：先滚动把它挪出来，再点，回读讲解中；软件的滚轮和点击不算运营操作', (c) => {
        const extra = c.extra as { visibleBefore: string; scrollSteps: string[]; after: List }
        expect(extra.visibleBefore).not.toBe('full')
        expect(c.result).toEqual({ ok: true, verified: true, detail: '已点击 2 号“讲解”，页面显示讲解中' })
        expect(extra.scrollSteps.length).toBeGreaterThan(0)
        expect(extra.after.explaining).toBe(2)
        expect(c.manualActions).toEqual([])
      })

      smoke('后台操作页：只读模式运营点“读全部商品”（滚到底才加载）', '只读模式运营点“读全部商品”：滚到底等页面加载下一页，50 个都报给引擎，一下都没点', (c) => {
        const extra = c.extra as { readAll: { status: string; complete: boolean; known: number; total?: number; manual: boolean }; lastCart: number[]; status: { totalConfirmed: boolean; complete: boolean }; statuses: string[]; clicks: number; ms: number }
        expect(extra.readAll, JSON.stringify(extra.readAll)).toMatchObject({ status: 'done', complete: true, known: 50, total: 50, manual: true })
        expect(extra.lastCart).toEqual(Array.from({ length: 50 }, (_, i) => i + 1))
        expect(extra.status).toMatchObject({ totalConfirmed: true, complete: true })
        expect(extra.clicks).toBe(0)
        expect(c.manualActions).toEqual([])
        console.log(`只读模式读全部：${extra.ms} 毫秒；状态 ${extra.statuses.join(' → ')}`)
      })

      smoke('后台操作页：空闲时滚一遍商品列表', '空闲时滚一遍：30 个商品都拼进目录，滚完回到原来的位置，不算运营操作', (c) => {
        const extra = c.extra as { swept: { status: string; steps: number; missing: number[] }; missingBefore: number; rows: number[]; topBefore: number; topAfter: number; ms: number; sweepSteps: string[]; manual: unknown[] }
        expect(extra.missingBefore).toBeGreaterThan(0)
        expect(extra.swept, JSON.stringify([extra.swept, extra.sweepSteps])).toMatchObject({ status: 'done', missing: [] })
        expect(extra.rows).toEqual(Array.from({ length: 30 }, (_, i) => i + 1))
        expect(Math.abs(extra.topAfter - extra.topBefore)).toBeLessThanOrEqual(2)
        expect(extra.manual).toEqual([])
        console.log(`空闲滚一遍：${extra.swept.steps} 步，${extra.ms} 毫秒`)
      })
    })

    if (process.env['WZK_SMOKE_SHOW'] !== '1') {
      smoke('虚拟列表：窗口藏起来时讲解 20 号', '软件窗口藏起来（页面不出画面，滚轮不起作用）：如实失败，不点，也不说“没有这个号”', (c) => {
        expect(c.result?.ok).toBe(false)
        expect(c.result?.detail).toContain('滚轮没有反应')
        expect(c.result?.detail).not.toContain('没有 20 号')
        expect(c.pageClicks).toBe(0)
        expect((c.extra as { after: List }).after.explaining).toBe(0)
      })
    }
  })

  describe('续弹（持续讲解）：只点正在讲解的那一行的“弹出讲解卡”', () => {
    for (const name of ['原版', '改版'] as const) {
      smoke(`续弹（${name}）：4 号`, `假页面${name}：没在讲解不点；讲解之后点“弹出讲解卡”，讲解状态不变，不算手动操作`, (c) => {
        const extra = c.extra as { notOn: { ok: boolean; detail: string }; clicksAfterNotOn: number; explain: { ok: boolean }; pops: number[] }
        expect(extra.notOn).toEqual({ ok: false, verified: false, detail: '4 号现在不在讲解中，没有点“弹出讲解卡”' })
        expect(extra.clicksAfterNotOn).toBe(0)
        expect(extra.explain.ok).toBe(true)
        expect(c.result).toEqual({ ok: true, verified: true, detail: '已点击 4 号“弹出讲解卡”，页面仍显示讲解中' })
        expect(extra.pops).toEqual([4])
        // 一共两次点击：讲解、弹出讲解卡
        expect(c.pageClicks).toBe(2)
        expect(c.snapshot.currentExplainCartIndex).toBe(4)
        expect(c.manualActions).toEqual([])
      })
    }

    smoke('真实结构（开播中）：续弹 3 号', '真实结构（开播中）：点的是 3 号的“弹出讲解卡”，没点到“取消讲解”“下架”；没在讲解的 5 号不点', (c) => {
      const extra = c.extra as { other: { ok: boolean; detail: string }; pops: number[] }
      expect(c.result).toEqual({ ok: true, verified: true, detail: '已点击 3 号“弹出讲解卡”，页面仍显示讲解中' })
      expect(extra.other).toEqual({ ok: false, verified: false, detail: '5 号现在不在讲解中，没有点“弹出讲解卡”' })
      expect(extra.pops).toEqual([3])
      expect(c.pageClicks).toBe(2)
      expect(c.snapshot).toMatchObject({ currentExplainCartIndex: 3, cartCount: 11, missing: [] })
      expect(c.manualActions).toEqual([])
    })

    smoke('真实结构（开播中）：续弹后讲解被关掉', '点完讲解被关掉：回读对不上，返回失败，只点了一次', (c) => {
      expect(c.result).toEqual({ ok: false, verified: false, detail: '点了 3 号的“弹出讲解卡”，但回读时 3 号不在讲解中了' })
      expect((c.extra as { pops: number[] }).pops).toEqual([3])
      expect(c.pageClicks).toBe(2)
    })

    smoke('虚拟列表：续弹 20 号（不在屏幕上）', '虚拟列表、那一行不在屏幕上：滚过去点完再滚回原位；运营刚滚过列表就这次不滚不点', (c) => {
      type List = { top: number; drawn: number[]; explaining: number }
      const extra = c.extra as { afterPop: List; popsAfter: number[]; stepsOfPop: string[]; operatorMoved: List; agoBefore?: number; busy: { ok: boolean; detail: string; skipped?: boolean }; busyMs: number; afterBusy: List; popsAfterBusy: number[] }
      expect(c.result).toEqual({ ok: true, verified: true, detail: '已点击 20 号“弹出讲解卡”，页面仍显示讲解中' })
      expect(extra.popsAfter).toEqual([20])
      // 滚回了顶上
      expect(extra.afterPop).toMatchObject({ top: 0, explaining: 20 })
      expect(extra.stepsOfPop.at(-1)).toBe('列表已经滚回原来的位置')
      expect(extra.stepsOfPop.some((s) => s.includes('往下滚'))).toBe(true)
      // 运营自己滚了 96 像素：页面认出是运营动的（软件自己的滚轮不算）
      expect(extra.operatorMoved.top).toBe(96)
      expect(extra.agoBefore).toBeDefined()
      expect(extra.agoBefore!).toBeLessThan(2000)
      expect(extra.busy).toMatchObject({ ok: false, skipped: true })
      expect(extra.busy.detail).toContain('运营刚动过页面')
      // 等了 3 秒左右就放弃，列表没被软件动过，也没点
      expect(extra.busyMs).toBeGreaterThanOrEqual(2500)
      expect(extra.busyMs).toBeLessThan(6000)
      expect(extra.afterBusy.top).toBe(96)
      expect(extra.popsAfterBusy).toEqual([20])
      expect(c.manualActions).toEqual([])
    })
  })

  describe('回复评论：点回复框、输入、核对、回车、回读', () => {
    const TEXT = '亲，3 号链接有货的，今天下单明天发😀'
    const HOST_HINT = '输入消息，主播可在主播看板上看到，可输入互动提示'
    interface Boxes {
      reply: string | null
      host: string | null
      replies: string[]
      hostMessages: string[]
      mine: string[]
      activeHint: string | null
    }
    const boxesOf = (name: string, key = 'boxes'): Boxes => (get(name).extra as Record<string, Boxes>)[key]!
    /** 不管成没成：主播消息框里没有多出字，也没有给主播发过消息；软件的操作没有被当成运营手动操作 */
    const expectHostUntouched = (name: string, host = ''): void => {
      const b = boxesOf(name)
      expect(b.host).toBe(host)
      expect(b.hostMessages).toEqual([])
      expect(get(name).manualActions).toEqual([])
    }

    for (const name of ['回复评论（原版）：正常发送', '回复评论（改版）：正常发送', '回复评论（真实结构，开播中）：正常发送'] as const) {
      smoke(name, `${name}：中文、标点、表情符号一字不差地发出去，评论列表里读到了`, (c) => {
        expect(c.result).toEqual({ ok: true, verified: true, detail: `已发送评论“${TEXT}”，评论列表里已出现` })
        const b = boxesOf(name)
        expect(b.replies).toEqual([TEXT])
        expect(b.mine).toEqual([TEXT])
        expect(b.reply).toBe('')
        // 页面只收到一次点击（点回复框），没有点“发送”按钮
        expect(c.pageClicks).toBe(0)
        expectHostUntouched(name)
      })
    }

    smoke('回复评论：回复框里已经有字', '回复框里已经有字：不动它，不发', ({ name }) => {
      expect(get(name).result).toEqual({ ok: false, verified: false, detail: '回复框里有内容（可能是运营打了一半的字），没有动它，也没有发' })
      expect(boxesOf(name)).toMatchObject({ reply: '亲 这个', replies: [], mine: [] })
      expectHostUntouched(name)
    })

    smoke('回复评论：回复框限 5 个字（内容对不上）', '输入的内容被页面截短：不按回车，把软件输入的字删掉', ({ name }) => {
      const c = get(name)
      expect(c.result).toMatchObject({ ok: false, verified: false })
      expect(c.result!.detail).toContain('回复框里的内容和要发的不一样')
      expect(c.result!.detail).toContain('框里是“亲，3 号”（5 个字），没有按回车。已把没发出去的字从回复框里删掉')
      expect(boxesOf(name)).toMatchObject({ reply: '', replies: [], mine: [] })
      expectHostUntouched(name)
    })

    smoke('回复评论：回车没反应', '回车没反应：报失败，把没发出去的字删掉', ({ name }) => {
      expect(get(name).result).toEqual({ ok: false, verified: false, pressed: true, detail: '按了回车，但 5 秒内回复框没有清空，评论可能没有发出去，请到百应评论区看一眼。已把没发出去的字从回复框里删掉' })
      expect(boxesOf(name)).toMatchObject({ reply: '', replies: [], mine: [] })
      expectHostUntouched(name)
    })

    smoke('回复评论：发了但评论列表里没有', '发了但评论列表里读不到：如实说“做了但没确认”', ({ name }) => {
      const c = get(name)
      expect(c.result).toMatchObject({ ok: true, verified: false })
      expect(c.result!.detail).toContain('5 秒内评论列表里没有读到')
      expect(boxesOf(name)).toMatchObject({ reply: '', replies: [TEXT], mine: [] })
      expectHostUntouched(name)
    })

    smoke('回复评论：焦点被主播消息框抢走', '输入焦点被主播消息框抢走：不输入，主播消息框里一个字都没有', ({ name }) => {
      const c = get(name)
      expect(c.result).toMatchObject({ ok: false, verified: false })
      expect(c.result!.detail).toContain('点了回复框，但输入焦点没有落在它上面（焦点在“输入消息，主播可在主播看板上看到，可输入…”上），没有输入')
      expect(boxesOf(name)).toMatchObject({ reply: '', replies: [], mine: [], activeHint: HOST_HINT })
      expectHostUntouched(name)
    })

    smoke('回复评论：输入之后焦点被主播消息框抢走', '输入之后焦点才被主播消息框抢走：不按回车，主播消息框里一个字都没有，说明里写明回复框里留着字', ({ name }) => {
      const c = get(name)
      expect(c.result).toMatchObject({ ok: false, verified: false })
      expect(c.result!.detail).toContain('没有按回车')
      expect(c.result!.detail).toContain('请手动删掉')
      expect(boxesOf(name)).toMatchObject({ replies: [], mine: [], activeHint: HOST_HINT })
      expectHostUntouched(name)
    })

    smoke('回复评论：页面只认 keypress 的回车', '页面只认 keypress 的回车：也发得出去', ({ name }) => {
      expect(get(name).result).toMatchObject({ ok: true, verified: true })
      expect(boxesOf(name)).toMatchObject({ reply: '', replies: [TEXT], mine: [TEXT] })
      expectHostUntouched(name)
    })

    smoke('回复评论：评论 1.5 秒后才出现', '评论过 1.5 秒才出现在列表里：等到了算成功', ({ name }) => {
      expect(get(name).result).toMatchObject({ ok: true, verified: true })
      expect(boxesOf(name).mine).toEqual([TEXT])
    })

    smoke('回复评论：回复框被遮住', '回复框被弹窗遮住：不点、不发', ({ name }) => {
      expect(get(name).result).toEqual({ ok: false, verified: false, pageBusy: true, detail: expect.stringMatching(/^评论回复框被页面上的弹窗或浮层挡住了，没有发（挡着的是 .+ \d+×\d+，\d+ 个字）。请先在百应页面上把它关掉$/) })
      expect(boxesOf(name)).toMatchObject({ reply: '', replies: [] })
      expectHostUntouched(name)
    })

    smoke('回复评论：主播消息框里有运营写的字', '主播消息框里有运营写的字：评论照常发，那些字原样不动', ({ name }) => {
      expect(get(name).result).toMatchObject({ ok: true, verified: true })
      expect(boxesOf(name)).toMatchObject({ replies: ['今天下单明天发'], mine: ['今天下单明天发'] })
      expectHostUntouched(name, '提醒主播讲 3 号')
    })

    smoke('回复评论：页面缩放 1.25', '页面缩放 1.25：点得中回复框', ({ name }) => {
      expect((get(name).extra as { zoom: number }).zoom).toBeCloseTo(1.25, 2)
      expect(get(name).result).toMatchObject({ ok: true, verified: true })
      expect(boxesOf(name).replies).toEqual(['缩放之后也能发'])
      expectHostUntouched(name)
    })

    smoke('回复评论：输入之后被接管', '输入之后一键接管：不按回车，字留在框里，之后页面不再有任何变化', ({ name }) => {
      expect(get(name).result).toEqual({ ok: false, verified: false, detail: `已中止（一键接管）：回复框里留着没发出去的“${TEXT}”，没有按回车，请手动删掉或自己发出去` })
      expect(boxesOf(name, 'atAbort')).toMatchObject({ reply: TEXT, replies: [], host: '' })
      expect(boxesOf(name, 'later')).toMatchObject({ reply: TEXT, replies: [], host: '', hostMessages: [] })
      expect(get(name).manualActions).toEqual([])
    })

    smoke('回复评论：输入之后运营按了键盘', '输入之后运营按了键盘：不按回车，也不再碰回复框', ({ name }) => {
      const c = get(name)
      expect(c.result).toMatchObject({ ok: false, verified: false })
      expect(c.result!.detail).toContain('输入之后运营动了页面，没有按回车')
      // 框里是软件输入的字加上运营按的那个 a：软件没有删，也没有发
      expect(boxesOf(name)).toMatchObject({ reply: `${TEXT}a`, replies: [], mine: [], host: '', hostMessages: [] })
    })

    smoke('回复评论：运营自己发了一条', '运营自己发一条评论：算运营的手动操作（不带评论内容），不算软件的', ({ name }) => {
      const c = get(name)
      expect(boxesOf(name)).toMatchObject({ reply: '', replies: ['运营自己发的'], mine: ['运营自己发的'] })
      expect(c.manualActions.map((m) => [m.kind, m.text])).toEqual([['replyComment', '回车']])
      // 运营按了一下鼠标、按了一下回车
      expect((c.extra as { operatorInputCount: number }).operatorInputCount).toBe(2)
    })

    smoke(['回复评论（真实结构，没开播）：没有回复框', '回复评论（真实结构，开播中）：主播消息框认得出来'], '真实中控台的规则：没开播时没有回复框，不往主播消息框里填；开播中主播消息框认得出来', ({ name }) => {
      expect(get(name).result).toEqual({ ok: false, verified: false, detail: '页面上找不到评论回复框（可能还没开播，或者页面改版了），没有发' })
      expect(boxesOf(name)).toMatchObject({ reply: null, host: '', hostMessages: [], replies: [] })
      expect(get(name).pageClicks).toBe(0)
      expect(get('回复评论（真实结构，开播中）：主播消息框认得出来').extra).toEqual({ found: true, count: 1, placeholder: HOST_HINT })
    })
  })

  smoke('登录失效：讲解 1 号', '登录失效：读出 login，不点', (c) => {
    expect(c.snapshot).toMatchObject({ page: 'login', loggedIn: false })
    expect(c.result?.detail).toContain('登录已失效')
  })
})
