/**
 * 虚拟列表里找商品行：目标序号没画出来时，一步一步滚动商品列表，直到它出现或者到头。
 *
 * 真实中控台的商品列表只画出屏幕附近的行（平时是 1～11 号，往下滚过以后是 17～29 号），
 * 滚出去的行连元素都没有。所以“页面上读不到 20 号”不等于“没有 20 号”，要滚过去看。
 *
 * 怎么滚（按 CLAUDE.md“页面操作的做法”那一条的意思来）：
 * - 滚动和点击一样，由主进程用 webContents.sendInputEvent 发真实的滚轮事件（type: 'mouseWheel'），
 *   落点是列表里一个露在屏幕上、没被遮住的位置。页面收到的就是一次普通的滚轮输入，
 *   它自己的虚拟列表照常工作。预加载脚本只读“画出了哪些行、位置在哪、到头了没有”，不改 scrollTop。
 * - 不用知道哪个元素是滚动容器（滚轮事件落在哪，浏览器自己会找能滚的那一层），页面改版后也不用跟着改。
 *
 * 规矩：
 * - 每一步滚的距离 = 露出来的行的总高度 − 一行的高度：前后两屏至少重叠一行，不会跳过没看过的行。
 * - 每滚一步，等页面把新的行画出来、位置不再变，再读一次。
 * - 停下来的几种情况：目标出现；到头了还没有（“没有这个号”）；前后的号都看到了、中间没有它（“没有这个号”）；
 *   滚不动；步数或总时间超限；一键接管（signal 中止，之后不再发任何滚轮）。
 * - 软件窗口不出画面时滚不了（在 Mac 上实测：窗口隐藏、最小化、或者不在当前桌面上时，页面不处理滚轮，
 *   点击不受影响）。这时如实失败、不点，并提示把窗口露出来。上线版只有“提示”和“确认”两档，
 *   动作执行前运营刚在这个窗口里点过确认，窗口是露着的；自动档打开之前要在 Windows 上再测。
 * - 页面内滚动（预加载脚本对列表所在的滚动区域调 scrollTo）写好了但默认不开（scriptFallback: true 才用）：
 *   实测窗口不出画面时页面连滚动事件都不派发，虚拟列表画不出新的行，换一种滚法也没用；
 *   而且它让预加载脚本去动页面，没有必要就不破“预加载脚本只读”的规矩。
 *   留着是为了以后在 Windows 上遇到“滚轮不起作用、但页面在正常刷新”的情况时可以打开试。
 * - 滚了两步、位置变了，但画出来的还是原来那几行：页面没有在刷新，停下，不点。
 * - 点完不滚回去：正在讲解的那一行留在屏幕上，运营看得到，软件也能一直读到“讲解中”；
 *   滚回去要多发一轮滚轮事件，而且会把运营正在看的位置挪走。
 */
import type { CartView } from '../../preload/page/protocol'

export interface SeekBridge {
  cartView(options?: { passive?: boolean }): Promise<CartView>
  scrollAt(point: { x: number; y: number }, deltaY: number, signal?: AbortSignal): Promise<void>
  /** 后备：让页面自己把列表滚 deltaY 像素，返回实际滚了多少。没有这个方法就只用滚轮 */
  scrollCartBy?(deltaY: number, signal?: AbortSignal): Promise<number>
}

export interface SeekOptions {
  /** 最多滚多少步，默认 40 */
  maxSteps?: number
  /** 滚动找行最多花多久，毫秒，默认 8000 */
  maxTotalMs?: number
  /** 滚一步之后隔多久读一次页面，毫秒，默认 100 */
  settlePollMs?: number
  /** 滚一步之后最多等多久让页面稳定下来，毫秒，默认 1000 */
  settleTimeoutMs?: number
  /** 滚轮没反应时要不要改用页面内滚动（见文件开头的说明），默认不要 */
  scriptFallback?: boolean
  now: () => number
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  /** 每一步的记录 */
  onStep?: (detail: string) => void
}

export type SeekResult =
  /** 目标行已经露在屏幕上 */
  | { status: 'found'; steps: number }
  /** 没有这个号 */
  | { status: 'absent'; steps: number; detail: string }
  /** 没法滚（列表被遮住、滚轮没反应、读不到列表）或者超限 */
  | { status: 'blocked'; steps: number; detail: string }
  /** 一键接管 */
  | { status: 'aborted'; steps: number }

/** 总时间 8 秒：引擎等执行结果只等 15 秒，要给后面的点击和回读留出时间 */
export const SEEK_DEFAULTS = { maxSteps: 40, maxTotalMs: 8000, settlePollMs: 100, settleTimeoutMs: 1000 }

const signature = (view: CartView): string => view.rows.map((r) => `${r.cartIndex}@${Math.round(r.rect.y)}`).join(',')

export async function seekCartRow(bridge: SeekBridge, cartIndex: number, signal: AbortSignal, options: SeekOptions): Promise<SeekResult> {
  const maxSteps = options.maxSteps ?? SEEK_DEFAULTS.maxSteps
  const maxTotalMs = options.maxTotalMs ?? SEEK_DEFAULTS.maxTotalMs
  const settlePollMs = Math.max(10, options.settlePollMs ?? SEEK_DEFAULTS.settlePollMs)
  const settleTimeoutMs = options.settleTimeoutMs ?? SEEK_DEFAULTS.settleTimeoutMs
  const { now, sleep } = options
  const startedAt = now()
  let steps = 0
  /** 上一步是往哪边滚的：1 往下，-1 往上，0 还没滚过 */
  let lastDirection = 0
  /** 目标行已经画出来、只是没完全露出来时，微调过几次 */
  let nudges = 0
  /** 滚轮没反应，已经改用页面内滚动 */
  let scripted = false
  const canScript = options.scriptFallback === true && !!bridge.scrollCartBy
  /** 连着几步“位置变了、画出来的行没变” */
  let stale = 0

  let view = await bridge.cartView()
  for (;;) {
    if (signal.aborted) return { status: 'aborted', steps }
    if (view.rows.length === 0) return { status: 'blocked', steps, detail: '读不到商品列表' }
    const indexes = view.rows.map((r) => r.cartIndex)
    const min = Math.min(...indexes)
    const max = Math.max(...indexes)
    const target = view.rows.find((r) => r.cartIndex === cartIndex)

    let delta: number
    let direction: number
    if (target) {
      // 已经画出来了。完全露在屏幕上就行；只露出一部分（或者在屏幕外的缓冲行里）就把它挪到列表中间
      if (target.visible === 'full' || nudges >= 2) return { status: 'found', steps }
      if (!view.wheelPoint) return { status: 'blocked', steps, detail: '商品列表被遮住了或不在屏幕内，没法滚动' }
      delta = target.rect.y + target.rect.height / 2 - view.wheelPoint.y
      if (Math.abs(delta) < 1) return { status: 'found', steps }
      direction = delta > 0 ? 1 : -1
      nudges++
    } else {
      if (cartIndex > min && cartIndex < max) return { status: 'absent', steps, detail: `${min} 号到 ${max} 号都在，中间没有 ${cartIndex} 号` }
      direction = cartIndex > max ? 1 : -1
      // 上一步往下滚，现在目标反而在上面（或者反过来）：前后的号都看过了，没有它
      if (lastDirection !== 0 && direction !== lastDirection) return { status: 'absent', steps, detail: `列表里没有 ${cartIndex} 号（前后的号都看过了）` }
      if (direction > 0 && view.atEnd === true) return { status: 'absent', steps, detail: `列表已经到底，最后是 ${max} 号` }
      if (direction < 0 && view.atStart === true) return { status: 'absent', steps, detail: `列表已经到顶，最前面是 ${min} 号` }
      if (!view.wheelPoint) return { status: 'blocked', steps, detail: '商品列表被遮住了或不在屏幕内，没法滚动' }
      const rowHeight = view.rowHeight > 0 ? view.rowHeight : 60
      delta = direction * Math.max(rowHeight / 2, view.visibleHeight - rowHeight)
    }

    if (steps >= maxSteps) return { status: 'blocked', steps, detail: `滚了 ${steps} 步还没找到 ${cartIndex} 号，停下了` }
    if (now() - startedAt >= maxTotalMs) return { status: 'blocked', steps, detail: `找 ${cartIndex} 号花了超过 ${Math.round(maxTotalMs / 1000)} 秒，停下了` }

    // 滚一步
    const before = signature(view)
    const wheelPoint = view.wheelPoint
    /** 发一次滚动（滚轮，或者页面内滚动），再等页面把新的行画出来。返回列表动了没有；被接管返回 undefined */
    const scrollOnce = async (useScript: boolean): Promise<boolean | undefined> => {
      try {
        if (useScript) await bridge.scrollCartBy!(delta, signal)
        else await bridge.scrollAt(wheelPoint, delta, signal)
      } catch (error) {
        if (signal.aborted) return undefined
        throw error
      }
      // 连续两次读到的一样、而且和滚之前不一样，才算稳定
      const deadline = now() + settleTimeoutMs
      let last = ''
      for (;;) {
        await sleep(settlePollMs, signal)
        if (signal.aborted) return undefined
        view = await bridge.cartView()
        if (signal.aborted) return undefined
        const current = signature(view)
        if (current !== before && current === last) return true
        last = current
        if (now() >= deadline) return current !== before
      }
    }
    steps++
    lastDirection = target ? lastDirection : direction
    options.onStep?.(`第 ${steps} 步：${delta > 0 ? '往下' : '往上'}滚 ${Math.round(Math.abs(delta))} 像素（现在画出的是 ${min}～${max} 号）${scripted ? '，页面内滚动' : ''}`)
    let changed = await scrollOnce(scripted)
    if (changed === undefined) return { status: 'aborted', steps }
    const edgeNow = direction > 0 ? view.atEnd : view.atStart
    if (!changed && !scripted && canScript && edgeNow !== true) {
      // 滚轮发了、列表没动、又不是到头：多半是软件窗口被挡住或最小化了，页面不处理滚轮。改让页面自己滚
      scripted = true
      options.onStep?.('滚轮没有反应（软件窗口可能被挡住或最小化了），改用页面内滚动')
      changed = await scrollOnce(true)
      if (changed === undefined) return { status: 'aborted', steps }
    }
    if (changed && !target && view.rows.length > 0) {
      // 位置变了，但画出来的还是原来那些行（没有往目标方向多出新的行）：页面没有在刷新
      const now2 = view.rows.map((r) => r.cartIndex)
      const advanced = direction > 0 ? Math.max(...now2) > max : Math.min(...now2) < min
      stale = advanced ? 0 : stale + 1
      if (stale >= 2) return { status: 'blocked', steps, detail: '列表的位置变了，但新的行没有画出来（软件窗口可能最小化或被挡住了，页面没有在刷新）' }
    }
    if (!changed) {
      // 滚了没动。知道“已经到头”的话下一轮会按到头处理；否则分不清是到头还是滚轮没起作用
      if (target) return { status: 'found', steps }
      const atEdge = direction > 0 ? view.atEnd : view.atStart
      if (atEdge === true) continue
      if (atEdge === false) return { status: 'blocked', steps, detail: canScript ? '商品列表滚不动（滚轮和页面内滚动都没有反应）' : '滚轮没有反应，商品列表没有动（软件窗口最小化或被挡住的时候滚不了，把窗口露出来再试）' }
      return { status: 'absent', steps, detail: `列表滚不动了，${direction > 0 ? `最后是 ${max} 号` : `最前面是 ${min} 号`}` }
    }
  }
}
