/**
 * 把商品列表滚一遍读全（后台操作页的操作台要列出全部商品）。
 *
 * 为什么：真实中控台的商品列表是虚拟列表，一屏只画出几行，快照里也就只有这几行。
 * 运营不去滚它，操作台上就永远只有屏幕附近的那几行。
 *
 * 两种读法：
 * 一、自动（空闲时）：start() 之后每 checkEveryMs 看一眼，列表缺序号就读一遍，读全了每 refreshEveryMs 再读一遍刷新。
 *    要同时满足（任何一条不满足就不读；读到一半不满足了 200 毫秒内停下，不滚回去）：
 *    - 集成会话给的条件（whyNotAllowed() 返回 undefined，或者 isAllowed() 为真）：比如页面收在后台、页面在刷新；
 *    - 执行器没在干活；动作结束后 idleAfterActionMs 内不读，免得刚滚到的商品又被滚走；
 *    - 运营 quietMs 内没动过页面；是虚拟列表。
 * 二、运营手动要求（readAll()，操作台上的“读全部商品”按钮）：不看集成会话给的条件（页面显示着也读，读完滚回原位），
 *    也不管刚执行完动作；执行器在干活时排在后面（等它干完再读，被动作打断了等它干完接着读）；
 *    读的过程中运营在页面上动了（滚轮、点击、按键），就停下让给运营。
 *
 * 怎么读：和执行器一样由主进程按坐标发真实的滚轮事件（bridge.scrollAt，软件发的滚轮页面不会当成运营在滚）。
 * 不改页面的 scrollTop、不点任何东西。先滚到最上面，再一屏一屏往下（每一步让上一屏最后画出来的那一行到列表露出范围的顶上，
 * 保证不跳过），每步读一份快照交给接线拼进商品列表，两步之间隔 stepGapMs。
 * 滚到底以后等 endWaitMs 看页面会不会再加载下一页（“滚到底才加载”的列表），加载了就接着往下；
 * 真到底了把最后一行的序号记成确数（页面估的总数会差一两个）。最后滚回原来的位置。
 *
 * 状态：getStatus() / onStatus 报“读到几个 / 一共几个、上次读全是什么时候、现在在不在读、为什么没在读”，
 * 给操作台显示用（CartReadStatus）。
 */
import type { CartView, PageSnapshotEx } from '../../preload/page/protocol'
import { seekCartRow } from './seek'
import type { CartCatalog } from './cartCatalog'

export interface CartSweepBridge {
  cartView(options?: { passive?: boolean }): Promise<CartView>
  scrollAt(point: { x: number; y: number }, deltaY: number, signal?: AbortSignal): Promise<void>
  getSnapshot(): Promise<PageSnapshotEx>
}

export interface CartSweepOptions {
  bridge: CartSweepBridge
  /** 同一后台页被讲解打断时，回到最后一个连续读到的商品并重新核对。 */
  resumeIndex?: number
  /** 最初一次开始读之前列表滚在哪（这里填）。被打断后接着读的传同一个对象：读完滚回最初的位置，不是半路停下的位置（RD-0105） */
  origin?: { top?: number }
  catalog: Pick<CartCatalog, 'missing' | 'partial' | 'rows' | 'total' | 'totalConfirmed' | 'oldestSeenAt' | 'confirmEnd'>
  /** 读到的快照交给接线（connection.ingest），和页面自己报上来的一样拼进商品列表 */
  ingest(snapshot: PageSnapshotEx): void
  /**
   * 自动读的条件：返回 undefined = 可以读；返回一句话 = 现在不能读，以及为什么（会显示在操作台上）。
   * 比 isAllowed 好用（能说清原因）；两个都给时以它为准。运营手动要求时不看。
   */
  whyNotAllowed?: () => string | undefined
  /** 自动读的条件（老写法）：为假时原因显示成“现在不能动页面” */
  isAllowed?: () => boolean
  /** 执行器在不在干活 */
  isBusy(): boolean
  /** 状态变了（读到的行数、在不在读、为什么没在读） */
  onStatus?: (status: CartReadStatus) => void
  quietMs?: number
  stepGapMs?: number
  checkEveryMs?: number
  refreshEveryMs?: number
  retryMs?: number
  idleAfterActionMs?: number
  maxSteps?: number
  settlePollMs?: number
  settleTimeoutMs?: number
  /** 滚到底以后等多久看页面会不会再加载下一页，毫秒，默认 1500 */
  endWaitMs?: number
  /** 运营手动要求时，最多等执行器多久，毫秒，默认 30 秒 */
  manualWaitMs?: number
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  setInterval?: (fn: () => void, ms: number) => unknown
  clearInterval?: (handle: unknown) => void
  /** 每一步的记录（开发版控制台 / 日志） */
  onStep?: (detail: string) => void
}

/** 为什么没读（或者为什么停了） */
export type CartReadCode =
  | 'complete' // 读全了
  | 'notVirtual' // 整份列表都在页面上，不用滚
  | 'notConsole' // 页面不在中控台上
  | 'noList' // 读不到商品列表
  | 'notAllowed' // 集成会话给的条件不满足（页面显示着、页面不刷新……具体看 message）
  | 'busy' // 执行器在干活
  | 'justActed' // 刚执行完动作
  | 'operator' // 运营正在动页面
  | 'noWheelPoint' // 找不到能发滚轮的位置（列表被挡住或者不在屏幕里）
  | 'stuck' // 滚轮没有反应
  | 'maxSteps' // 滚的步数到上限了
  | 'retryLater' // 上次没读全，过一会儿再试
  | 'idle' // 还没到该读的时候
  | 'error' // 出错了

export type SweepStatus = 'done' | 'stopped' | 'skipped'

export interface SweepResult {
  status: SweepStatus
  /** 滚了几步（不算滚回去） */
  steps: number
  /** skipped / stopped 的原因 */
  code?: CartReadCode
  reason?: string
  /** 读完以后：商品列表里有几个、一共几个（滚到底数过就是确数）、还缺哪些序号、齐了没有 */
  known: number
  total?: number
  missing: number[]
  complete: boolean
  /** 是运营手动要求的 */
  manual: boolean
}

/** 给操作台显示的“商品列表读到哪了”（先放在这里，集成会话决定放进 EngineState 还是单独的 IPC） */
export interface CartReadStatus {
  /** 商品列表里有几个 */
  known: number
  /** 页面上一共几个（滚到底数过的确数，或者页面估的）；不知道就没有 */
  total?: number
  /** total 是滚到底数出来的（不是估的） */
  totalConfirmed: boolean
  /** 还缺几个序号 */
  missing: number
  /** 齐了：是整份列表，或者 1 到 total 都有 */
  complete: boolean
  /** 列表里最旧的那一行是什么时候读到的 */
  updatedAt?: number
  /** 上一次读全（滚到底、一个不缺）是什么时候 */
  lastCompleteAt?: number
  /** reading = 正在滚着读；waiting = 运营要求读了，在等执行器干完；idle = 没在读 */
  state: 'reading' | 'waiting' | 'idle'
  /** 正在读的（或者在等的）是运营手动要求的 */
  manual: boolean
  /** 没在读的时候：为什么（给运营看的一句话 + 代码） */
  reason?: { code: CartReadCode; message: string }
}

export interface CartSweeper {
  /** 开始自动读（定时看要不要读一遍） */
  start(): void
  /** 停止自动读；正在读的立刻停 */
  stop(): void
  /** 正在读的立刻停，并等它停稳（执行器干活前调）。运营手动要求的，等执行器干完会接着读 */
  pause(): Promise<void>
  /** 执行器刚干完活（之后 idleAfterActionMs 内不自动读） */
  noteAction(): void
  /** 运营手动要求读全部商品（见文件开头）。返回读的结果 */
  readAll(): Promise<SweepResult>
  /** 马上自动读一遍（不管定时、不管多久前读过；自动读的其余条件照旧）。测试和排查用 */
  sweepNow(): Promise<SweepResult>
  isSweeping(): boolean
  /** 上一次读的结果 */
  lastResult(): SweepResult | undefined
  getStatus(): CartReadStatus
}

export const SWEEP_DEFAULTS = {
  quietMs: 5000,
  stepGapMs: 1200,
  checkEveryMs: 10_000,
  refreshEveryMs: 5 * 60_000,
  retryMs: 60_000,
  idleAfterActionMs: 15_000,
  maxSteps: 120,
  settlePollMs: 100,
  settleTimeoutMs: 1000,
  endWaitMs: 1500,
  manualWaitMs: 30_000
}
/** 一步最多滚这么多像素 */
const MAX_STEP_PX = 3000
/** “滚到底才加载”的列表，最多接着加载这么多次 */
const MAX_END_RELOADS = 40

const MESSAGES: Record<CartReadCode, string> = {
  complete: '商品列表读全了',
  notVirtual: '整份商品列表都在页面上，不用滚',
  notConsole: '页面不在直播中控台上',
  noList: '页面上读不到商品列表',
  notAllowed: '现在不能动页面',
  busy: '软件正在执行动作，等它做完',
  justActed: '刚执行完动作，过一会儿再读',
  operator: '运营正在动页面，先不读',
  noWheelPoint: '找不到能发滚轮的位置（商品列表被挡住了或者不在屏幕里）',
  stuck: '滚轮没有反应，商品列表没有动（页面可能没在刷新）',
  maxSteps: '滚的步数到上限了，商品列表太长',
  retryLater: '上次没读全，过一会儿再试',
  idle: '还没到该读的时候',
  error: '读商品列表时出错了'
}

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
  constructor(
    readonly code: CartReadCode,
    readonly reason: string = MESSAGES[code]
  ) {
    super(reason)
  }
}

interface Run {
  controller: AbortController
  done: Promise<SweepResult>
  /** 运营手动要求的（中途从自动转成手动也算） */
  mode: { manual: boolean; startedAt: number }
  /** 是执行器叫停的 */
  preempted: boolean
}

export function createCartSweeper(options: CartSweepOptions): CartSweeper {
  const o = { ...SWEEP_DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) } as typeof SWEEP_DEFAULTS & CartSweepOptions
  const { bridge, catalog } = options
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? defaultSleep
  const setTimer = options.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms))
  const clearTimer = options.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>))
  const never = new AbortController().signal

  let ticker: unknown
  let running: Run | undefined
  let lastDoneAt: number | undefined
  let lastCompleteAt: number | undefined
  let lastAttemptAt: number | undefined
  let lastActionAt: number | undefined
  let last: SweepResult | undefined
  /** 运营要求读了，在等执行器干完 */
  let waitingManual = false
  let lastStatusKey = ''

  const notAllowed = (): string | undefined => {
    if (options.whyNotAllowed) return options.whyNotAllowed()
    if (options.isAllowed && !options.isAllowed()) return MESSAGES.notAllowed
    return undefined
  }

  /** 现在为什么不能读（能读是 undefined）。手动要求的只看执行器忙不忙 */
  const blocker = (manual: boolean): Stop | undefined => {
    if (options.isBusy()) return new Stop('busy')
    if (manual) return undefined
    const why = notAllowed()
    if (why) return new Stop('notAllowed', why)
    if (lastActionAt !== undefined && now() - lastActionAt < o.idleAfterActionMs) return new Stop('justActed')
    return undefined
  }

  const isComplete = (): boolean => catalog.partial() === false || (catalog.totalConfirmed() && catalog.missing().length === 0)

  const resultOf = (status: SweepStatus, steps: number, manual: boolean, stop?: Stop): SweepResult => {
    const total = catalog.totalConfirmed() ? catalog.total() : undefined
    return {
      status,
      steps,
      ...(stop ? { code: stop.code, reason: stop.reason } : {}),
      known: catalog.rows().length,
      ...(total !== undefined ? { total } : {}),
      missing: catalog.missing(),
      complete: status === 'done' && isComplete(),
      manual
    }
  }

  function getStatus(): CartReadStatus {
    const total = catalog.total()
    const updatedAt = catalog.oldestSeenAt()
    const complete = isComplete()
    const base = {
      known: catalog.rows().length,
      ...(total !== undefined ? { total } : {}),
      totalConfirmed: catalog.totalConfirmed(),
      missing: catalog.missing().length,
      complete,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(lastCompleteAt !== undefined ? { lastCompleteAt } : {})
    }
    if (running) return { ...base, state: 'reading', manual: running.mode.manual }
    if (waitingManual) return { ...base, state: 'waiting', manual: true, reason: { code: 'busy', message: MESSAGES.busy } }
    const reason = ((): Stop => {
      if (catalog.partial() === undefined) return last?.code === 'notConsole' ? new Stop('notConsole') : new Stop('noList')
      if (catalog.partial() === false) return new Stop('notVirtual')
      if (complete && lastCompleteAt !== undefined) return new Stop('complete')
      const b = blocker(false)
      if (b) return b
      if (last && last.status !== 'done' && last.code && last.code !== 'busy' && last.code !== 'justActed' && last.code !== 'notAllowed') return new Stop(last.code, last.reason)
      if (!complete && lastAttemptAt !== undefined && now() - lastAttemptAt < o.retryMs) return new Stop('retryLater')
      return complete ? new Stop('complete') : new Stop('idle')
    })()
    return { ...base, state: 'idle', manual: false, reason: { code: reason.code, message: reason.reason } }
  }

  function emitStatus(): void {
    if (!options.onStatus) return
    const status = getStatus()
    const key = JSON.stringify(status)
    if (key === lastStatusKey) return
    lastStatusKey = key
    try {
      options.onStatus(status)
    } catch (e) {
      console.error('[cart-sweep] onStatus 出错:', e)
    }
  }

  const signature = (v: CartView): string => `${v.rows.map((r) => r.cartIndex).join(',')}|${Math.round(v.scrollTop ?? -1)}`
  const maxIndex = (v: CartView): number => (v.rows.length > 0 ? Math.max(...v.rows.map((r) => r.cartIndex)) : 0)

  async function run(run: Run): Promise<SweepResult> {
    const { signal } = run.controller
    let steps = 0
    const check = (): void => {
      if (signal.aborted) throw run.preempted ? new Stop('busy') : (blocker(run.mode.manual) ?? new Stop('notAllowed'))
      const b = blocker(run.mode.manual)
      if (b) throw b
    }
    /** 运营在动页面：自动读时 quietMs 内动过就不读；手动要求的，只有读的过程中运营又动了才停 */
    const quiet = (v: CartView): void => {
      if (v.operatorInputAgoMs === undefined) return
      const limit = run.mode.manual ? now() - run.mode.startedAt : o.quietMs
      if (v.operatorInputAgoMs < limit) throw new Stop('operator')
    }
    const ingestSnapshot = async (): Promise<void> => {
      options.ingest(await bridge.getSnapshot())
      emitStatus()
    }
    /** 发一下滚轮，等页面稳定，读一份快照交给目录。返回滚完的视野、列表动了没有 */
    const wheel = async (view: CartView, delta: number): Promise<{ view: CartView; moved: boolean }> => {
      check()
      quiet(view)
      if (!view.wheelPoint) throw new Stop('noWheelPoint')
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
      await ingestSnapshot()
      return { view: current, moved: signature(current) !== before }
    }
    /** 到底了：等一下看页面会不会再加载下一页（列表变长、不再是“到底”） */
    const waitForMore = async (view: CartView): Promise<CartView | undefined> => {
      const deadline = now() + o.endWaitMs
      while (now() < deadline) {
        await sleep(o.settlePollMs, signal)
        check()
        const v = await bridge.cartView({ passive: true })
        if (v.atEnd === false || maxIndex(v) > maxIndex(view)) {
          await ingestSnapshot()
          return v
        }
      }
      return undefined
    }

    try {
      check()
      const snap = await bridge.getSnapshot()
      if (snap.page !== 'liveConsole') return resultOf('skipped', steps, run.mode.manual, new Stop('notConsole'))
      if (snap.cart.length === 0) return resultOf('skipped', steps, run.mode.manual, new Stop('noList'))
      options.ingest(snap)
      emitStatus()
      if (catalog.partial() === false) return resultOf('done', steps, run.mode.manual, new Stop('notVirtual'))
      if (catalog.partial() !== true) return resultOf('skipped', steps, run.mode.manual, new Stop('noList'))
      let view = await bridge.cartView({ passive: true })
      if (view.rows.length === 0) return resultOf('skipped', steps, run.mode.manual, new Stop('noList'))
      quiet(view)
      if (!view.wheelPoint) return resultOf('skipped', steps, run.mode.manual, new Stop('noWheelPoint'))
      const origin = options.origin ?? {}
      // 讲解中的那一行这会儿就画着（比如刚讲了它），以现在的位置为准
      if (origin.top === undefined || snap.currentExplainCartIndex !== undefined) origin.top = view.scrollTop
      const originalTop = origin.top

      const anchor = options.resumeIndex
      if (anchor) {
        const found = await seekCartRow({
          cartView: () => bridge.cartView({ passive: true }),
          scrollAt: (point, delta, signal) => { check(); return bridge.scrollAt(point, delta, signal) }
        }, anchor, signal, { now, sleep })
        check()
        if (found.status !== 'found') throw new Stop('stuck')
        steps += found.steps
        const overlap = await bridge.getSnapshot()
        check()
        if (!overlap.cart.some(r => r.cartIndex === anchor)) throw new Stop('noList')
        options.ingest(overlap)
        view = await bridge.cartView({ passive: true })
      }
      while (!anchor && view.atStart !== true && steps < o.maxSteps) {
        const delta = -Math.min(MAX_STEP_PX, view.scrollTop !== undefined && view.scrollTop > 0 ? view.scrollTop + 50 : MAX_STEP_PX)
        const r = await wheel(view, delta)
        steps++
        view = r.view
        if (!r.moved) break
        await sleep(o.stepGapMs, signal)
      }
      // 再一屏一屏往下，到底以后看会不会再加载下一页
      let stuck = 0
      let reloads = 0
      for (;;) {
        if (view.atEnd === true) {
          const more = reloads < MAX_END_RELOADS ? await waitForMore(view) : undefined
          if (!more) break
          reloads++
          options.onStep?.(`到底以后页面又加载了一些商品（现在画到 ${maxIndex(more)} 号），接着往下读`)
          view = more
          continue
        }
        if (steps >= o.maxSteps) throw new Stop('maxSteps')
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
        if (stuck >= 2) {
          // 读不到“到底了没有”的页面：滚不动了多半就是到底了
          if (view.atEnd === undefined) break
          throw new Stop('stuck')
        }
        await sleep(o.stepGapMs, signal)
      }
      // 真到底了：最后一行的序号就是确数
      if (view.atEnd === true) catalog.confirmEnd(maxIndex(view))
      emitStatus()
      // 滚回原来的位置，多给两步。商品多时要滚好几步，半路停下来，原来在屏幕上的讲解行就一直读不到（RD-0105）
      if (originalTop !== undefined) {
        const tries = Math.ceil(Math.abs(originalTop - (view.scrollTop ?? originalTop)) / MAX_STEP_PX) + 2
        for (let i = 0; i < tries; i++) {
          const delta = originalTop - (view.scrollTop ?? originalTop)
          if (Math.abs(delta) <= 2) break
          const r = await wheel(view, Math.sign(delta) * Math.min(MAX_STEP_PX, Math.abs(delta)))
          view = r.view
          if (!r.moved) break
        }
      }
      const result = resultOf('done', steps, run.mode.manual)
      options.onStep?.(`商品列表读完一遍，滚了 ${steps} 步，读到 ${result.known} 个${result.missing.length > 0 ? `，还缺 ${result.missing.length} 个序号` : '，齐了'}`)
      return result
    } catch (error) {
      if (error instanceof Stop) {
        options.onStep?.(`商品列表读到一半停了：${error.reason}`)
        return resultOf('stopped', steps, run.mode.manual, error)
      }
      if (signal.aborted) return resultOf('stopped', steps, run.mode.manual, run.preempted ? new Stop('busy') : new Stop('notAllowed'))
      const reason = error instanceof Error ? error.message : String(error)
      options.onStep?.(`商品列表读到一半出错：${reason}`)
      return resultOf('stopped', steps, run.mode.manual, new Stop('error', `${MESSAGES.error}：${reason}`))
    }
  }

  function begin(manual: boolean): Run {
    if (running) {
      if (manual) running.mode.manual = true
      return running
    }
    const controller = new AbortController()
    lastAttemptAt = now()
    const current: Run = { controller, done: Promise.resolve(undefined as unknown as SweepResult), mode: { manual, startedAt: now() }, preempted: false }
    // 每 200 毫秒看一眼：不能再读了（一键接管、调出页面、执行器要干活）就立刻叫停，不等这一步走完
    const guard = setTimer(() => {
      if (blocker(current.mode.manual)) controller.abort()
    }, 200)
    current.done = run(current).then((result) => {
      clearTimer(guard)
      running = undefined
      last = result
      if (result.status === 'done') {
        lastDoneAt = now()
        if (result.complete) lastCompleteAt = now()
      }
      emitStatus()
      return result
    })
    running = current
    emitStatus()
    return current
  }

  /** 定时看一眼：该不该自动读一遍 */
  function tick(): void {
    emitStatus()
    if (running || waitingManual || blocker(false)) return
    if (catalog.partial() !== true) return
    const at = now()
    const incomplete = !isComplete()
    if (lastAttemptAt !== undefined && at - lastAttemptAt < o.retryMs) return
    if (!incomplete && lastDoneAt !== undefined && at - lastDoneAt < o.refreshEveryMs) return
    void begin(false).done
  }

  async function readAll(): Promise<SweepResult> {
    const deadline = now() + o.manualWaitMs
    waitingManual = true
    emitStatus()
    try {
      for (let attempt = 0; ; attempt++) {
        // 执行器在干活：排在后面
        while (options.isBusy() && now() < deadline) await sleep(200, never)
        if (options.isBusy()) return resultOf('stopped', 0, true, new Stop('busy', '软件一直在执行动作，等了 30 秒还没做完，这次没读'))
        waitingManual = false
        const result = await begin(true).done
        // 被动作打断了：等动作做完接着读（最多三次）
        if (result.status === 'stopped' && result.code === 'busy' && attempt < 3 && now() < deadline) {
          waitingManual = true
          emitStatus()
          continue
        }
        return result
      }
    } finally {
      waitingManual = false
      emitStatus()
    }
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
      running.preempted = true
      running.controller.abort()
      await running.done
    },
    noteAction() {
      lastActionAt = now()
      emitStatus()
    },
    readAll,
    sweepNow: () => begin(false).done,
    isSweeping: () => running !== undefined,
    lastResult: () => last,
    getStatus
  }
}
