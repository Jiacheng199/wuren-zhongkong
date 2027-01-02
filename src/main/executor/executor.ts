/**
 * 页面执行器：把引擎交来的动作变成页面上的一次点击，并回读确认。
 *
 * 每个动作的步骤：读页面 →（目标商品没画出来就滚动列表去找，见 ./seek）→ 找元素 → 核对元素上的文字 → 点击 → 重新读页面确认结果。
 * - 任何一步对不上就不点，如实返回原因。
 * - signal 中止（一键接管）后不再发任何点击。
 * - 失败不重试：福袋和券重复发放要花钱；“讲解”是开关式按钮，页面只是反应慢的时候再点一次会把讲解又关掉。
 *   （讲解可以用 explainRetries 打开重试，默认 0。）
 * - 续弹（explainPop，持续讲解用）：只点正在讲解的那一行的“弹出讲解卡”。那一行不在讲解中就不点、返回失败；
 *   点前核对按钮上的字正好是“弹出讲解卡”、坐标处最上面一层就是它；点完读两次，那一行两次都还在讲解中才算成功。
 *   要滚动列表才看得到那一行时：运营刚动过页面（滚轮、按下鼠标）就先等一等，等不到就这次不弹；
 *   滚过去点完再滚回原来的位置（这个动作每隔一段时间自动来一次，不能每次都把运营正在看的位置挪走）。
 * - 回复评论（replyComment）见 ./reply：点回复框、输入文字、核对、按回车、回读评论列表。
 * - 改价（flashStart / flashEnd）见 ./flash：打开改价窗口、用真实键盘填价格和库存、保存、回读。
 *   真实页面的改价入口还没有规则；没有规则时会返回“找不到改价按钮”，不会点任何东西。
 */
import { matchesPageTarget, type CartItem, type GrantItem, type LocateResult, type LocateTarget, type PageBridge, type PageSnapshot, type Rect } from '@shared/adapter'
import type { ActionExecutor, ExecResult, ReplyGuard } from '@shared/engine'
import type { ActionRecord } from '@shared/types'
import { runFlash, type FlashBridge } from './flash'
import { runReply, type ReplyBridge } from './reply'
import { listCover, seekCartRow, type SeekBridge, type SeekOptions } from './seek'
import type { LocateResultEx, PageBlockerKind } from '../../preload/page/protocol'
import { formatCoveredMessage } from './blockerMessage'
import { ButtonMovedError, PageNotReadyError } from './pageNotReady'

/** 执行器需要的桥：clickAt 可以多收一个 signal（createPageBridge 返回的桥支持） */
export type ExecutorBridge = Pick<PageBridge, 'locate'> & {
  /** 后台讲解的桥在点之前读到两行同时在讲会等一小会儿，signal 用来立刻打断 */
  getSnapshot(signal?: AbortSignal): Promise<PageSnapshot>
  clickAt(rect: Rect, signal?: AbortSignal): Promise<void>
} & Partial<Pick<FlashBridge, 'readForm' | 'typeText'>> &
  /** 有这几个方法才能回复评论 */
  Partial<Pick<ReplyBridge, 'readInput' | 'readComments' | 'verifyReplyInput' | 'insertText' | 'pressEnter' | 'pressKey' | 'watchTips' | 'leaveMouse'>> &
  /** 有这两个方法，目标商品没画出来（虚拟列表）时会滚动列表去找；没有就只看已经画出来的行 */
  Partial<SeekBridge>

export interface ExecutorOptions {
  bridge: ExecutorBridge
  /** 两页仍共用同一个执行队列和点击间隔。 */
  backgroundAction?: (record: ActionRecord, signal: AbortSignal, run: (bridge: ExecutorBridge, signal: AbortSignal) => Promise<ExecResult>) => Promise<ExecResult>
  /** 点击后最多等多久让页面变过来，毫秒 */
  verifyTimeoutMs?: number
  /** 回读的间隔，毫秒 */
  verifyPollMs?: number
  /** 两次点击的最小间隔，毫秒。不会低于 1000 */
  minClickIntervalMs?: number
  /**
   * 讲解点了没反应时最多再点几次，默认 0（不重试）。福袋和券永远不重试。
   * 注意：“讲解”是开关。页面如果只是反应慢，第二次点击会把它关掉；打开重试前要想清楚。
   */
  explainRetries?: number
  /** 按钮上应该写着什么字才允许点 */
  expectedText?: { explain?: string[]; explainPop?: string[]; grant?: string[]; editPrice?: string[]; save?: string[]; cancel?: string[] }
  /** 回复评论（replyComment） */
  reply?: {
    /** 回复框的提示语里必须有其中一个，默认 ['回复观众', '发评'] */
    acceptPlaceholder?: string[]
    /** 提示语里有其中一个就绝不往里填，默认 ['主播']（“给主播发消息”的输入框） */
    refusePlaceholder?: string[]
    /** 点击、输入之后等页面反应最多多久，毫秒，默认 1000 */
    settleTimeoutMs?: number
    /** 按回车之后等“回复框清空、评论列表里出现这条”最多多久，毫秒，默认 5000（引擎等执行结果只等 15 秒） */
    confirmTimeoutMs?: number
  }
  /**
   * 目标在屏幕里、但页面暂时不收点击（列表刚滚完，整层还锁着），或者被弹窗、浮层挡住时，最多等多久，毫秒，默认 5000。
   * 只看不动，一能点就点；弹窗由运营关，软件不去关。
   * 续弹最多等 3000（下一轮还会再来）。前面滚动找行已经花了很久时会相应缩短，给点击和回读留时间
   */
  blockedWaitMs?: number
  /** 续弹（explainPop）要滚动列表时的规矩 */
  pop?: {
    /** 运营动过页面之后多久之内不滚动列表，毫秒，默认 5000 */
    quietMs?: number
    /** 为了等运营停手最多等多久，毫秒，默认 3000。等不到这次就不弹 */
    quietMaxWaitMs?: number
    /** 滚动找行最多花多久，毫秒，默认 6000（引擎等执行结果只等 15 秒，要留出点击、回读、滚回去的时间） */
    seekMaxTotalMs?: number
    /**
     * “弹出讲解卡”是灰的（页面暂时不让弹）时：这次不点，记成“跳过”（不算失败，持续讲解照常往下走）。
     * 同一个商品连着灰这么多次以后改成失败（引擎连续 2 次失败就停掉持续讲解并告警），默认 6 次
     */
    disabledSkipLimit?: number
  }
  /**
   * 改价前核对标题用：返回配置里这个商品的标题（集成时从本场配置的商品表里按 productId / cartIndex 查）。
   * 不传就只核对序号和商品编号。
   */
  expectedTitle?: (record: ActionRecord) => string | undefined
  /** 滚动找行的上限（步数、总时间、每步等多久），见 ./seek */
  seek?: Pick<SeekOptions, 'maxSteps' | 'maxTotalMs' | 'settlePollMs' | 'settleTimeoutMs' | 'scriptFallback' | 'jump'>
  now?: () => number
  /** 每一步的记录（调试和日志用） */
  onStep?: (step: ExecStep) => void
  /**
   * 接管中是否允许软件覆盖运营在百应页面上的手动操作（RD-0081）。
   * 为 true 时，续弹滚动前与轻滚解除锁定时不因运营刚动过页面而跳过/退让。
   */
  overrideManualWhileRunning?: () => boolean
  /**
   * 要点的按钮（或者整个商品列表）被弹窗、浮层压着，没有点。后台操作页用它把页面调出来给运营看。
   * 只是“不在屏幕内”的不调：那种先滚动列表去找，找不到是普通的失败。
   */
  onCovered?: (info: CoveredInfo) => void
}

export interface CoveredInfo {
  recordId: string
  /** 给人看的目标名：“3 号商品的讲解按钮”，整个列表被挡住时是“商品列表” */
  label: string
  cartIndex?: number
  /** 挡在上面的东西的形状（标签、class、大小、字数；不带文字内容） */
  blocker?: string
  /** 挡在上面的元素属于已知平台保护弹窗时的脱敏枚举标识（不带任何原文） */
  blockerKind?: PageBlockerKind
}

export interface ExecStep {
  recordId: string
  step: 'snapshot' | 'scroll' | 'locate' | 'click' | 'type' | 'verify' | 'done'
  detail: string
}

const DEFAULTS = { verifyTimeoutMs: 3000, verifyPollMs: 250, minClickIntervalMs: 1000, explainRetries: 0, popQuietMs: 5000, popQuietMaxWaitMs: 3000, popSeekMaxTotalMs: 6000, blockedWaitMs: 5000, popBlockedWaitMs: 3000, blockedNudgeAfterMs: 4000, blockedLatestMs: 10_000, listCoveredLatestMs: 6000, replySettleTimeoutMs: 1000, replyConfirmTimeoutMs: 5000 }
/** “弹出讲解卡”在规则 cart.buttons 里的名字（和 src/preload/page/rules.ts 的 CART_EXPLAIN_POP 一致） */
const POP_BUTTON = 'explainPop'
/** 页面一直不收点击时，让列表滚的那一小下，像素 */
const NUDGE_PX = 40
/** 点之前核对发现按钮只是挪了位置（一下都没点）：最多重新找这么多次 */
const MOVED_RETRIES = 2
const seconds = (ms: number): string => String(Math.round(ms / 100) / 10)
const squash = (s: string | undefined): string => (s ?? '').replace(/\s+/g, '')

const fail = (detail: string): ExecResult => ({ ok: false, verified: false, detail })

/** 正在讲解的行。切换商品时页面会短暂同时亮着新旧两行，所以可能不止一行 */
export const explainingRows = (snap: Pick<PageSnapshot, 'cart'>): CartItem[] => snap.cart.filter((c) => c.explaining)
/** “1、5 号” */
export const rowNames = (rows: CartItem[]): string => `${rows.map((c) => c.cartIndex).join('、')} 号`

/** 可以被 signal 打断的等待；被打断时立刻返回 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

/** 一个动作在页面上“是什么、点哪里、怎样算成功” */
interface Plan {
  target: LocateTarget
  /** 给人看的目标名：“3 号商品的讲解按钮” */
  label: string
  expectedText: string[]
  retries: number
  /** 点之前检查页面状态：返回 ExecResult 表示不用点了（已经是目标状态，或者不能点） */
  precheck(snap: PageSnapshot): ExecResult | undefined
  /** 点之后页面是不是已经变成了目标状态 */
  achieved(snap: PageSnapshot): boolean
  successDetail: string
  /** 目标在购物车的第几号（有的话，没画出来时先滚动列表去找） */
  cartIndex?: number
  /** 点完要连续读到两次目标状态才算成功（续弹：防止“刚点完还没变、过一会儿讲解被关掉”） */
  confirmTwice?: boolean
  /** 点完没读到目标状态时的说明，按最后一次读到的页面写（不写或返回 undefined 就用通用的那句） */
  mismatchDetail?(snap: PageSnapshot): string | undefined
  /**
   * 自动、定期发生的动作（续弹）：要滚动列表时先看运营是不是刚动过页面，滚过去做完要滚回原位置；
   * 滚动找行的时间上限也更短。
   */
  courteous?: boolean
}

export function createExecutor(options: ExecutorOptions): ActionExecutor {
  const now = options.now ?? Date.now
  const verifyTimeoutMs = options.verifyTimeoutMs ?? DEFAULTS.verifyTimeoutMs
  const verifyPollMs = options.verifyPollMs ?? DEFAULTS.verifyPollMs
  const minClickIntervalMs = Math.max(1000, options.minClickIntervalMs ?? DEFAULTS.minClickIntervalMs)
  const explainRetries = Math.max(0, options.explainRetries ?? DEFAULTS.explainRetries)
  const explainText = (options.expectedText?.explain ?? ['讲解']).map(squash)
  const grantText = (options.expectedText?.grant ?? ['发放']).map(squash)
  const popText = (options.expectedText?.explainPop ?? ['弹出讲解卡']).map(squash)
  const popQuietMs = Math.max(0, options.pop?.quietMs ?? DEFAULTS.popQuietMs)
  const popQuietMaxWaitMs = Math.max(0, options.pop?.quietMaxWaitMs ?? DEFAULTS.popQuietMaxWaitMs)
  const popSeekMaxTotalMs = options.pop?.seekMaxTotalMs ?? DEFAULTS.popSeekMaxTotalMs
  const blockedWaitMs = options.blockedWaitMs ?? DEFAULTS.blockedWaitMs
  const disabledSkipLimit = Math.max(0, options.pop?.disabledSkipLimit ?? 6)
  const overrideManual = () => options.overrideManualWhileRunning?.() === true
  /** 每个商品的“弹出讲解卡”连着灰了几次（点成功或者按钮恢复了就清零） */
  const disabledStreak = new Map<number, number>()
  /** 续弹：同一个商品连着几次赶上页面不收点击、被弹窗挡住，或者点之前核对没通过。和上面一样，前 disabledSkipLimit 次跳过，之后算失败 */
  const blockedStreak = new Map<number, number>()

  let lastClickAt = -Infinity
  /** 一次只做一个动作 */
  let queue: Promise<unknown> = Promise.resolve()

  function plan(record: ActionRecord): Plan | ExecResult {
    const pin = record.pageTarget
    const targetCheck = pin ? { pageTarget: pin } : {}
    const matchesRow = (item: CartItem): boolean => !pin || matchesPageTarget(pin, item)
    /** 只剩目标这一行在讲。新旧两行都亮着是还没切换完，不算 */
    const onlyExplaining = (snap: PageSnapshot): boolean => {
      const on = explainingRows(snap)
      return on.length === 1 && on[0]!.cartIndex === record.cartIndex && matchesRow(on[0]!) && snap.cart.filter((c) => c.cartIndex === record.cartIndex).length === 1
    }
    const waited = `等了 ${seconds(verifyTimeoutMs)} 秒页面`
    switch (record.kind) {
      case 'explain': {
        const cartIndex = record.cartIndex
        if (cartIndex === undefined) return fail('讲解动作没有带商品序号')
        const find = (snap: PageSnapshot): CartItem[] => snap.cart.filter((c) => c.cartIndex === cartIndex)
        return {
          target: { type: 'explainButton', cartIndex, ...targetCheck },
          cartIndex,
          label: `${cartIndex} 号商品的“讲解”按钮`,
          expectedText: explainText,
          retries: explainRetries,
          precheck(snap) {
            const items = find(snap)
            if (items.length === 0) return fail(`购物车里没有 ${cartIndex} 号商品`)
            if (items.length > 1) return fail(`购物车里有 ${items.length} 个 ${cartIndex} 号商品，不知道该点哪个`)
            const item = items[0]!
            if (!matchesRow(item)) return fail(`${cartIndex} 号的页面标识或标题变了，无法确认还是同一件商品，没有点`)
            if (record.productId && item.productId && record.productId !== item.productId) return fail(`${cartIndex} 号现在是另一个商品（页面上的商品编号和配置的对不上），没有点`)
            // 已经在讲解：再点一下会变成“取消讲解”，所以不点
            if (item.explaining) return { ok: true, verified: true, detail: `${cartIndex} 号已经在讲解中，没有重复点击` }
            return undefined
          },
          achieved: onlyExplaining,
          mismatchDetail(snap) {
            const on = explainingRows(snap)
            if (on.length > 1) return `点了 ${cartIndex} 号的“讲解”，但${waited}还是同时显示 ${rowNames(on)}在讲解`
            if (on.length === 1 && on[0]!.cartIndex !== cartIndex) return `点了 ${cartIndex} 号的“讲解”，但${waited}显示在讲解的是 ${rowNames(on)}`
            return undefined
          },
          successDetail: `已点击 ${cartIndex} 号“讲解”，页面显示讲解中`
        }
      }
      case 'explainPop': {
        const cartIndex = record.cartIndex
        if (cartIndex === undefined) return fail('续弹动作没有带商品序号')
        const find = (snap: PageSnapshot): CartItem[] => snap.cart.filter((c) => c.cartIndex === cartIndex)
        return {
          target: { type: 'cartButton', cartIndex, button: POP_BUTTON, ...targetCheck } as unknown as LocateTarget,
          cartIndex,
          label: `${cartIndex} 号商品的“弹出讲解卡”按钮`,
          expectedText: popText,
          // 永远不重试：点了没反应时再点一次没有意义，下一次到点引擎会再发
          retries: 0,
          precheck(snap) {
            const items = find(snap)
            if (items.length === 0) return fail(`购物车里没有 ${cartIndex} 号商品`)
            if (items.length > 1) return fail(`购物车里有 ${items.length} 个 ${cartIndex} 号商品，不知道该点哪个`)
            const item = items[0]!
            if (!matchesRow(item)) return fail(`${cartIndex} 号的页面标识或标题变了，无法确认还是同一件商品，没有点`)
            if (record.productId && item.productId && record.productId !== item.productId) return fail(`${cartIndex} 号现在是另一个商品（页面上的商品编号和配置的对不上），没有点`)
            // 不在讲解中的行没有“弹出讲解卡”；这时绝不能去点别的按钮
            if (!item.explaining) return fail(`${cartIndex} 号现在不在讲解中，没有点“弹出讲解卡”`)
            return undefined
          },
          achieved: onlyExplaining,
          confirmTwice: true,
          mismatchDetail(snap) {
            const on = explainingRows(snap)
            return on.length > 1
              ? `点了 ${cartIndex} 号的“弹出讲解卡”，但${waited}还是同时显示 ${rowNames(on)}在讲解`
              : `点了 ${cartIndex} 号的“弹出讲解卡”，但回读时 ${cartIndex} 号不在讲解中了`
          },
          successDetail: `已点击 ${cartIndex} 号“弹出讲解卡”，页面仍显示讲解中`,
          courteous: true
        }
      }
      case 'grantLuckyBag':
      case 'grantCoupon': {
        const kind = record.kind === 'grantLuckyBag' ? 'luckyBag' : 'coupon'
        const kindName = kind === 'luckyBag' ? '福袋' : '优惠券'
        const name = record.targetName
        if (!name) return fail(`发放${kindName}的动作没有带名称`)
        const find = (snap: PageSnapshot): GrantItem[] => snap.grants.filter((g) => g.kind === kind && squash(g.name) === squash(name))
        return {
          target: { type: 'grantButton', kind, name },
          label: `${kindName}“${name}”的“发放”按钮`,
          expectedText: grantText,
          retries: 0,
          precheck(snap) {
            const items = find(snap)
            if (items.length === 0) return fail(`页面上没有名叫“${name}”的${kindName}`)
            if (items.length > 1) return fail(`页面上有 ${items.length} 个名叫“${name}”的${kindName}，不知道该发哪个`)
            if (!items[0]!.available) return fail(`${kindName}“${name}”现在不是可发放状态，没有点`)
            return undefined
          },
          achieved: (snap) => find(snap).length === 1 && !find(snap)[0]!.available,
          successDetail: `已点击${kindName}“${name}”的“发放”，页面显示已发放`
        }
      }
      default:
        return fail('这个动作不需要在页面上操作')
    }
  }

  async function run(record: ActionRecord, signal: AbortSignal, replyGuard?: ReplyGuard, bridge = options.bridge): Promise<ExecResult> {
    const step = (name: ExecStep['step'], detail: string): void => options.onStep?.({ recordId: record.id, step: name, detail })
    const aborted = (clicked: boolean): ExecResult => fail(clicked ? '已点击，但回读确认前被中止（一键接管），结果未确认' : '已中止（一键接管），没有点击')

    if (record.kind === 'replyComment') {
      const { readInput, readComments, insertText, pressEnter, pressKey } = bridge
      if (!readInput || !readComments || !insertText || !pressEnter || !pressKey) return fail('页面桥不支持键盘输入，不能回复评论')
      return runReply(
        {
          replyGuard,
          bridge: {
            getSnapshot: () => bridge.getSnapshot(),
            locate: (t) => bridge.locate(t as never),
            clickAt: (r, s) => bridge.clickAt(r, s),
            readInput: (k) => readInput(k),
            readComments: () => readComments(),
            watchTips: async (ms) => bridge.watchTips?.(ms),
            verifyReplyInput: bridge.verifyReplyInput,
            insertText,
            pressEnter,
            pressKey,
            ...(bridge.leaveMouse ? { leaveMouse: () => bridge.leaveMouse!() } : {})
          },
          now,
          verifyPollMs,
          settleTimeoutMs: options.reply?.settleTimeoutMs ?? DEFAULTS.replySettleTimeoutMs,
          confirmTimeoutMs: options.reply?.confirmTimeoutMs ?? DEFAULTS.replyConfirmTimeoutMs,
          waitClickSlot: (s) => sleep(lastClickAt + minClickIntervalMs - now(), s),
          noteClick: () => void (lastClickAt = now()),
          sleep,
          step,
          accept: options.reply?.acceptPlaceholder ?? ['回复观众', '发评'],
          refuse: options.reply?.refusePlaceholder ?? ['主播']
        },
        record,
        signal
      )
    }
    if (record.kind === 'flashStart' || record.kind === 'flashEnd') {
      const { readForm, typeText, pressKey } = bridge
      if (!readForm || !typeText || !pressKey) return fail('页面桥不支持键盘输入，不能改价')
      return runFlash(
        {
          bridge: { getSnapshot: () => bridge.getSnapshot(), locate: (t) => bridge.locate(t as never), clickAt: (r, s) => bridge.clickAt(r, s), readForm: (k) => readForm(k), typeText: (t, s) => typeText(t, s), pressKey: (k, n, s) => pressKey(k, n, s) },
          now,
          verifyTimeoutMs,
          verifyPollMs,
          waitClickSlot: (s) => sleep(lastClickAt + minClickIntervalMs - now(), s),
          noteClick: () => void (lastClickAt = now()),
          sleep,
          step,
          expectedTitle: (r) => options.expectedTitle?.(r),
          texts: { edit: options.expectedText?.editPrice ?? ['改价'], save: options.expectedText?.save ?? ['保存'], cancel: options.expectedText?.cancel ?? ['取消'] }
        },
        record,
        signal
      )
    }
    if (signal.aborted) return aborted(false)
    const startedAt = now()
    const planned = plan(record)
    if ('ok' in planned) return planned
    const p: Plan = planned

    // 列表读取异常由页面监测单独告警，续弹等下一轮重新核对商品；普通讲解一下都没点，不锁去重、不退档。
    const unreadableCart = (reason = '暂时读不到商品列表'): ExecResult => ({
      ...fail(`${reason}，无法核对 ${p.cartIndex} 号商品，没有点`),
      ...(record.reason.type === 'keepExplain' ? { skipped: true } : clicks === 0 ? { pageBusy: true } : {})
    })

    let clicks = 0
    /** 点了，但等到超时页面还不是目标状态 */
    const mismatch = (snap: PageSnapshot): ExecResult =>
      fail(p.mismatchDetail?.(snap) ?? `点了 ${p.label}，但 ${seconds(verifyTimeoutMs)} 秒内页面没有变成预期状态${clicks > 1 ? `（共点了 ${clicks} 次）` : ''}`)
    /** 被挡住了：告诉外面（后台操作页要把页面调出来），回调出错不影响执行结果 */
    const covered = (info: Omit<CoveredInfo, 'recordId'>): void => {
      try {
        options.onCovered?.({ recordId: record.id, ...info })
      } catch (e) {
        console.error('[executor] onCovered 出错:', e)
      }
    }
    /**
     * 点不了是因为页面这会儿不让点（整层锁着、被弹窗挡住），一下都没点：不是“点了对不上”。
     * 续弹前几次跳过，下一轮再试；别的动作（包括运营自己要求的再弹一次）标 pageBusy，引擎照常告警，但不计入连续失败
     */
    const pageBusy = (detail: string): ExecResult => {
      if (record.reason.type === 'keepExplain' && p.cartIndex !== undefined) {
        const n = (blockedStreak.get(p.cartIndex) ?? 0) + 1
        blockedStreak.set(p.cartIndex, n)
        return { ...fail(detail), ...(n <= disabledSkipLimit ? { skipped: true } : {}) }
      }
      return { ...fail(detail), ...(clicks === 0 ? { pageBusy: true } : {}) }
    }
    /** 运营这一秒里动过页面（多半正在关弹窗）：先不去找按钮，免得和运营抢着挪列表 */
    const operatorActive = async (): Promise<boolean> => {
      if (overrideManual() || p.cartIndex === undefined || !bridge.cartView) return false
      const ago = (await bridge.cartView({ passive: true })).operatorInputAgoMs
      return ago !== undefined && ago < 1000
    }
    /** 整个商品列表被弹窗挡住：只看不动，等它露出来。每个动作只等一次 */
    let listWaitMs: number | undefined
    const waitListUncovered = async (): Promise<boolean> => {
      if (listWaitMs !== undefined) return false
      const from = now()
      const latest = Math.min(from + (p.courteous ? Math.min(DEFAULTS.popBlockedWaitMs, blockedWaitMs) : blockedWaitMs), startedAt + DEFAULTS.listCoveredLatestMs)
      listWaitMs = 0
      while (now() < latest) {
        await sleep(150, signal)
        if (signal.aborted) return false
        const view = await bridge.cartView!({ passive: true })
        listWaitMs = now() - from
        if (view.wheelPoint) return true
        // 隐藏的原页不用等落点，挡着的东西没了就接着找
        if (bridge.scrollsInPage && !listCover(view)) return true
      }
      return false
    }
    /** 这个动作已经滚动找过一次了（只找一次）；已经把目标行挪到中间过一次了（只挪一次） */
    let sought = false
    let nudged = false
    /** 点之前为了等页面恢复收点击花了多久（写进操作日志，用来看真实页面要锁多久） */
    let slowMs = 0
    /** 让列表轻轻滚一小下。运营刚动过页面、找不到落点就不滚 */
    const nudgeList = async (s: AbortSignal): Promise<void> => {
      if (p.cartIndex === undefined || !bridge.cartView || !bridge.scrollAt) return
      const view = await bridge.cartView({ passive: true })
      if (s.aborted || !view.wheelPoint) return
      if (!overrideManual() && view.operatorInputAgoMs !== undefined && view.operatorInputAgoMs < 2000) return
      step('scroll', '页面一直不收点击，把列表轻轻滚一小下再看')
      await bridge.scrollAt(view.wheelPoint, view.atEnd === true ? -NUDGE_PX : NUDGE_PX, s)
    }
    /** 续弹：滚动之前列表的位置（做完要滚回去）、什么时候开始滚的 */
    let scrolledFrom: number | undefined
    let scrollStartedAt = 0
    const seekRow = (cartIndex: number): ReturnType<typeof seekCartRow> =>
      seekCartRow({ cartView: (view) => bridge.cartView!(view), scrollAt: (point, delta, s) => bridge.scrollAt!(point, delta, s), ...(bridge.scrollCartBy ? { scrollCartBy: (delta, s) => bridge.scrollCartBy!(delta, s) } : {}), ...(bridge.scrollsInPage ? { scrollsInPage: true } : {}) }, cartIndex, signal, {
        ...options.seek,
        ...(p.courteous ? { maxTotalMs: popSeekMaxTotalMs } : {}),
        now,
        sleep,
        onStep: (detail) => step('scroll', detail)
      })

    /**
     * 续弹要滚动列表之前：目标行已经整行露着就不用滚（返回 'visible'）；运营刚动过页面就等一等，
     * 等不到就这次不弹（返回失败）；可以滚了就记下现在的位置（返回 'go'）。别的动作直接 'go'。
     */
    const beforeScroll = async (cartIndex: number): Promise<'go' | 'visible' | ExecResult> => {
      if (!p.courteous) return 'go'
      let view = await bridge.cartView!({ passive: true })
      if (signal.aborted) return aborted(false)
      if (view.rows.find((r) => r.cartIndex === cartIndex)?.visible === 'full') return 'visible'
      if (!overrideManual()) {
        const deadline = now() + popQuietMaxWaitMs
        while (view.operatorInputAgoMs !== undefined && view.operatorInputAgoMs < popQuietMs) {
          if (now() >= deadline) {
            step('scroll', `运营 ${Math.round(view.operatorInputAgoMs / 100) / 10} 秒前动过页面，这次不滚动`)
            // skipped：这次是让着运营没去做，不是页面出了问题（@shared/engine 的 ExecResult 里还没有这个字段）
            return { ...fail(`运营刚动过页面，这次没有滚动列表去点 ${cartIndex} 号的“弹出讲解卡”`), skipped: true } as ExecResult
          }
          await sleep(Math.min(500, popQuietMs - view.operatorInputAgoMs, Math.max(1, deadline - now())), signal)
          if (signal.aborted) return aborted(false)
          view = await bridge.cartView!({ passive: true })
          if (signal.aborted) return aborted(false)
        }
      }
      if (scrolledFrom === undefined && view.scrollTop !== undefined) {
        scrolledFrom = view.scrollTop
        scrollStartedAt = now()
      }
      return 'go'
    }

    /** 续弹做完（不管成没成）：把列表滚回原来的位置。被接管了、或者运营在这期间自己动了页面，就不滚 */
    const restoreScroll = async (): Promise<void> => {
      if (scrolledFrom === undefined) return
      try {
        for (let i = 0; i < 3; i++) {
          if (signal.aborted) return
          const view = await bridge.cartView!({ passive: true })
          if (signal.aborted || view.scrollTop === undefined) return
          const delta = scrolledFrom - view.scrollTop
          if (Math.abs(delta) < 2) return step('scroll', '列表已经滚回原来的位置')
          if (view.operatorInputAgoMs !== undefined && view.operatorInputAgoMs < now() - scrollStartedAt) return step('scroll', '运营自己动了页面，不滚回去')
          if (!view.wheelPoint) return step('scroll', '列表被遮住了，没法滚回原来的位置')
          await bridge.scrollAt!(view.wheelPoint, delta, signal)
          await sleep(200, signal)
        }
        step('scroll', '没能把列表滚回原来的位置')
      } catch (error) {
        step('scroll', `滚回原来的位置时出错：${error instanceof Error ? error.message : String(error)}`)
      }
    }

    let result: ExecResult
    try {
      result = await perform()
    } catch (error) {
      if (!(error instanceof PageNotReadyError) || signal.aborted) throw error
      // 已经点过的不能当成“页面暂时不行、跳过”：要如实报没能确认
      result = clicks > 0 ? fail(`已经点了${p.label}，但没能确认结果：${error.message}`) : pageBusy(`${error.message}，没有点`)
    }
    await restoreScroll()
    return result

    async function perform(): Promise<ExecResult> {
    /** 点之前核对发现按钮挪了位置，已经重新找过几次 */
    let moved = 0
    for (let attempt = 0; ; attempt++) {
      // 1. 读页面
      let snap: PageSnapshot
      try {
        snap = await bridge.getSnapshot(signal)
      } catch (error) {
        if (signal.aborted) return aborted(clicks > 0)
        throw error
      }
      if (signal.aborted) return aborted(clicks > 0)
      step('snapshot', `页面 ${snap.page}，购物车 ${snap.cart.length} 个，福袋和券 ${snap.grants.length} 个`)
      if (!snap.loggedIn || snap.page === 'login') return fail('登录已失效，请重新登录')
      if (snap.page !== 'liveConsole') {
        const res = fail('当前不在直播中控台页面')
        return record.kind === 'explain' && clicks === 0 ? { ...res, pageBusy: true } : res
      }
      // 1.5 目标商品没画出来（虚拟列表只画屏幕附近的行）：滚动列表去找，找到了从头再读一次
      const seekable = p.cartIndex !== undefined && clicks === 0 && !!bridge.cartView && !!bridge.scrollAt && snap.cart.length > 0
      const present = p.cartIndex !== undefined && snap.cart.some((c) => c.cartIndex === p.cartIndex)
      if (p.cartIndex !== undefined && clicks === 0 && !present && (snap.missing.includes('cart') || snap.missing.includes('cart.index'))) {
        return unreadableCart()
      }
      if (seekable && !present && !sought) {
        sought = true
        const ready = await beforeScroll(p.cartIndex!)
        if (typeof ready === 'object') return ready
        const seek = await seekRow(p.cartIndex!)
        if (seek.status === 'aborted' || signal.aborted) return fail(seek.steps > 0 ? '已中止（一键接管），列表滚到一半停下了，没有点击' : '已中止（一键接管），没有点击')
        if (seek.status === 'absent') return fail(`购物车里没有 ${p.cartIndex} 号商品（${seek.detail}）`)
        if (seek.status === 'blocked') {
          if (seek.unreadable) return unreadableCart(seek.detail)
          if (seek.covered) {
            if (await waitListUncovered()) {
              step('scroll', `商品列表露出来了（等了 ${seconds(listWaitMs ?? 0)} 秒），接着找 ${p.cartIndex} 号`)
              slowMs += listWaitMs ?? 0
              sought = false
              attempt--
              continue
            }
            if (signal.aborted) return aborted(false)
            covered({ label: '商品列表', cartIndex: p.cartIndex!, ...(seek.blockerKind ? { blockerKind: seek.blockerKind } : {}) })
            if (seek.blockerKind === 'idleProtection') {
              return pageBusy(formatCoveredMessage({ label: '商品列表', waitedSec: seconds(listWaitMs ?? 0), blockerKind: seek.blockerKind }))
            }
            return pageBusy(`没找到 ${p.cartIndex} 号商品：${seek.detail}，等了 ${seconds(listWaitMs ?? 0)} 秒还是不行，没有点。要是页面上有弹窗，请先关掉`)
          }
          const why = `没找到 ${p.cartIndex} 号商品：${seek.detail}，没有点`
          // 没有东西挡着，只是这会儿滚不到：一下都没点，是页面暂时不行。续弹前几次跳过；隐藏原页上的讲解只算这一次没成
          if (!seek.partlyCovered && (p.courteous || bridge.scrollsInPage)) return pageBusy(why)
          return fail(why)
        }
        step('scroll', `滚了 ${seek.steps} 步，${p.cartIndex} 号已经在屏幕上`)
        attempt--
        continue
      }
      const pre = p.precheck(snap)
      if (pre) {
        // 重试时发现已经成功：是上一次点击生效得晚。新旧两行还都亮着不算成功，也不再点
        if (clicks > 0 && pre.ok) return p.achieved(snap) ? { ok: true, verified: true, detail: p.successDetail } : mismatch(snap)
        return clicks > 0 ? fail(`点击后页面状态不对：${pre.detail ?? ''}`) : pre
      }
      // 1.6 目标行画出来了，但没完全露在屏幕上（卡在列表边上，或者在屏幕外的缓冲行里）：用滚轮把它挪到列表中间
      if (seekable && present && !nudged) {
        nudged = true
        const ready = await beforeScroll(p.cartIndex!)
        if (typeof ready === 'object') return ready
        if (ready === 'go') {
          const seek = await seekRow(p.cartIndex!)
          if (seek.status === 'aborted' || signal.aborted) return fail(seek.steps > 0 ? '已中止（一键接管），列表滚到一半停下了，没有点击' : '已中止（一键接管），没有点击')
          if (seek.status === 'blocked' && seek.unreadable) return unreadableCart(seek.detail)
          // 挪过了：位置变了，从头再读一次。挪不了（列表被遮住等）就照常往下走，由下面的“找元素”如实报告
          if (seek.steps > 0) {
            attempt--
            continue
          }
        }
      }

      // 限速等待放在定位之前，以免等完还拿旧行的坐标点。
      await sleep(lastClickAt + minClickIntervalMs - now(), signal)
      if (signal.aborted) return aborted(clicks > 0)
      // 2. 找元素，核对文字
      let found: LocateResultEx = await bridge.locate(p.target)
      // 点不到：刚滚完列表、页面正在刷新时常有，等一等再看，一能点就往下走。
      // - 不在屏幕内：最多 1.5 秒；
      // - 在屏幕里、但整层暂时不收点击（blocked）：多等一会儿。2026-12-17 直播里超过 1.5 秒，4 号、7 号都没点成。
      //   等的时候只看不动（locate 对这种情况也不挪页面）；满 4 秒还不恢复才轻轻滚一小下再看，只滚一次。
      //   不能滚早了：本来快恢复的，一滚又要从头等
      //   （有的列表靠“滚动停下”的计时来恢复，计时丢了要再滚一下才会重新开始）。
      // - 被弹窗、浮层挡住（covered）：也多等一会儿，等它自己消失或者运营关掉。软件不去关弹窗，也不轻滚。
      //   2026-12-17 直播里 4 号被弹窗挡住，一看到就算失败，连着 2 次把整场的直接讲解停掉了。
      // 按钮是灰的不等（等也没用，按下面的规矩处理）
      const transient = (f: LocateResultEx): boolean => f.found && !f.visible && !f.disabled
      const patient = (f: LocateResultEx): boolean => f.hidden === 'blocked' || f.hidden === 'covered'
      let waitedMs = 0
      if (transient(found) && clicks === 0) {
        const from = now()
        const limit = p.courteous ? Math.min(DEFAULTS.popBlockedWaitMs, blockedWaitMs) : blockedWaitMs
        const latest = Math.max(from + 1500, Math.min(from + limit, startedAt + DEFAULTS.blockedLatestMs))
        let nudgedOnce = false
        let menuTold = false
        while (transient(found) && now() < (patient(found) ? latest : from + 1500)) {
          // 被左边展开的菜单挡着：告诉页面鼠标已经不在上面，让它自己收起来，再接着等（RD-0104）
          if (found.blockerKind === 'sideMenu' && !menuTold && !signal.aborted) {
            menuTold = true
            bridge.leaveMouse?.()
          }
          await sleep(150, signal)
          if (signal.aborted) return aborted(false)
          // 页面没有在刷新时，滚了也没用
          if (found.hidden === 'blocked' && !found.undrawn && !nudgedOnce && !p.courteous && now() - from >= DEFAULTS.blockedNudgeAfterMs) {
            nudgedOnce = true
            await nudgeList(signal)
            if (signal.aborted) return aborted(false)
          }
          if (found.hidden === 'covered' && (await operatorActive())) continue
          if (signal.aborted) return aborted(false)
          found = await bridge.locate(p.target)
        }
        waitedMs = now() - from
        slowMs += waitedMs
      }
      if (signal.aborted) return aborted(clicks > 0)
      step('locate', `found=${found.found} text=${found.text ?? ''} visible=${String(found.visible)}${found.hidden ? ` hidden=${found.hidden}` : ''}${found.disabled ? ' disabled' : ''}${found.diag ? `（${found.diag}）` : ''}`)
      if (!found.found || !found.rect) return fail(`页面上找不到${p.label}`)
      const text = squash(found.text)
      if (!p.expectedText.includes(text)) return fail(`${p.label}上的文字是“${found.text ?? ''}”，和预期的“${p.expectedText.join(' / ')}”不一致，没有点`)
      const why = found.diag ? `（${found.diag}）` : ''
      if (found.disabled) {
        // 按钮是灰的：点了也没反应（续弹回读只看“还在讲解中”，会被当成成功），所以不点
        if (p.courteous && p.cartIndex !== undefined) {
          const n = (disabledStreak.get(p.cartIndex) ?? 0) + 1
          disabledStreak.set(p.cartIndex, n)
          if (n <= disabledSkipLimit) return { ...fail(`${p.label}现在是灰的（页面暂时不让弹），这次没点，下一轮再试（连着第 ${n} 次）`), skipped: true } as ExecResult
          return fail(`${p.label}连着 ${n} 次都是灰的（页面一直不让弹），没有点`)
        }
        return fail(`${p.label}是灰的（页面现在不让点），没有点`)
      }
      if (p.cartIndex !== undefined) disabledStreak.delete(p.cartIndex)
      if (!found.visible) {
        if (found.hidden === 'covered') {
          // 菜单不是弹窗：不把页面调到前面，也不暂停
          if (found.blockerKind !== 'sideMenu') covered({
            label: p.label,
            ...(p.cartIndex !== undefined ? { cartIndex: p.cartIndex } : {}),
            ...(found.blocker ? { blocker: found.blocker } : {}),
            ...(found.blockerKind ? { blockerKind: found.blockerKind } : {})
          })
          return pageBusy(formatCoveredMessage({ label: p.label, waitedSec: seconds(waitedMs), blockerKind: found.blockerKind, diag: found.diag }))
        }
        if (found.hidden === 'blocked') {
          return pageBusy(`${p.label}在屏幕里，但页面暂时不收点击，等了 ${seconds(waitedMs)} 秒还是不行，没有点${why}`)
        }
        if (found.hidden === 'offscreen') {
          const detail = `${p.label}不在屏幕内，滚动之后也没露出来，没有点${why}`
          // 隐藏的原页上滚不进来，多半是页面这会儿忙、错过了滚动的时限：只算这一次没成。
          // 续弹不跳过：窗口太窄时每一轮都这样，要像以前那样连续 2 次就停下告警，不能悄悄地一直不弹
          return bridge.scrollsInPage && !p.courteous ? pageBusy(detail) : fail(detail)
        }
        return fail(`${p.label}被遮住了或不在屏幕内，没有点`)
      }

      // 3. 点击（和上一次点击至少隔 minClickIntervalMs）
      try {
        await bridge.clickAt(found.rect, signal)
      } catch (error) {
        if (signal.aborted) return aborted(clicks > 0)
        // 前面已经花了很久就不再找：引擎只等 15 秒，要给点击和回读留时间
        if (error instanceof ButtonMovedError && clicks === 0 && moved < MOVED_RETRIES && now() - startedAt < DEFAULTS.blockedLatestMs) {
          moved++
          step('locate', `${error.message}，没有点，重新找第 ${moved} 次`)
          attempt--
          continue
        }
        throw error
      }
      lastClickAt = now()
      clicks++
      // 真的点出去了才清零：找得到按钮、点之前核对又没通过的，也算在“连着几次”里，不能一直跳过
      if (p.cartIndex !== undefined) blockedStreak.delete(p.cartIndex)
      step('click', `第 ${clicks} 次点击 (${Math.round(found.rect.x + found.rect.width / 2)}, ${Math.round(found.rect.y + found.rect.height / 2)})`)

      // 4. 回读确认
      const deadline = now() + verifyTimeoutMs
      const need = p.confirmTwice ? 2 : 1
      let good = 0
      let after: PageSnapshot
      for (;;) {
        await sleep(verifyPollMs, signal)
        if (signal.aborted) return aborted(true)
        after = await bridge.getSnapshot()
        if (signal.aborted) return aborted(true)
        good = p.achieved(after) ? good + 1 : 0
        if (good >= need) {
          step('verify', '页面已变成目标状态')
          const notes = [...(clicks > 1 ? [`点了 ${clicks} 次`] : []), ...(slowMs >= 500 ? [`页面暂时点不了，等了 ${seconds(slowMs)} 秒`] : [])]
          return { ok: true, verified: true, detail: notes.length > 0 ? `${p.successDetail}（${notes.join('，')}）` : p.successDetail }
        }
        if (now() >= deadline) break
      }
      step('verify', `${verifyTimeoutMs} 毫秒内页面没有变化`)
      if (attempt >= p.retries) {
        return mismatch(after)
      }
    }
    }
  }

  return {
    execute(record, signal, replyGuard) {
      const result = queue.then(async () => {
        try {
          const r = options.backgroundAction
            ? await options.backgroundAction(record, signal, (page, stop) => run(record, stop, replyGuard, page))
            : await run(record, signal, replyGuard)
          options.onStep?.({ recordId: record.id, step: 'done', detail: `${r.ok ? '成功' : r.replyBlocked ? '已拦截' : '失败'}：${r.detail ?? ''}` })
          return r
        } catch (error) {
          return fail(`页面操作出错：${error instanceof Error ? error.message : String(error)}`)
        }
      })
      queue = result.catch(() => undefined)
      return result
    }
  }
}
