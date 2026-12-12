/**
 * 页面执行器：把引擎交来的动作变成页面上的一次点击，并回读确认。
 *
 * 每个动作的步骤：读页面 →（目标商品没画出来就滚动列表去找，见 ./seek）→ 找元素 → 核对元素上的文字 → 点击 → 重新读页面确认结果。
 * - 任何一步对不上就不点，如实返回原因。
 * - signal 中止（一键接管）后不再发任何点击。
 * - 失败不重试：福袋和券重复发放要花钱；“讲解”是开关式按钮，页面只是反应慢的时候再点一次会把讲解又关掉。
 *   （讲解可以用 explainRetries 打开重试，默认 0。）
 * - 改价（flashStart / flashEnd）见 ./flash：打开改价窗口、用真实键盘填价格和库存、保存、回读。
 *   真实页面的改价入口还没有规则；没有规则时会返回“找不到改价按钮”，不会点任何东西。
 */
import type { CartItem, GrantItem, LocateResult, LocateTarget, PageBridge, PageSnapshot, Rect } from '@shared/adapter'
import type { ActionExecutor, ExecResult } from '@shared/engine'
import type { ActionRecord } from '@shared/types'
import { runFlash, type FlashBridge } from './flash'
import { seekCartRow, type SeekBridge, type SeekOptions } from './seek'

/** 执行器需要的桥：clickAt 可以多收一个 signal（createPageBridge 返回的桥支持） */
export type ExecutorBridge = Pick<PageBridge, 'getSnapshot' | 'locate'> & {
  clickAt(rect: Rect, signal?: AbortSignal): Promise<void>
} & Partial<Pick<FlashBridge, 'readForm' | 'typeText' | 'pressKey'>> &
  /** 有这两个方法，目标商品没画出来（虚拟列表）时会滚动列表去找；没有就只看已经画出来的行 */
  Partial<SeekBridge>

export interface ExecutorOptions {
  bridge: ExecutorBridge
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
  expectedText?: { explain?: string[]; grant?: string[]; editPrice?: string[]; save?: string[]; cancel?: string[] }
  /**
   * 改价前核对标题用：返回配置里这个商品的标题（集成时从本场配置的商品表里按 productId / cartIndex 查）。
   * 不传就只核对序号和商品编号。
   */
  expectedTitle?: (record: ActionRecord) => string | undefined
  /** 滚动找行的上限（步数、总时间、每步等多久），见 ./seek */
  seek?: Pick<SeekOptions, 'maxSteps' | 'maxTotalMs' | 'settlePollMs' | 'settleTimeoutMs' | 'scriptFallback'>
  now?: () => number
  /** 每一步的记录（调试和日志用） */
  onStep?: (step: ExecStep) => void
}

export interface ExecStep {
  recordId: string
  step: 'snapshot' | 'scroll' | 'locate' | 'click' | 'type' | 'verify' | 'done'
  detail: string
}

const DEFAULTS = { verifyTimeoutMs: 3000, verifyPollMs: 250, minClickIntervalMs: 1000, explainRetries: 0 }
const squash = (s: string | undefined): string => (s ?? '').replace(/\s+/g, '')

const fail = (detail: string): ExecResult => ({ ok: false, verified: false, detail })

/** 可以被 signal 打断的等待；被打断时立刻返回 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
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
}

export function createExecutor(options: ExecutorOptions): ActionExecutor {
  const { bridge } = options
  const now = options.now ?? Date.now
  const verifyTimeoutMs = options.verifyTimeoutMs ?? DEFAULTS.verifyTimeoutMs
  const verifyPollMs = options.verifyPollMs ?? DEFAULTS.verifyPollMs
  const minClickIntervalMs = Math.max(1000, options.minClickIntervalMs ?? DEFAULTS.minClickIntervalMs)
  const explainRetries = Math.max(0, options.explainRetries ?? DEFAULTS.explainRetries)
  const explainText = (options.expectedText?.explain ?? ['讲解']).map(squash)
  const grantText = (options.expectedText?.grant ?? ['发放']).map(squash)

  let lastClickAt = -Infinity
  /** 一次只做一个动作 */
  let queue: Promise<unknown> = Promise.resolve()

  function plan(record: ActionRecord): Plan | ExecResult {
    switch (record.kind) {
      case 'explain': {
        const cartIndex = record.cartIndex
        if (cartIndex === undefined) return fail('讲解动作没有带商品序号')
        const find = (snap: PageSnapshot): CartItem[] => snap.cart.filter((c) => c.cartIndex === cartIndex)
        return {
          target: { type: 'explainButton', cartIndex },
          cartIndex,
          label: `${cartIndex} 号商品的“讲解”按钮`,
          expectedText: explainText,
          retries: explainRetries,
          precheck(snap) {
            const items = find(snap)
            if (items.length === 0) return fail(`购物车里没有 ${cartIndex} 号商品`)
            if (items.length > 1) return fail(`购物车里有 ${items.length} 个 ${cartIndex} 号商品，不知道该点哪个`)
            const item = items[0]!
            if (record.productId && item.productId && record.productId !== item.productId) return fail(`${cartIndex} 号现在是另一个商品（页面上的商品编号和配置的对不上），没有点`)
            // 已经在讲解：再点一下会变成“取消讲解”，所以不点
            if (item.explaining) return { ok: true, verified: true, detail: `${cartIndex} 号已经在讲解中，没有重复点击` }
            return undefined
          },
          achieved: (snap) => find(snap).length === 1 && find(snap)[0]!.explaining,
          successDetail: `已点击 ${cartIndex} 号“讲解”，页面显示讲解中`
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

  async function run(record: ActionRecord, signal: AbortSignal): Promise<ExecResult> {
    const step = (name: ExecStep['step'], detail: string): void => options.onStep?.({ recordId: record.id, step: name, detail })
    const aborted = (clicked: boolean): ExecResult => fail(clicked ? '已点击，但回读确认前被中止（一键接管），结果未确认' : '已中止（一键接管），没有点击')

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
    const p = plan(record)
    if ('ok' in p) return p

    let clicks = 0
    /** 这个动作已经滚动找过一次了（只找一次）；已经把目标行挪到中间过一次了（只挪一次） */
    let sought = false
    let nudged = false
    const seekRow = (cartIndex: number): ReturnType<typeof seekCartRow> =>
      seekCartRow({ cartView: () => bridge.cartView!(), scrollAt: (point, delta, s) => bridge.scrollAt!(point, delta, s), ...(bridge.scrollCartBy ? { scrollCartBy: (delta, s) => bridge.scrollCartBy!(delta, s) } : {}) }, cartIndex, signal, {
        ...options.seek,
        now,
        sleep,
        onStep: (detail) => step('scroll', detail)
      })
    for (let attempt = 0; ; attempt++) {
      // 1. 读页面
      const snap = await bridge.getSnapshot()
      if (signal.aborted) return aborted(clicks > 0)
      step('snapshot', `页面 ${snap.page}，购物车 ${snap.cart.length} 个，福袋和券 ${snap.grants.length} 个`)
      if (!snap.loggedIn || snap.page === 'login') return fail('登录已失效，请重新登录')
      if (snap.page !== 'liveConsole') return fail('当前不在直播中控台页面')
      // 1.5 目标商品没画出来（虚拟列表只画屏幕附近的行）：滚动列表去找，找到了从头再读一次
      const seekable = p.cartIndex !== undefined && clicks === 0 && !!bridge.cartView && !!bridge.scrollAt && snap.cart.length > 0
      const present = p.cartIndex !== undefined && snap.cart.some((c) => c.cartIndex === p.cartIndex)
      if (seekable && !present && !sought) {
        sought = true
        const seek = await seekRow(p.cartIndex!)
        if (seek.status === 'aborted' || signal.aborted) return fail(seek.steps > 0 ? '已中止（一键接管），列表滚到一半停下了，没有点击' : '已中止（一键接管），没有点击')
        if (seek.status === 'absent') return fail(`购物车里没有 ${p.cartIndex} 号商品（${seek.detail}）`)
        if (seek.status === 'blocked') return fail(`没找到 ${p.cartIndex} 号商品：${seek.detail}，没有点`)
        step('scroll', `滚了 ${seek.steps} 步，${p.cartIndex} 号已经在屏幕上`)
        attempt--
        continue
      }
      const pre = p.precheck(snap)
      if (pre) {
        // 重试时发现已经成功：是上一次点击生效得晚
        if (clicks > 0 && pre.ok) return { ok: true, verified: true, detail: p.successDetail }
        return clicks > 0 ? fail(`点击后页面状态不对：${pre.detail ?? ''}`) : pre
      }
      // 1.6 目标行画出来了，但没完全露在屏幕上（卡在列表边上，或者在屏幕外的缓冲行里）：用滚轮把它挪到列表中间
      if (seekable && present && !nudged) {
        nudged = true
        const seek = await seekRow(p.cartIndex!)
        if (seek.status === 'aborted' || signal.aborted) return fail(seek.steps > 0 ? '已中止（一键接管），列表滚到一半停下了，没有点击' : '已中止（一键接管），没有点击')
        // 挪过了：位置变了，从头再读一次。挪不了（列表被遮住等）就照常往下走，由下面的“找元素”如实报告
        if (seek.steps > 0) {
          attempt--
          continue
        }
      }

      // 2. 找元素，核对文字
      const found: LocateResult = await bridge.locate(p.target)
      if (signal.aborted) return aborted(clicks > 0)
      step('locate', `found=${found.found} text=${found.text ?? ''} visible=${String(found.visible)}`)
      if (!found.found || !found.rect) return fail(`页面上找不到${p.label}`)
      const text = squash(found.text)
      if (!p.expectedText.includes(text)) return fail(`${p.label}上的文字是“${found.text ?? ''}”，和预期的“${p.expectedText.join(' / ')}”不一致，没有点`)
      if (!found.visible) return fail(`${p.label}被遮住了或不在屏幕内，没有点`)

      // 3. 点击（和上一次点击至少隔 minClickIntervalMs）
      await sleep(lastClickAt + minClickIntervalMs - now(), signal)
      if (signal.aborted) return aborted(clicks > 0)
      try {
        await bridge.clickAt(found.rect, signal)
      } catch (error) {
        if (signal.aborted) return aborted(clicks > 0)
        throw error
      }
      lastClickAt = now()
      clicks++
      step('click', `第 ${clicks} 次点击 (${Math.round(found.rect.x + found.rect.width / 2)}, ${Math.round(found.rect.y + found.rect.height / 2)})`)

      // 4. 回读确认
      const deadline = now() + verifyTimeoutMs
      for (;;) {
        await sleep(verifyPollMs, signal)
        if (signal.aborted) return aborted(true)
        const after = await bridge.getSnapshot()
        if (signal.aborted) return aborted(true)
        if (p.achieved(after)) {
          step('verify', '页面已变成目标状态')
          return { ok: true, verified: true, detail: clicks > 1 ? `${p.successDetail}（点了 ${clicks} 次）` : p.successDetail }
        }
        if (now() >= deadline) break
      }
      step('verify', `${verifyTimeoutMs} 毫秒内页面没有变化`)
      if (attempt >= p.retries) {
        return fail(`点了 ${p.label}，但 ${Math.round(verifyTimeoutMs / 100) / 10} 秒内页面没有变成预期状态${clicks > 1 ? `（共点了 ${clicks} 次）` : ''}`)
      }
    }
  }

  return {
    execute(record, signal) {
      const result = queue.then(async () => {
        try {
          const r = await run(record, signal)
          options.onStep?.({ recordId: record.id, step: 'done', detail: `${r.ok ? '成功' : '失败'}：${r.detail ?? ''}` })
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
