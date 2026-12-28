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
 * - 隐藏的原页（scrollsInPage）例外：它的 scrollAt 本来就是页面内滚动，不看落点。画出来的行都不在可视区、
 *   又没有东西挡着时（虚拟列表滚过之后还没重画），先只看不动等一会儿，还不行就往目标的位置滚一下，让它重画，再接着找。
 *   前台看得见的页面不这样做。真的被挡住时不滚。
 * - 滚了两步、位置变了，但画出来的还是原来那几行：页面没有在刷新，停下，不点。
 * - 点完不滚回去：正在讲解的那一行留在屏幕上，运营看得到，软件也能一直读到“讲解中”；
 *   滚回去要多发一轮滚轮事件，而且会把运营正在看的位置挪走。
 */
import type { CartView, PageBlockerKind } from '../../preload/page/protocol'
import { formatListCoveredMessage, LIST_OFFSCREEN_MESSAGE } from './blockerMessage'

/*
 * 2026-12-12 用户在真实页面上第一次测，“讲解 19 号”“讲解 20 号”都报“商品列表被遮住了或不在屏幕内，没法滚动”。
 * 当时的做法有三个毛病，一起改了：
 * 1. 滚轮落点只取“中间那一行的正中心”，那一点点不到就放弃 → 现在在每一行露出来的部分里横着试 5 个位置；
 * 2. 等页面稳定时每次都用“会把列表挪进屏幕”的读法 → 列表滚动时有的页面会让行暂时点不到，于是每读一次就挪一次页面，
 *    页面一直处在“正在滚动”的状态，行永远点不到 → 现在等稳定时只看不动，而且行点不到、点上是包着行的容器时照样可以发滚轮；
 *    当时两次都是确认后 1.06 秒失败，正好是“发一次滚轮 + 等稳定的上限 1 秒”：第一次读是有落点的，滚轮也发了，
 *    是滚完之后那 1 秒里一直读不到落点。这和上面说的毛病对得上，但真实页面没法由我来点，要等用户再测一次才能确认；
 * 3. 失败说明里没有数字 → 现在带上：滚了几步、画出几行、各露出多少、落点试了几个、挡在上面的是什么形状。
 */
export interface SeekBridge {
  cartView(options?: { passive?: boolean }): Promise<CartView>
  scrollAt(point: { x: number; y: number }, deltaY: number, signal?: AbortSignal): Promise<void>
  /** 后备：让页面自己把列表滚 deltaY 像素，返回实际滚了多少。没有这个方法就只用滚轮 */
  scrollCartBy?(deltaY: number, signal?: AbortSignal): Promise<number>
  /** 隐藏的原页才有：scrollAt 就是页面内滚动，用不着落点。没有落点、也没被挡住时照样可以滚 */
  scrollsInPage?: boolean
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
  /**
   * 目标离得远时，要不要按“号码差 × 行距”估出位置直接滚过去，默认要。
   * 关掉就一屏一屏滚（每一屏和上一屏留一行重叠）；估过头一次之后也会自动改成这样
   */
  jump?: boolean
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
  /**
   * 没法滚（列表被遮住、不在屏幕内、滚轮没反应、读不到列表）或者超限。
   * covered = 试过的落点全被挡住；partlyCovered = 有的被挡住、有的在屏幕外，或者认出了百应的保护弹窗。都没有就是没东西挡着
   */
  | { status: 'blocked'; steps: number; detail: string; unreadable?: boolean; covered?: boolean; partlyCovered?: boolean; blockerKind?: PageBlockerKind }
  /** 一键接管 */
  | { status: 'aborted'; steps: number }

/** 总时间 8 秒：引擎等执行结果只等 15 秒，要给后面的点击和回读留出时间 */
export const SEEK_DEFAULTS = { maxSteps: 40, maxTotalMs: 8000, settlePollMs: 100, settleTimeoutMs: 1000 }

/**
 * 给人看的诊断数字：滚了几步、画出几行、各露出多少、滚轮落点试了几个、挡在上面的是什么形状。
 * 只有数量和形状，没有页面上的文字内容。写进失败说明里，出问题时看一眼操作日志就能定位。
 */
export function describeView(view: CartView, steps: number): string {
  const indexes = view.rows.map((r) => r.cartIndex)
  const parts = [`已滚 ${steps} 步`, indexes.length > 0 ? `画出 ${indexes.length} 行（${Math.min(...indexes)}～${Math.max(...indexes)} 号）` : '一行都没读到']
  const d = view.diag
  if (d) {
    parts.push(`整行露出 ${d.full}、露出一部分 ${d.partial}、看不到 ${d.hidden}`)
    parts.push(`滚轮落点试了 ${d.tried} 个：在屏幕外 ${d.outside}、被挡住 ${d.covered}${d.wheelHit ? `，选中的落点上是${d.wheelHit === 'row' ? '商品行' : '包着商品行的容器'}` : '，没有能用的'}`)
    if (d.blocker) parts.push(`挡在上面的是 ${d.blocker}`)
    parts.push(d.window ? `列表露在屏幕里的范围：从 ${d.window.y} 起高 ${d.window.height}` : '列表整个不在屏幕里')
    parts.push(`视口 ${d.viewport.width}×${d.viewport.height}`)
    if (!d.ownScroller) parts.push('没找到列表自己的滚动容器')
  }
  if (view.atStart !== undefined || view.atEnd !== undefined) parts.push(`到顶 ${view.atStart === true ? '是' : '否'}、到底 ${view.atEnd === true ? '是' : '否'}`)
  return parts.join('；')
}

/** 没有滚轮落点时，是不是有东西挡在列表上面：all = 全挡住，some = 挡住一部分，没有就是 undefined */
export function listCover(view: CartView): 'all' | 'some' | undefined {
  const d = view.diag
  if (view.wheelPoint || !d) return undefined
  if (d.covered > 0) return d.outside === 0 ? 'all' : 'some'
  // 行都不在可视区时一个落点都没试过，但行的位置上认出了百应的保护弹窗：也是被挡住
  return d.blockerKind ? 'some' : undefined
}

/** 估着跳的时候，一步最多滚这么多像素 */
const MAX_JUMP_PX = 3000

/** 行距：号码相邻的两行，顶边差多少（取中间值）。算不出来就用行高 */
function pitchOf(view: CartView, fallback: number): number {
  const rows = [...view.rows].sort((a, b) => a.cartIndex - b.cartIndex)
  const gaps: number[] = []
  for (let i = 1; i < rows.length; i++) {
    const d = rows[i]!.rect.y - rows[i - 1]!.rect.y
    if (rows[i]!.cartIndex - rows[i - 1]!.cartIndex === 1 && d > 0) gaps.push(d)
  }
  if (gaps.length === 0) return fallback
  gaps.sort((a, b) => a - b)
  return gaps[Math.floor(gaps.length / 2)]!
}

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
  /** 隐藏的原页：每一步都是页面内滚动 */
  const inPage = bridge.scrollsInPage === true
  /** 上一步是按号码估着跳过去的（不是一屏一屏滚的） */
  let lastWasJump = false
  /** 还让不让估着跳：估过头一次（跳过去发现目标反而在另一边）之后就只一屏一屏找 */
  let jumpsAllowed = options.jump !== false
  /** 滚轮没反应时已经补发过一次了 */
  let retriedWheel = false
  /** 连着几步“位置变了、画出来的行没变” */
  let stale = 0

  /** 没法滚 / 超限：说明后面带上诊断数字 */
  const blocked = (detail: string): SeekResult => {
    const cover = listCover(view)
    const blockerKind = cover ? view.diag?.blockerKind : undefined
    const headline = cover ? formatListCoveredMessage(blockerKind) : detail
    return {
      status: 'blocked', steps, detail: `${headline}（${describeView(view, steps)}）`,
      ...(cover === 'all' ? { covered: true } : cover === 'some' ? { partlyCovered: true } : {}),
      ...(blockerKind ? { blockerKind } : {}),
      ...(view.rows.length === 0 ? { unreadable: true } : {})
    }
  }

  // 第一次读：列表不在屏幕里的话，页面会先把它挪进来（只挪位置）。之后等页面稳定时只看不动
  let view = await bridge.cartView()
  /**
   * 找不到滚轮落点时，已经等过、也试过“把列表挪进屏幕再看一次”了。
   * 隐藏的原页读的时候从不挪页面：列表在屏幕里、画出来的行却都不在可视区，多半是还没重画，第一次也先等一等
   */
  let broughtIn = !(inPage && !!view.diag?.window && !listCover(view))
  for (;;) {
    if (signal.aborted) return { status: 'aborted', steps }
    if (view.rows.length === 0) return blocked('读不到商品列表')
    if (!view.wheelPoint && !broughtIn) {
      // 找不到落点：先再等一会儿（页面可能还在滚、还在加载、还没重画，行暂时被盖着），只看不动
      broughtIn = true
      const deadline = now() + settleTimeoutMs
      while (!view.wheelPoint && now() < deadline) {
        await sleep(settlePollMs, signal)
        if (signal.aborted) return { status: 'aborted', steps }
        view = await bridge.cartView({ passive: true })
        if (signal.aborted) return { status: 'aborted', steps }
      }
      // 还是没有（列表被页面带出了屏幕）：让页面把列表挪进来，再看一次
      if (!view.wheelPoint) view = await bridge.cartView()
      if (!view.wheelPoint) options.onStep?.(`找不到能发滚轮的位置：${describeView(view, steps)}`)
      continue
    }
    /** 没有滚轮落点，但允许页面内滚动：这一步让页面自己滚 */
    const noPoint = !view.wheelPoint
    /** 隐藏的原页：画出来的行都不在可视区、没有东西挡着。行的位置是旧的，往目标大概在的地方滚一下让页面重画 */
    const blind = noPoint && inPage && !listCover(view)
    const stuck = noPoint && !canScript && !blind
    const anchorY = view.wheelPoint?.y ?? (view.diag?.window ? view.diag.window.y + view.diag.window.height / 2 : undefined)
    const indexes = view.rows.map((r) => r.cartIndex)
    const min = Math.min(...indexes)
    const max = Math.max(...indexes)
    const target = view.rows.find((r) => r.cartIndex === cartIndex)

    let delta: number
    let direction: number
    if (target) {
      // 已经画出来了。完全露在屏幕上就行；只露出一部分（或者在屏幕外的缓冲行里）就把它挪到列表中间
      if (target.visible === 'full' || nudges >= 2) return { status: 'found', steps }
      if (stuck) return blocked(LIST_OFFSCREEN_MESSAGE)
      // 整个列表都在屏幕外：隐藏的原页在找按钮时会把这一行挪进来，这里不用滚
      if (anchorY === undefined) return blind ? { status: 'found', steps } : blocked(LIST_OFFSCREEN_MESSAGE)
      delta = target.rect.y + target.rect.height / 2 - anchorY
      if (Math.abs(delta) < 1) return { status: 'found', steps }
      direction = delta > 0 ? 1 : -1
      nudges++
      lastWasJump = false
    } else {
      if (cartIndex > min && cartIndex < max) return { status: 'absent', steps, detail: `${min} 号到 ${max} 号都在，中间没有 ${cartIndex} 号` }
      direction = cartIndex > max ? 1 : -1
      // 上一步往下滚，现在目标反而在上面（或者反过来）：前后的号都看过了，没有它
      if (lastDirection !== 0 && direction !== lastDirection) {
        if (!lastWasJump) return { status: 'absent', steps, detail: `列表里没有 ${cartIndex} 号（前后的号都看过了）` }
        // 上一步是估着跳的，跳过头了（号码不连续之类）：从这里一屏一屏往回找，不再跳
        jumpsAllowed = false
      }
      // 隐藏的原页上行还没重画时，“到头了”不等于看过了头上的行，不下“没有这个号”的结论
      const edgeKnown = !(noPoint && inPage)
      if (edgeKnown && direction > 0 && view.atEnd === true) return { status: 'absent', steps, detail: `列表已经到底，最后是 ${max} 号` }
      if (edgeKnown && direction < 0 && view.atStart === true) return { status: 'absent', steps, detail: `列表已经到顶，最前面是 ${min} 号` }
      if (stuck) return blocked(LIST_OFFSCREEN_MESSAGE)
      const rowHeight = view.rowHeight > 0 ? view.rowHeight : 60
      // 一屏：和上一屏留一行重叠，不会跳过没看过的行
      const page = Math.max(rowHeight / 2, view.visibleHeight - rowHeight)
      // 目标离得远：按“号码差 × 行距”估出它在哪，直接滚到那附近（一行一行滚，53 个商品要滚几十步，会超时）。
      // 估得不准也不要紧：没到就接着滚，过头了就改成一屏一屏往回找
      const edge = view.rows.find((r) => r.cartIndex === (direction > 0 ? max : min))!
      const gap = direction > 0 ? cartIndex - max : min - cartIndex
      const edgeY = edge.rect.y + edge.rect.height / 2
      if (blind) {
        // 旧的行可能在可视区上面，也可能在下面，所以按位置定往哪滚，不按号码大小。估过头过一次就先滚回离目标最近的那一行
        const from = anchorY ?? view.rows.reduce((sum, r) => sum + r.rect.y + r.rect.height / 2, 0) / view.rows.length
        let to = edgeY + (jumpsAllowed ? direction * gap * pitchOf(view, rowHeight) : 0) - from
        // 至少动一行，页面才会重画；已经到头了就往回动一行
        if (Math.abs(to) < rowHeight) to = to < 0 ? -rowHeight : rowHeight
        if (to > 0 ? view.atEnd === true : view.atStart === true) to = to > 0 ? -rowHeight : rowHeight
        delta = Math.max(-MAX_JUMP_PX, Math.min(MAX_JUMP_PX, to))
        lastWasJump = true
      } else {
        const estimate = anchorY === undefined ? 0 : Math.abs(edgeY + direction * gap * pitchOf(view, rowHeight) - anchorY)
        lastWasJump = jumpsAllowed && gap >= 2 && estimate > page
        delta = direction * (lastWasJump ? Math.min(estimate, MAX_JUMP_PX) : page)
      }
    }

    if (steps >= maxSteps) return blocked(`滚了 ${steps} 步还没找到 ${cartIndex} 号，停下了`)
    if (now() - startedAt >= maxTotalMs) return blocked(`找 ${cartIndex} 号花了超过 ${Math.round(maxTotalMs / 1000)} 秒，停下了`)

    // 滚一步
    /** 往哪头滚：到没到头看这一头 */
    const atEdgeOf = (v: CartView): boolean | undefined => (delta > 0 ? v.atEnd : v.atStart)
    const before = signature(view)
    const wheelPoint = view.wheelPoint
    /** 滚之前有没有点得到的行：有的话，滚完要等行重新点得到（有的页面滚动时会让行暂时点不到） */
    const hadVisible = view.rows.some((r) => r.visible !== 'none')
    /** 发一次滚动（滚轮，或者页面内滚动），再等页面把新的行画出来。返回列表动了没有；被接管返回 undefined */
    const scrollOnce = async (useScript: boolean): Promise<boolean | undefined> => {
      try {
        if (inPage) await bridge.scrollAt(wheelPoint ?? { x: 0, y: 0 }, delta, signal)
        else if (useScript || !wheelPoint) await bridge.scrollCartBy!(delta, signal)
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
        // 只看不动：这里要是每次都去挪页面，页面会一直处在“正在滚动”的状态，永远稳定不下来
        view = await bridge.cartView({ passive: true })
        if (signal.aborted) return undefined
        const current = signature(view)
        // 滚之前行都不在可视区的，要等到行重画进可视区才算稳定（整个列表都在屏幕外时等不到，不等）
        const clickable = blind ? !!view.wheelPoint || !view.diag?.window : !hadVisible || view.rows.some((r) => r.visible !== 'none')
        if (current !== before && current === last && clickable) return true
        last = current
        if (now() >= deadline) return current !== before
      }
    }
    steps++
    lastDirection = target ? lastDirection : direction
    options.onStep?.(`第 ${steps} 步：${delta > 0 ? '往下' : '往上'}滚 ${Math.round(Math.abs(delta))} 像素（现在画出的是 ${min}～${max} 号）${lastWasJump && !target ? '，按号码估的位置' : ''}${blind ? '，画出来的行都不在可视区' : ''}${scripted || inPage ? '，页面内滚动' : ''}`)
    let changed = await scrollOnce(scripted || noPoint)
    if (changed === undefined) return { status: 'aborted', steps }
    // 行都不在可视区时，上面已经等过重画了，不再等第二遍
    broughtIn = blind
    let edgeNow = atEdgeOf(view)
    if (!changed && !scripted && (!noPoint || blind) && edgeNow !== true && !retriedWheel) {
      // 滚轮发了、列表没动、又不是到头：再发一次（实测窗口刚露出来时第一下滚轮偶尔会丢）。整个过程只补发一次。
      // 万一第一下只是来得晚、两下都生效了，位置就不准了：按“估着跳”对待，过头了往回找，不下“没有这个号”的结论
      retriedWheel = true
      options.onStep?.(inPage ? '列表没有动，再滚一次' : '滚轮没有反应，再发一次')
      changed = await scrollOnce(false)
      if (changed === undefined) return { status: 'aborted', steps }
      if (!target) lastWasJump = true
      edgeNow = atEdgeOf(view)
    }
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
      const advanced = (direction > 0 ? Math.max(...now2) > max : Math.min(...now2) < min) || (blind && !!view.wheelPoint)
      stale = advanced ? 0 : stale + 1
      if (stale >= 2) return blocked('列表的位置变了，但新的行没有画出来（软件窗口可能最小化或被挡住了，页面没有在刷新）')
    }
    if (!changed) {
      // 滚了没动。知道“已经到头”的话下一轮会按到头处理；否则分不清是到头还是滚轮没起作用
      if (target) return { status: 'found', steps }
      const atEdge = atEdgeOf(view)
      if (atEdge === true) continue
      if (inPage && (blind || atEdge === false)) return blocked('商品列表滚不动（页面内滚动没有反应）')
      if (atEdge === false) return blocked(canScript ? '商品列表滚不动（滚轮和页面内滚动都没有反应）' : '滚轮没有反应，商品列表没有动（软件窗口最小化或被挡住的时候滚不了，把窗口露出来再试）')
      return { status: 'absent', steps, detail: `列表滚不动了，${direction > 0 ? `最后是 ${max} 号` : `最前面是 ${min} 号`}` }
    }
  }
}
