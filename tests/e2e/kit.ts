/**
 * 联调测试里反复用到的动作：像运营一样点控制台的按钮、像运营一样用鼠标点假页面、读状态。
 * 控制台上的操作都是点真的按钮（不绕过界面直接调引擎），这样界面 → IPC → 引擎 → 执行器 → 页面整条线都走到。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ActionRecord, EngineState, SessionConfig } from '@shared/types'
import { DEFAULT_LIMITS, DEFAULT_VOICE } from '@shared/types'
import { DEFAULT_PROMPTER_PRODUCT_RANK } from '@shared/productMetrics'
import { outDir, sleep, until, type App } from './app'

/** 默认跳过；WZK_E2E=1 打开（用 tests/e2e/vitest.config.ts 跑，它会先构建） */
export const enabled = process.env['WZK_E2E'] === '1'

export function requireBuild(): void {
  if (!existsSync(join(outDir, 'main', 'index.js'))) throw new Error('没有找到 out-e2e/ 的构建产物。请用：cross-env WZK_E2E=1 vitest run --config tests/e2e/vitest.config.ts')
}

/** 和假中控台页面（mock/zhongkong/index.html）对得上的 12 个商品。价格上下限 = 原价的 50%–120% */
const MOCK_TITLES = ['透气百搭小白鞋 女款 2026 春季新款', '法式碎花连衣裙 收腰显瘦', '冰丝防晒衣 UPF50+ 轻薄透气', '大容量帆布包 通勤单肩', '渔夫遮阳帽 可折叠', '纯棉短袖 T 恤 三件装', '高腰直筒牛仔裤 九分', '真丝小方巾 多花色可选', '轻便折叠晴雨伞 黑胶防晒', '运动休闲短袜 十双装', '复古金属框太阳镜', '保温杯 500ml 不锈钢内胆']
const MOCK_PRICES = [99, 199, 129, 59, 39, 89, 159, 49, 69, 29.9, 79, 119]

export function mockConfig(patch: Partial<SessionConfig> = {}): SessionConfig {
  return {
    products: MOCK_TITLES.map((title, i) => ({
      id: String(10001 + i),
      cartIndex: i + 1,
      title,
      aliases: [],
      price: MOCK_PRICES[i]!,
      stock: 120 - i * 7,
      priceMin: Math.round(MOCK_PRICES[i]! * 0.5),
      priceMax: Math.round(MOCK_PRICES[i]! * 1.2)
    })),
    voice: { explainVerbs: [...DEFAULT_VOICE.explainVerbs], stopWords: [...DEFAULT_VOICE.stopWords] },
    timeline: [],
    levels: { F1: 'hint', F2: 'hint', F3: 'hint' },
    limits: { ...DEFAULT_LIMITS },
    // 历史 E2E 用例默认自行管理大屏标签（或断言未连接初始态），RD-0082 专项用例会显式验证默认 autoConnect: true
    prompterProductRank: { ...DEFAULT_PROMPTER_PRODUCT_RANK, autoConnect: false },
    ...patch
  }
}

export interface MockProduct {
  index: number
  id: string
  title: string
  price: number
  stock: number
}
export interface MockState {
  explaining: number
  clicks: number
  saves: number
  editing: number
  cart: MockProduct[]
  bags: Array<{ name: string; status: string }>
  coupons: Array<{ name: string; status: string }>
}

// 需要模拟用户连续滚动时，让 Electron 正常绘制，保持测试窗口透明、穿透且不抢焦点。
export function renderWorkPage(app: App) {
  return app.run(`
    const page = h.need('page')
    const host = h.electron.BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === page))
    host.setOpacity(0)
    host.setIgnoreMouseEvents(true)
    host.showInactive()
  `)
}

export function kit(app: App) {
  const state = (): Promise<EngineState> => app.js<EngineState>('console', 'window.wzk.getState()')
  /** 假页面自己记的状态：收到几次点击、谁在讲解、价格…… */
  const page = (): Promise<MockState> => app.js<MockState>('page', 'JSON.parse(JSON.stringify(window.__mock.state))')
  const consoleText = (): Promise<string> => app.js<string>('console', 'document.body.innerText')
  const prompterText = (): Promise<string> => app.js<string>('prompter', 'document.body.innerText')
  /** 软件启动了多少秒（语音回放脚本的时间从启动算起） */
  const uptime = (): Promise<number> => app.run<number>('return process.uptime()')
  const untilUptime = async (sec: number): Promise<void> => {
    const now = await uptime()
    if (now < sec) await sleep((sec - now) * 1000)
  }

  /** 点控制台里的一个按钮；找不到返回 false */
  const clickConsole = (selector: string): Promise<boolean> =>
    app.js<boolean>('console', `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true })()`)

  /** 点控制台底部的入口按钮（按按钮上的文字找）：开播自检、开播配置、提词屏 */
  const clickFooter = (label: string): Promise<boolean> =>
    app.js<boolean>('console', `(() => { const el = [...document.querySelectorAll('footer.wzk-footer button')].find((b) => b.textContent.includes(${JSON.stringify(label)})); if (!el) return false; el.click(); return true })()`)

  /** 运营点“恢复”：要点两下（第二下和第一下隔 0.3 秒以上、3 秒以内） */
  async function resume(): Promise<void> {
    await until('控制台出现“恢复”按钮', () => clickConsole('button.resume'))
    await sleep(500)
    await clickConsole('button.resume')
    await until('引擎变成运行中', async () => (await state()).mode === 'running')
  }

  /** 等到“等你处理”里出现符合条件的动作 */
  const waitPending = (what: string, match: (r: ActionRecord) => boolean, timeoutMs = 15_000): Promise<ActionRecord> =>
    until(`待确认：${what}`, async () => (await state()).pending.find(match), timeoutMs)
  /** 等到“最近操作”里某个动作到了最终状态 */
  const waitRecent = (what: string, match: (r: ActionRecord) => boolean, timeoutMs = 15_000): Promise<ActionRecord> =>
    until(`最近操作：${what}`, async () => (await state()).recent.find(match), timeoutMs).then((r) => {
      // 断言只会说“不是 succeeded”，偶发失败时要靠这一行看原因
      if (r.status === 'failed') console.log(`动作失败（${what}）：${r.detail ?? ''}`)
      return r
    })

  /** 在控制台里点某一条待确认动作的“确认”按钮（按那张卡片上的文字找） */
  async function confirm(record: ActionRecord): Promise<void> {
    const ok = await until(`控制台上出现「${record.summary}」的确认按钮`, () =>
      app.js<boolean>(
        'console',
        `(() => { const card = [...document.querySelectorAll('.pcard')].find((c) => c.innerText.includes(${JSON.stringify(record.summary)})); const btn = card && card.querySelector('.btn-confirm'); if (!btn) return false; btn.click(); return true })()`
      )
    )
    if (!ok) throw new Error('没点到确认按钮')
  }

  /**
   * 等“这一刻之后”说出来的某个号码的讲解口令，返回它的最终记录；进了待确认就点确认。
   * 配合循环说的回放脚本用：被挡掉的（上一句同号码的还没作废）和没来得及确认就作废的不算，接着等下一轮。
   */
  async function sayAndConfirm(cartIndex: number, after: number): Promise<ActionRecord> {
    // 等不到时把这段时间里这个号的全部记录带进报错，免得偶发失败时只看到“没等到”
    const explainWhy = async (error: unknown): Promise<never> => {
      const s = await state().catch(() => undefined)
      const seen = s ? [...s.pending, ...s.recent].filter((r) => r.kind === 'explain' && r.cartIndex === cartIndex).map((r) => ({ 距起点毫秒: r.createdAt - start, 状态: r.status, 说明: r.detail })) : '读不到引擎状态'
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n引擎：${s ? `${s.mode}，开播时间${s.liveStartedAt ? '有' : '没有'}` : '?'}\n${cartIndex} 号的记录：${JSON.stringify(seen)}`)
    }
    const start = after
    for (let round = 0; round < 6; round++) {
      const first = await until(
        `听到“讲解 ${cartIndex} 号”`,
        async () => {
          const s = await state()
          return [...s.pending, ...s.recent]
            .filter((r) => r.kind === 'explain' && r.cartIndex === cartIndex && r.createdAt > after && r.status !== 'blocked' && r.status !== 'expired')
            .sort((x, y) => x.createdAt - y.createdAt)[0]
        },
        40_000
      ).catch(explainWhy)
      if (first.status !== 'pendingConfirm') {
        if (first.status === 'executing') return waitRecent(`讲解 ${cartIndex} 号的结果`, (r) => r.id === first.id && r.status !== 'executing', 30_000)
        return first
      }
      // 点确认；点到之前它要是作废了，就不再点，等下一轮
      const done = await until(
        `讲解 ${cartIndex} 号确认后的结果`,
        async () => {
          const s = await state()
          if (s.pending.some((r) => r.id === first.id && r.status === 'pendingConfirm')) {
            await app.js(
              'console',
              `(() => { const card = [...document.querySelectorAll('.pcard')].find((c) => c.innerText.includes(${JSON.stringify(first.summary)})); const btn = card && card.querySelector('.btn-confirm'); if (btn) btn.click() })()`
            )
            return undefined
          }
          return s.recent.find((r) => r.id === first.id && r.status !== 'executing' && r.status !== 'pendingConfirm')
        },
        30_000
      ).catch(explainWhy)
      if (done.status !== 'expired') return done
      after = done.createdAt
    }
    throw new Error(`“讲解 ${cartIndex} 号”连着 6 轮都没来得及确认`)
  }

  const takeover = async (): Promise<void> => {
    if (!(await clickConsole('button.takeover'))) throw new Error('控制台上没有“一键接管”按钮')
  }

  /** 像运营一样，用鼠标在假页面上点某个商品的“讲解”（不经过软件的点击通道） */
  async function operatorClicksExplain(cartIndex: number): Promise<void> {
    const at = await app.js<{ x: number; y: number } | null>(
      'page',
      `(() => {
        const row = [...document.querySelectorAll('.rw_k2j')].find((r) => r.querySelector('.ix_p0').textContent.trim() === '${cartIndex}')
        if (!row) return null
        row.scrollIntoView({ block: 'center' })
        const btn = [...row.querySelectorAll('button')].find((b) => b.textContent.trim() === '讲解')
        if (!btn) return null
        const r = btn.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`
    )
    if (!at) throw new Error(`假页面上没找到 ${cartIndex} 号的“讲解”按钮`)
    await sleep(150)
    await app.run('return h.mouseClick("page", arg.x, arg.y)', at)
  }

  /**
   * 把假页面切到某个测试开关（改版、点击没反应、登录失效……），等软件确实读到了新页面再返回。
   * 不靠固定的等待时间：往新页面的“在线人数”里写一个别处不会出现的数，等引擎的状态里读到它，
   * 说明新页面里的读取脚本已经拿到规则并且在往主进程报页面状态了。
   * 登录失效的页面上没有在线人数，传 { waitRead: false }，由调用的地方自己等“登录失效”告警。
   */
  let marker = 500_000
  async function switchPage(search: string, options: { waitRead?: boolean } = {}): Promise<void> {
    await app.run(
      `const wc = h.need('page')
       const file = decodeURI(new URL(wc.getURL()).pathname)
       await wc.loadFile(process.platform === 'win32' ? file.replace(/^\\//, '') : file, { search: arg })`,
      search
    )
    if (options.waitRead === false) return
    marker += 10_000
    const mark = marker
    await until(
      `软件读到切换后的假页面（${search || '正常'}）`,
      async () => {
        // 假页面的在线人数自己会小幅跳动，所以每次检查都重新写一遍，并且允许差一点
        await app.js('page', `window.__mock && window.__mock.setOnline(${mark})`)
        const online = (await state()).onlineCount
        return typeof online === 'number' && Math.abs(online - mark) < 2_000
      },
      30_000
    )
  }

  /**
   * 把假页面的“已开播时长”拨到 sec 秒，等软件认了这个开播时间（差 5 秒以内）再返回。
   * 假页面一加载就显示“已开播 12 分 34 秒”；用到时间轴的用例由测试自己拨，不赌“启动加恢复要多少秒”。
   */
  async function setLiveElapsed(sec: number): Promise<void> {
    await until(
      `软件读到开播时长 ${sec} 秒`,
      async () => {
        const want = await app.js<number>('page', `(() => { const m = window.__mock; if (!m.__e2eElapsed || m.__e2eElapsed.sec !== ${sec}) { m.state.startedAt = Date.now() - ${sec} * 1000; m.__e2eElapsed = { sec: ${sec} } } return m.state.startedAt })()`)
        const got = (await state()).liveStartedAt
        return got !== undefined && Math.abs(got - want) < 5000
      },
      30_000
    )
  }

  /**
   * 在假页面上装一个记录器：记下页面收到的每一次鼠标按下和键盘按下的时间（不管是软件发的还是人点的）。
   * 页面重新加载后要重新装。
   */
  const recordInput = (): Promise<unknown> =>
    app.js('page', `(() => { if (window.__inputs) return; window.__inputs = []; for (const type of ['mousedown', 'keydown']) window.addEventListener(type, () => window.__inputs.push({ type, at: Date.now() }), true) })()`)
  const inputs = (): Promise<Array<{ type: string; at: number }>> => app.js('page', 'window.__inputs || []')

  /** 软件有没有往外发请求、主进程和界面有没有报错 */
  const problems = (): Promise<{ blocked: string[]; mainErrors: string[]; uiErrors: string[] }> => app.run('return { blocked: h.blocked, mainErrors: h.mainErrors, uiErrors: h.uiErrors }')

  return { state, page, consoleText, prompterText, uptime, untilUptime, clickConsole, clickFooter, resume, waitPending, waitRecent, confirm, takeover, operatorClicksExplain, switchPage, setLiveElapsed, sayAndConfirm, problems, recordInput, inputs }
}

/** 语音回放脚本：从第 start 秒起每 gap 秒说一句，texts 轮着说，一共 count 句（说到测试结束为止，不对时间点） */
export function cycleScript(texts: string[], gap: number, count = 400, start = 3): string {
  const lines: string[] = []
  for (let i = 0; i < count; i++) {
    const at = start + i * gap
    lines.push(`${String(Math.floor(at / 60)).padStart(2, '0')}:${(at % 60).toFixed(1).padStart(4, '0')} ${texts[i % texts.length]}`)
  }
  return lines.join('\n')
}
