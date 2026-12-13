/**
 * 空闲时慢慢把商品列表滚一遍，让操作台上的商品列表尽量全（后台操作页）。
 *
 * 为什么：真实中控台的商品列表是虚拟列表，一屏只画出几行。页面收在后台时运营不会去滚它，
 * 只靠“页面自己报上来的快照”，操作台上永远只有屏幕附近的那几行。
 *
 * 规矩（任何一条不满足就不滚；滚到一半不满足了就立刻停，不滚回去）：
 * - isAllowed() 为真。由集成会话组合：页面收在后台（没调出、运营不在看）、没暂停（一键接管后不再有任何自动操作）、
 *   帧心跳正常（页面不刷新时滚不动）。页面嵌在主窗口里（运营一直看得见）时不要打开；
 * - 执行器没在干活（isBusy）；动作结束后 idleAfterActionMs（默认 15 秒）内也不滚，免得刚滚到的商品又被滚走；
 * - 运营 quietMs（默认 5 秒）内没动过页面；
 * - 是虚拟列表（快照里只有一部分）。整份列表都画出来的页面不用滚。
 * 什么时候滚一遍：列表还缺序号（目录里 1 到估计总数之间有没见过的），或者上次滚完已经 refreshEveryMs（默认 5 分钟）。
 * 滚完没补齐（总数估得不准、页面没画出来），隔 retryMs（默认 1 分钟）再试。
 *
 * 怎么滚：和执行器一样由主进程按坐标发真实的滚轮事件（bridge.scrollAt，软件发的滚轮页面不会当成运营在滚）。
 * 先滚到最上面，再一屏一屏往下（每一步让上一屏最后画出来的那一行到列表露出范围的顶上，保证不跳过），每步读一份快照交给目录，
 * 两步之间隔 stepGapMs（默认 1.2 秒）。滚到底后滚回原来的位置。滚动不是点击，“两次点击间隔 ≥ 1 秒”管不到它，但也不着急。
 *
 * 执行器要干活时：installPageAdapter 会在执行前调 pause()，等这边停稳（最多一步的时间）再执行。
 */
import type { CartView, PageSnapshotEx } from '../../preload/page/protocol'
import type { CartCatalog } from './cartCatalog'

export interface CartSweepBridge {
  cartView(options?: { passive?: boolean }): Promise<CartView>
  scrollAt(point: { x: number; y: number }, deltaY: number, signal?: AbortSignal): Promise<void>
  getSnapshot(): Promise<PageSnapshotEx>
}

export interface CartSweepOptions {
  bridge: CartSweepBridge
  catalog: Pick<CartCatalog, 'missing' | 'partial'>
  /** 读到的快照交给接线（connection.ingest），和页面自己报上来的一样拼进商品列表 */
  ingest(snapshot: PageSnapshotEx): void
  /** 现在能不能动页面（见文件开头） */
  isAllowed(): boolean
  /** 执行器在不在干活 */
  isBusy(): boolean
  quietMs?: number
  stepGapMs?: number
  checkEveryMs?: number
  refreshEveryMs?: number
  retryMs?: number
  idleAfterActionMs?: number
  maxSteps?: number
  settlePollMs?: number
  settleTimeoutMs?: number
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  setInterval?: (fn: () => void, ms: number) => unknown
  clearInterval?: (handle: unknown) => void
  /** 每一步的记录（开发版控制台 / 日志） */
  onStep?: (detail: string) => void
}

export type SweepStatus = 'done' | 'stopped' | 'skipped'

export interface SweepResult {
  status: SweepStatus
  /** 滚了几步（不算滚回去） */
  steps: number
  /** skipped / stopped 的原因 */
  reason?: string
  /** 滚完还缺的序号 */
  missing: number[]
}

export interface CartSweeper {
  /** 开始定时看要不要滚一遍 */
  start(): void
  /** 停止定时；正在滚的立刻停 */
  stop(): void
  /** 正在滚的立刻停，并等它停稳（执行器干活前调） */
  pause(): Promise<void>
  /** 执行器刚干完活（之后 idleAfterActionMs 内不滚） */
  noteAction(): void
  /** 马上滚一遍（不管定时、不管多久前滚过；其余规矩照旧） */
  sweepNow(): Promise<SweepResult>
  isSweeping(): boolean
  /** 上一次滚的结果 */
  lastResult(): SweepResult | undefined
}

export const SWEEP_DEFAULTS = { quietMs: 5000, stepGapMs: 1200, checkEveryMs: 10_000, refreshEveryMs: 5 * 60_000, retryMs: 60_000, idleAfterActionMs: 15_000, maxSteps: 80, settlePollMs: 100, settleTimeoutMs: 1000 }
/** 一步最多滚这么多像素 */
const MAX_STEP_PX = 3000

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

class Stop extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}

export function createCartSweeper(options: CartSweepOptions): CartSweeper {
  const o = { ...SWEEP_DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) } as typeof SWEEP_DEFAULTS & CartSweepOptions
  const { bridge } = options
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? defaultSleep
  const setTimer = options.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms))
  const clearTimer = options.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>))

  let ticker: unknown
  let running: { controller: AbortController; done: Promise<SweepResult>; guard: unknown } | undefined
  let lastDoneAt: number | undefined
  let lastAttemptAt: number | undefined
  let lastActionAt: number | undefined
  let last: SweepResult | undefined

  /** 现在为什么不能滚（能滚是 undefined） */
  const blocker = (): string | undefined => {
    if (!options.isAllowed()) return '现在不能动页面（页面调出来了、已暂停或者页面没在刷新）'
    if (options.isBusy()) return '执行器正在干活'
    if (lastActionAt !== undefined && now() - lastActionAt < o.idleAfterActionMs) return '刚执行完动作'
    return undefined
  }

  const signature = (v: CartView): string => `${v.rows.map((r) => r.cartIndex).join(',')}|${Math.round(v.scrollTop ?? -1)}`

  async function run(signal: AbortSignal): Promise<SweepResult> {
    let steps = 0
    const check = (): void => {
      if (signal.aborted) throw new Stop('被叫停了（要执行动作，或者不能再动页面）')
      const why = blocker()
      if (why) throw new Stop(why)
    }
    const quiet = (v: CartView): void => {
      if (v.operatorInputAgoMs !== undefined && v.operatorInputAgoMs < o.quietMs) throw new Stop('运营刚动过页面')
    }
    /** 发一下滚轮，等页面稳定，读一份快照交给目录。返回滚完的视野、列表动了没有 */
    const wheel = async (view: CartView, delta: number): Promise<{ view: CartView; moved: boolean }> => {
      check()
      quiet(view)
      if (!view.wheelPoint) throw new Stop('找不到能发滚轮的位置（商品列表被挡住了或者不在屏幕里）')
      const before = signature(view)
      await bridge.scrollAt(view.wheelPoint, delta, signal)
      let current = view
      let lastSig = ''
      const deadline = now() + o.settleTimeoutMs
      for (;;) {
        await sleep(o.settlePollMs, signal)
        check()
        current = await bridge.cartView({ passive: true })
        const sig = signature(current)
        if (sig !== before && sig === lastSig) break
        lastSig = sig
        if (now() >= deadline) break
      }
      options.ingest(await bridge.getSnapshot())
      return { view: current, moved: signature(current) !== before }
    }

    try {
      check()
      if (options.catalog.partial() !== true) return { status: 'skipped', steps, reason: '不是虚拟列表，整份列表都在页面上', missing: options.catalog.missing() }
      let view = await bridge.cartView({ passive: true })
      if (view.rows.length === 0) return { status: 'skipped', steps, reason: '读不到商品列表', missing: options.catalog.missing() }
      quiet(view)
      if (!view.wheelPoint) return { status: 'skipped', steps, reason: '找不到能发滚轮的位置（商品列表被挡住了或者不在屏幕里）', missing: options.catalog.missing() }
      const originalTop = view.scrollTop
      options.ingest(await bridge.getSnapshot())

      // 先滚到最上面
      while (view.atStart !== true && steps < o.maxSteps) {
        const delta = -Math.min(MAX_STEP_PX, view.scrollTop !== undefined && view.scrollTop > 0 ? view.scrollTop + 50 : MAX_STEP_PX)
        const r = await wheel(view, delta)
        steps++
        view = r.view
        if (!r.moved) break
        await sleep(o.stepGapMs, signal)
      }
      // 再一屏一屏往下
      let stuck = 0
      while (view.atEnd !== true && steps < o.maxSteps) {
        const drawn = [...view.rows].sort((a, b) => a.cartIndex - b.cartIndex)
        const lastRow = drawn[drawn.length - 1]
        const top = view.diag?.window?.y ?? view.rows.find((r) => r.visible !== 'none')?.rect.y ?? (view.wheelPoint ? view.wheelPoint.y - view.visibleHeight / 2 : 0)
        const rowHeight = view.rowHeight > 0 ? view.rowHeight : 60
        let delta = lastRow ? lastRow.rect.y - top : 0
        if (delta < rowHeight / 2) delta = Math.max(rowHeight, view.visibleHeight - rowHeight)
        delta = Math.min(MAX_STEP_PX, delta)
        options.onStep?.(`商品列表往下滚 ${Math.round(delta)} 像素（现在画出的是 ${drawn[0]?.cartIndex ?? '?'}～${lastRow?.cartIndex ?? '?'} 号）`)
        const r = await wheel(view, delta)
        steps++
        view = r.view
        stuck = r.moved ? 0 : stuck + 1
        if (stuck >= 2) throw new Stop('滚轮没有反应，商品列表没有动')
        await sleep(o.stepGapMs, signal)
      }
      // 滚回原来的位置（最多试 3 次）
      if (originalTop !== undefined) {
        for (let i = 0; i < 3; i++) {
          const delta = originalTop - (view.scrollTop ?? originalTop)
          if (Math.abs(delta) <= 2) break
          const r = await wheel(view, Math.sign(delta) * Math.min(MAX_STEP_PX, Math.abs(delta)))
          view = r.view
          if (!r.moved) break
        }
      }
      const missing = options.catalog.missing()
      options.onStep?.(`商品列表滚完一遍，滚了 ${steps} 步${missing.length > 0 ? `，还缺 ${missing.length} 个序号` : '，齐了'}`)
      return { status: 'done', steps, missing }
    } catch (error) {
      if (error instanceof Stop) {
        options.onStep?.(`商品列表滚到一半停了：${error.reason}`)
        return { status: 'stopped', steps, reason: error.reason, missing: options.catalog.missing() }
      }
      if (signal.aborted) return { status: 'stopped', steps, reason: '被叫停了（要执行动作，或者不能再动页面）', missing: options.catalog.missing() }
      const reason = error instanceof Error ? error.message : String(error)
      options.onStep?.(`商品列表滚到一半出错：${reason}`)
      return { status: 'stopped', steps, reason, missing: options.catalog.missing() }
    }
  }

  function begin(): Promise<SweepResult> {
    if (running) return running.done
    const controller = new AbortController()
    lastAttemptAt = now()
    // 每 200 毫秒看一眼：不能再动页面了（一键接管、调出页面、执行器要干活）就立刻叫停，不等这一步走完
    const guard = setTimer(() => {
      if (blocker()) controller.abort()
    }, 200)
    const done = run(controller.signal).then((result) => {
      clearTimer(guard)
      running = undefined
      last = result
      if (result.status === 'done') lastDoneAt = now()
      return result
    })
    running = { controller, done, guard }
    return done
  }

  /** 定时看一眼：该不该滚一遍 */
  function tick(): void {
    if (running || blocker()) return
    if (options.catalog.partial() !== true) return
    const at = now()
    const incomplete = options.catalog.missing().length > 0
    if (lastAttemptAt !== undefined && at - lastAttemptAt < o.retryMs) return
    if (!incomplete && lastDoneAt !== undefined && at - lastDoneAt < o.refreshEveryMs) return
    void begin()
  }

  return {
    start() {
      if (ticker !== undefined) return
      ticker = setTimer(tick, o.checkEveryMs)
    },
    stop() {
      if (ticker !== undefined) clearTimer(ticker)
      ticker = undefined
      running?.controller.abort()
    },
    async pause() {
      if (!running) return
      running.controller.abort()
      await running.done
    },
    noteAction() {
      lastActionAt = now()
    },
    sweepNow: () => begin(),
    isSweeping: () => running !== undefined,
    lastResult: () => last
  }
}
