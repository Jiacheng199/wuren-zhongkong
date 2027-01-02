/**
 * 回复评论（replyComment）：运营确认后，把一段文字填进中控台的评论回复框并发出去。只做“直接发评”，不做“回复某一位观众”。
 *
 * 步骤：核对要发的文字 → 读回复框（必须正好找到一个、提示语像评论回复框、里面是空的）
 * → 按坐标点一下回复框，确认输入焦点落在它上面 → 把文字输入进去 → 核对框里的内容和要发的一字不差
 * → 按回车 → 回读：回复框清空，并且评论列表里新出现了这条文字。
 *
 * 5 秒没读到（RD-0104）：先把执行的位置让出来，再只读地接着看 15 秒（返回值里的 later，由引擎来调）。后来看到了就是发出去了；
 * 一直没有、或者平台弹提示说不让发，就是没发出去；列表读不了、页面不刷新、平台说在审核，仍然说不确定。都不重发。
 *
 * 文字怎么输入：用主进程的 webContents.insertText 一次把整段文字送进有输入焦点的元素。
 * 2026-12-12 在 Electron 45 里对 React 19 的受控输入框实测过两种方式（窗口不显示、没有系统焦点的情况下）：
 * - insertText：页面收到一次真实的输入事件（beforeinput / input，isTrusted），React 的 onChange 照常触发，
 *   中文、标点、表情符号都一字不差；不产生任何按键事件。
 * - 逐字发 char 事件：也能一字不差地输入，但每个字都带一次 key 为 “Unidentified” 的 keydown，
 *   表情符号（两个编码单元）在 keypress 里只剩半个；100 个字就是 300 个事件，中途被打断会留下半句话。
 * 所以选 insertText：一步到位（要么整段进去，要么没进去），不会留下半句话；而且软件不产生按键事件，
 * 这期间页面上出现的任何按键都是运营按的，一出现就停手。
 * 回车照真实键盘的样子发：按下 + 字符（\r）+ 抬起。实测页面不管是在 keydown 还是 keypress 里认回车都能触发；
 * 页面在 keydown 里拦掉回车时，后面的字符事件不会再往框里加换行。
 *
 * 防填错（页面上还有一个“给主播发消息”的输入框）：
 * - 规则按提示语认回复框，符合的不是正好一个就不填；
 * - 找到的输入框，提示语里必须有“回复观众 / 发评”，有“主播”字样的绝不填；
 * - 点之前核对坐标处最上面一层就是这个输入框；点之后核对输入焦点确实在它上面；
 * - 输入前后都读一次“给主播发消息”的输入框，它的内容变了就绝不按回车。
 *
 * 任何一步对不上就停，不按回车。已经输入进去的字怎么办：
 * - 运营没有动过页面、焦点还在回复框上：用退格键把软件自己输入的字删掉，并确认删干净了（不留半截话给运营）；
 * - 运营动了页面（点了、按了键盘）或者一键接管、页面切到前面这类被叫停：一下都不再动，字留在框里，在结果里写明请运营自己处理
 *   （这时再发按键可能删掉运营刚打的字，而且接管后不允许再有任何自动操作）；
 * - 字进了“给主播发消息”的输入框：不再动，写明请人工删掉。
 */
import type { LocateResult, Rect } from '@shared/adapter'
import type { ExecResult, ReplyGuard } from '@shared/engine'
import type { ActionRecord } from '@shared/types'
import type { InputState, LocateResultEx, LocateTargetEx, PageSnapshotEx } from '../../preload/page/protocol'
import { formatReplyCoveredMessage } from './blockerMessage'
import { ButtonMovedError, PageNotReadyError } from './pageNotReady'
import { digestTips, type ReplyTips } from './replyTips'

export const COMMENT_INPUT = 'commentInput'
export const HOST_MESSAGE_INPUT = 'hostMessageInput'
export const REPLY_MAX_CHARS = 100

export interface ReplyComment {
  user: string
  text: string
}

/** 回复评论需要的桥（createPageBridge 返回的桥都有） */
export interface ReplyBridge {
  getSnapshot(): Promise<PageSnapshotEx>
  locate(target: LocateTargetEx): Promise<LocateResult>
  clickAt(rect: Rect, signal?: AbortSignal): Promise<void>
  /** 告诉页面鼠标已经离开，让悬停展开的菜单自己收起来 */
  leaveMouse?(): void
  readInput(key: string): Promise<InputState>
  /** 评论列表，旧的在前、新的在后 */
  readComments(): Promise<ReplyComment[]>
  /** 从现在起留意页面上弹出来的平台提示 ms 毫秒，只读。返回值用来读这一次留意到的文字，过后也能读；又开始留意下一条了就是 undefined */
  watchTips?(ms: number): Promise<(() => Promise<string[] | undefined>) | undefined>
  verifyReplyInput?(): Promise<void>
  /** 把一段文字送进当前有输入焦点的元素 */
  insertText(text: string, signal?: AbortSignal): Promise<void>
  pressEnter(signal?: AbortSignal, recheck?: () => Promise<void>): Promise<void>
  pressKey(key: string, times?: number, signal?: AbortSignal, recheck?: () => Promise<void>): Promise<void>
}

export interface ReplyContext {
  bridge: ReplyBridge
  replyGuard?: ReplyGuard
  now(): number
  verifyPollMs: number
  /** 点击、输入之后等页面反应最多多久，毫秒 */
  settleTimeoutMs: number
  /** 按回车之后，等“回复框清空、评论列表里出现这条”最多多久，毫秒 */
  confirmTimeoutMs: number
  /** 等到可以发下一次点击（和上一次至少隔 minClickIntervalMs）；被中止时立刻返回 */
  waitClickSlot(signal: AbortSignal): Promise<void>
  noteClick(): void
  sleep(ms: number, signal: AbortSignal): Promise<void>
  step(name: 'snapshot' | 'locate' | 'click' | 'type' | 'verify', detail: string): void
  /** 回复框的提示语里必须有其中一个 */
  accept: string[]
  /** 提示语里有其中一个就绝不填（“给主播发消息”的输入框） */
  refuse: string[]
}

const squash = (s: string | undefined): string => (s ?? '').replace(/\s+/g, '')
const fail = (detail: string): ExecResult => ({ ok: false, verified: false, detail })
const brief = (s: string): string => {
  const chars = [...s]
  return chars.length > 20 ? `${chars.slice(0, 20).join('')}…` : s
}

/** 有没有换行或控制字符（含 Unicode 的行分隔符 0x2028、段分隔符 0x2029） */
function hasControlChar(s: string): boolean {
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029) return true
  }
  return false
}

/** 要发的文字有没有问题：有就返回原因（不发），没有返回 undefined */
export function replyTextProblem(text: unknown): string | undefined {
  if (typeof text !== 'string' || text === '') return '回复评论没有带要发的文字'
  if (text.trim() === '') return '要发的文字全是空白，没有发'
  // 换行会被当成回车提前发出去；其他控制字符输入不进去
  if (hasControlChar(text)) return '要发的文字里有换行或控制字符，没有发'
  if (text !== text.trim()) return '要发的文字前后有空格，没有发'
  if ([...text].length > REPLY_MAX_CHARS) return `要发的文字超过 ${REPLY_MAX_CHARS} 个字，没有发`
  return undefined
}

/**
 * after 比 before 新出现的评论。评论列表有条数上限（旧的会被挤掉），所以不能只比条数：
 * 找出 after 开头最长的一段、它同时是 before 的结尾，剩下的就是新出现的。
 */
export function newComments(before: ReplyComment[], after: ReplyComment[]): ReplyComment[] {
  const same = (a: ReplyComment, b: ReplyComment): boolean => a.user === b.user && a.text === b.text
  for (let keep = Math.min(before.length, after.length); keep > 0; keep--) {
    const offset = before.length - keep
    let ok = true
    for (let i = 0; i < keep; i++) {
      if (!same(before[offset + i]!, after[i]!)) {
        ok = false
        break
      }
    }
    if (ok) return after.slice(keep)
  }
  return after.slice()
}

/**
 * after 里有没有新出现这句话。中间有评论被删时前后对不上，newComments 会把整屏都当成新的，
 * 以前发过的同一句就会被认成这次的（RD-0104）。所以对得上的不到一半时，同一个人的这句话比发之前多了才算。
 */
export function replyAppeared(before: ReplyComment[], after: ReplyComment[], text: string): boolean {
  const mine = (list: ReplyComment[]): ReplyComment[] => list.filter((c) => squash(c.text) === squash(text))
  const fresh = newComments(before, after)
  if (after.length - fresh.length >= before.length / 2) return mine(fresh).length > 0
  const count = (list: ReplyComment[], user: string): number => mine(list).filter((c) => c.user === user).length
  return mine(after).some((c) => count(after, c.user) > count(before, c.user))
}

/** 运营点了讲解，回复让路 */
export const YIELD_TO_EXPLAIN = '运营点了讲解'
/** 页面没有新的一帧时最多等这么久。后面还有两次点击间隔和回读，引擎 15 秒就算超时 */
const UNDRAWN_WAIT_MS = 3000
/** 回读没读到以后，再接着看多久、多久看一次 */
export const FOLLOW_MS = 15_000
const FOLLOW_POLL_MS = 1000
/** 两次点击至少隔 1 秒：回车后 1 秒内弹出来的提示，不会是后面的讲解弹的 */
const OWN_TIP_MS = 1000
/** 告诉页面鼠标离开以后，等左边的菜单收起来最多这么久（RD-0104） */
const MENU_WAIT_MS = 1500
/** 点之前核对发现回复框只是挪了位置（一下都没点）：最多重新找这么多次 */
const MOVED_RETRIES = 2

class Aborted extends Error {}
class StaleReply extends Error {}
/** 运营动了页面：停手，而且不再碰回复框 */
class Interrupted extends Error {}
/** 对不上：停手。tidy = 可以试着把软件自己输入的字删掉 */
class Bail extends Error {
  constructor(
    message: string,
    readonly tidy = true
  ) {
    super(message)
  }
}

export async function runReply(ctx: ReplyContext, record: ActionRecord, signal: AbortSignal): Promise<ExecResult> {
  // 执行步骤不进操作日志，光看“已发送评论”不知道碰没碰到菜单，所以写进结果里（RD-0104）
  let how: string | undefined
  const result = await sendReply(ctx, record, signal, (text) => { how = text })
  const add = (r: ExecResult): ExecResult => (how ? { ...r, detail: `${r.detail ?? ''}（${how}）` } : r)
  const { later } = result
  return { ...add(result), ...(later ? { later: () => later().then(add) } : {}) }
}

/** noteCover：回复框被盖着、最后还是点到了，说一声是怎么点到的 */
async function sendReply(ctx: ReplyContext, record: ActionRecord, signal: AbortSignal, noteCover: (how: string) => void): Promise<ExecResult> {
  const { bridge } = ctx
  const problem = replyTextProblem(record.replyText)
  if (problem) return fail(problem)
  const text = record.replyText as string

  /** 做到哪一步了：决定出错或中止时怎么说 */
  let phase: 'before' | 'clicked' | 'typed' | 'sent' = 'before'
  /** 开始时运营动过几次页面；之后读到的数变了 = 运营动了页面 */
  let operatorCount: number | undefined
  /** 开始时“给主播发消息”的输入框里的内容（找不到这个框就是 undefined） */
  let hostBefore: string | undefined
  let stableValue: string | undefined
  let retried = false
  /** 发之前评论列表里有哪些 */
  let before: ReplyComment[] = []
  /** 按回车的时刻 */
  let sentAt = 0
  /** 评论区里见过的昵称，平台提示里有就换掉 */
  const viewers = new Set<string>()
  let readTips: (() => Promise<string[] | undefined>) | undefined
  /** 到现在为止弹过的平台提示，原样 */
  let raw: string[] = []

  const readList = async (): Promise<ReplyComment[]> => {
    const comments = await bridge.readComments()
    for (const c of comments) viewers.add(c.user)
    return comments
  }
  const lookTips = async (): Promise<void> => {
    raw = (await readTips?.().catch(() => undefined)) ?? raw
  }
  /** own：肯定是说这条的那些，不给就是全部 */
  const digest = (own?: readonly string[]): ReplyTips => digestTips(raw, text, record.replyBody ?? text, viewers, own)

  /** 接着看，看到按回车后第 20 秒。只读评论列表和平台提示，没有任何操作，所以接管了也不停。left：没清空的回复框是怎么收拾的 */
  const follow = (told?: { refused: boolean; result: ExecResult; left?: string }) => async (): Promise<ExecResult> => {
    const idle = new AbortController().signal
    if (!told) {
      // 给讲解让路的那条，按完回车没多久就到这里了，提示要等平台回话才弹
      await ctx.sleep(sentAt + OWN_TIP_MS - ctx.now(), idle)
      await lookTips()
    }
    const own = raw
    const left = told?.left ? `。${told.left}` : ''
    const total = Math.round((ctx.confirmTimeoutMs + FOLLOW_MS) / 1000)
    let readable = false
    while (ctx.now() - sentAt < ctx.confirmTimeoutMs + FOLLOW_MS) {
      await ctx.sleep(FOLLOW_POLL_MS, idle)
      // 提示可能晚几秒才弹；又发下一条回复以后就读不到这条的了，所以每次都读
      await lookTips()
      try {
        const comments = await readList()
        readable = comments.length > 0
        if (replyAppeared(before, comments, text)) return { ok: true, verified: true, detail: `已发送评论“${brief(text)}”，过了 ${Math.round((ctx.now() - sentAt) / 1000)} 秒才在评论列表里看到` }
      } catch {
        readable = false
      }
    }
    if (told?.refused) return told.result
    const tips = digest(own)
    if (!readable) return { ok: true, verified: false, detail: `不确定有没有发出去：按了回车，但后来读不到新评论，请到百应评论区看一眼${left}${tips.text}` }
    if (tips.accepted) return { ok: true, verified: false, detail: `不确定有没有发出去：按了回车，${total} 秒内评论列表里一直没有“${brief(text)}”，请到百应评论区看一眼${left}${tips.text}` }
    return { ok: false, verified: false, pressed: true, detail: `没发出去：按了回车，但 ${total} 秒内评论列表里一直没有“${brief(text)}”${left}${tips.text || '。没看到平台提示，原因不知道'}` }
  }

  const check = (): void => {
    if (signal.aborted) throw new Aborted()
  }
  const checkReply = (): void => {
    const reason = ctx.replyGuard?.()
    if (reason) throw new StaleReply(reason)
  }
  /** 被谁叫停的：不是接管时，叫停的地方会给原因 */
  const stopped = (): string => `已中止（${typeof signal.reason === 'string' ? signal.reason : '一键接管'}）`
  const guarded = async <T>(promise: Promise<T>): Promise<T> => {
    const value = await promise
    check()
    return value
  }
  /**
   * 发点击、输入、按键：桥发现已中止（没发出去）会抛错，这里统一换成“已中止”。
   * 发出去之后不在这里查中止——调用的地方先记下“做到哪一步了”，再查。
   */
  const sending = async (promise: Promise<void>): Promise<void> => {
    try {
      await promise
    } catch (error) {
      check()
      throw error
    }
  }
  const acceptable = (hint: string | undefined): boolean => {
    const h = squash(hint)
    return ctx.accept.some((a) => h.includes(squash(a))) && !ctx.refuse.some((r) => h.includes(squash(r)))
  }
  /** 读回复框，顺带看运营有没有动过页面、“给主播发消息”的输入框有没有变 */
  const readBox = async (): Promise<InputState> => {
    const box = await guarded(bridge.readInput(COMMENT_INPUT))
    if (operatorCount !== undefined && box.operatorInputCount !== undefined && box.operatorInputCount !== operatorCount) {
      throw new Interrupted(phase === 'typed' ? '输入之后运营动了页面' : '运营正在操作页面')
    }
    if (!box.found) throw new Bail(box.count > 1 ? `页面上有 ${box.count} 个像评论回复框的输入框，不知道该用哪个` : '评论回复框不见了', false)
    if (!acceptable(box.placeholder)) throw new Bail(`找到的输入框提示语是“${box.placeholder ?? ''}”，不像评论回复框`, false)
    return box
  }
  const checkHost = async (): Promise<boolean> => {
    if (hostBefore === undefined) return false
    const host = await guarded(bridge.readInput(HOST_MESSAGE_INPUT))
    if (host.found && (host.value ?? '') !== hostBefore) throw new Bail('“给主播发消息”的输入框里的内容变了（文字可能进错了地方），请人工检查并删掉', false)
    const unchanged = host.found && host.value === hostBefore
    if (retried && !unchanged) throw new Bail('无法核对“给主播发消息”的输入框', false)
    return unchanged
  }
  const writable = (box: InputState): boolean =>
    box.focused === true && box.editable === true && operatorCount !== undefined && box.operatorInputCount === operatorCount
  const recheck = async (expected: string): Promise<void> => {
    await checkHost()
    const box = await readBox()
    if (!writable(box) || box.value !== expected) throw new Bail('回复框状态或内容已变化，请运营检查', false)
  }
  /** 反复读，直到 read 返回了东西或者超时 */
  const waitFor = async <T>(read: () => Promise<T | undefined>, timeoutMs: number): Promise<T | undefined> => {
    const deadline = ctx.now() + timeoutMs
    for (;;) {
      const value = await read()
      check()
      if (value !== undefined) return value
      if (ctx.now() >= deadline) return undefined
      await ctx.sleep(ctx.verifyPollMs, signal)
      check()
    }
  }

  /** 把软件自己输入的字删掉：只在运营没动过页面、焦点还在回复框上的时候做。返回给人看的一句话 */
  const tidyUp = async (): Promise<string> => {
    try {
      await checkHost()
      const box = await readBox()
      const value = box.value ?? ''
      if (value === '') return '回复框是空的'
      if (stableValue !== value || !text.startsWith(value)) return '回复框里有来源不明的文字，已保留，请运营自己处理'
      if (!box.focused) return `回复框里留着“${brief(value)}”，输入焦点已经不在它上面，没有再动，请手动删掉`
      // 一个表情符号算两个编码单元，退格按得比字数多一点没关系：框空了再按不会有任何效果
      await sending(bridge.pressKey('Backspace', Math.min(250, value.length + 2), signal, () => recheck(value)))
      check()
      const cleared = await waitFor(async () => ((await readBox()).value === '' ? true : undefined), ctx.settleTimeoutMs)
      return cleared ? '已把没发出去的字从回复框里删掉' : '回复框里没发出去的字没能删干净，请手动删掉'
    } catch (error) {
      if (error instanceof Aborted) return `${stopped()}，回复框里可能留着没发出去的字，请手动删掉`
      if (error instanceof Interrupted) return '运营动了页面，回复框里可能留着没发出去的字，没有再动，请运营自己处理'
      return `回复框里可能留着没发出去的字，请手动删掉（${error instanceof Error ? error.message : String(error)}）`
    }
  }

  try {
    check()
    // 1. 读页面
    const snap = await guarded(bridge.getSnapshot())
    ctx.step('snapshot', `页面 ${snap.page}`)
    if (!snap.loggedIn || snap.page === 'login') return fail('登录已失效，请重新登录')
    if (snap.page !== 'liveConsole') return fail('当前不在直播中控台页面')

    // 2. 回复框：正好一个、提示语对、能输入、里面是空的
    const first = await guarded(bridge.readInput(COMMENT_INPUT))
    if (!first.found) {
      return fail(first.count > 1 ? `页面上有 ${first.count} 个像评论回复框的输入框，不知道该用哪个，没有发` : '页面上找不到评论回复框（可能还没开播，或者页面改版了），没有发')
    }
    if (!acceptable(first.placeholder)) return fail(`找到的输入框提示语是“${first.placeholder ?? ''}”，不像评论回复框，没有往里填`)
    if (first.editable === false) return fail('评论回复框现在不能输入，没有发')
    if ((first.value ?? '') !== '') return fail('回复框里有内容（可能是运营打了一半的字），没有动它，也没有发')
    operatorCount = first.operatorInputCount
    const host = await guarded(bridge.readInput(HOST_MESSAGE_INPUT))
    hostBefore = host.found ? host.value : undefined
    before = await guarded(readList())

    // 3. 点一下回复框
    /** 什么时候告诉页面鼠标离开的，只说一次 */
    let menuToldAt: number | undefined
    const findBox = async (): Promise<LocateResultEx> => {
      const locate = (): Promise<LocateResultEx> => bridge.locate({ type: 'input', key: COMMENT_INPUT })
      let found = await guarded(locate())
      // 页面卡一下、没有新的一帧时等一等再找，和讲解一样；不然卡一两秒这条就丢了
      if (found.undrawn) {
        found = await waitFor(async () => {
          found = await locate()
          return found.undrawn ? undefined : found
        }, UNDRAWN_WAIT_MS) ?? found
      }
      // 被左边展开的菜单盖着（哪怕只盖住一部分）：告诉页面鼠标已经不在上面，等它收起来再找。收不起来就看还有没有露着的地方
      if (found.blockerKind === 'sideMenu' && bridge.leaveMouse && menuToldAt === undefined) {
        menuToldAt = ctx.now()
        bridge.leaveMouse()
        found = await waitFor(async () => {
          found = await locate()
          return found.visible && !found.blockerKind ? found : undefined
        }, MENU_WAIT_MS) ?? found
      }
      check()
      return found
    }
    const findFrom = ctx.now()
    for (let moved = 0; ; moved++) {
      const found = await findBox()
      const menuMs = menuToldAt === undefined ? undefined : ctx.now() - menuToldAt
      ctx.step('locate', `评论回复框 found=${found.found} visible=${String(found.visible)}${found.blocker ? ` 挡着的是 ${found.blocker}` : ''}`)
      if (!found.found || !found.rect) return fail('页面上找不到评论回复框，没有发')
      if (!acceptable(found.text)) return fail(`找到的输入框提示语是“${found.text ?? ''}”，不像评论回复框，没有往里填`)
      // 被弹窗、菜单挡住：一下都没点、什么都没填，不算“没发出去”（不计入连续失败）
      if (found.hidden === 'covered') return { ...fail(formatReplyCoveredMessage(found.blockerKind, found.blocker)), pageBusy: true }
      if (found.undrawn) return { ...fail('百应页面没有在刷新，看到的位置可能是旧的，没有点回复框，也没有发'), pageBusy: true }
      if (!found.visible) return fail(`${found.hidden === 'offscreen' ? '评论回复框不在屏幕内，没有发' : '评论回复框被遮住了或不在屏幕内，没有发'}${found.diag ? `（${found.diag.replace(/^按钮/, '回复框')}）` : ''}`)
      await ctx.waitClickSlot(signal)
      check()
      try {
        await sending(bridge.clickAt(found.rect, signal))
        if (found.blockerKind === 'sideMenu') noteCover('百应左边展开的菜单没收起来，点的是回复框露着的那一块')
        else if (found.blocker) noteCover(`回复框被盖住一部分，挡着的是 ${found.blocker}，点的是露着的那一块`)
        else if (menuMs !== undefined) noteCover(`百应左边展开的菜单挡着回复框，等了 ${Math.round(menuMs / 100) / 10} 秒收起来了才点`)
        break
      } catch (error) {
        // 点之前核对发现框挪了位置（菜单正好收起来之类），一下都没点：重新找。找了很久的就算了，引擎只等 15 秒
        if (!(error instanceof ButtonMovedError) || moved >= MOVED_RETRIES || ctx.now() - findFrom > UNDRAWN_WAIT_MS + MENU_WAIT_MS) throw error
        ctx.step('locate', `${error.message}，没有点，重新找第 ${moved + 1} 次`)
      }
    }
    ctx.noteClick()
    phase = 'clicked'
    ctx.step('click', '评论回复框')
    check()

    // 4. 输入焦点必须落在回复框上（键盘输入进的是有焦点的元素）
    const focused = await waitFor(async () => {
      const box = await readBox()
      return box.focused ? box : undefined
    }, ctx.settleTimeoutMs)
    if (!focused) {
      const now = await readBox()
      throw new Bail(`点了回复框，但输入焦点没有落在它上面${now.focusedPlaceholder ? `（焦点在“${brief(now.focusedPlaceholder)}”上）` : ''}，没有输入`, false)
    }
    if ((focused.value ?? '') !== '') throw new Bail('回复框里有内容（可能是运营刚打的字），没有动它', false)
    if (focused.editable === false) throw new Bail('评论回复框现在不能输入', false)
    const hostChecked = await checkHost()

    // 5. 输入
    const startedEmpty = first.value === '' && first.editable === true && focused.value === '' && writable(focused) && hostChecked
    for (;;) {
      if (bridge.verifyReplyInput) await sending(bridge.verifyReplyInput())
      if (bridge.verifyReplyInput || retried) await recheck('')
      checkReply()
      await sending(bridge.insertText(text, signal))
      phase = 'typed'
      check()
      let firstRead = true
      const typed = await waitFor(async () => {
        const box = await readBox()
        if (firstRead) stableValue = box.value
        firstRead = false
        if (retried && !writable(box)) throw new Bail('补填后回复框状态已变化，请运营检查', false)
        if (stableValue !== box.value || !writable(box)) stableValue = undefined
        return box.value === text ? box : undefined
      }, ctx.settleTimeoutMs)
      const hostOk = await checkHost()
      if (typed) {
        stableValue = text
        break
      }
      const now = await readBox()
      if (now.value === '') {
        if (retried) throw new Bail('补填一次后回复框仍为空', false)
        if (!startedEmpty || stableValue !== '' || !hostOk || !writable(now)) throw new Bail('回复框为空，无法确认可以安全补填', false)
        retried = true
        continue
      }
      throw new Bail(`回复框里的内容和要发的不一样：要发“${brief(text)}”（${[...text].length} 个字），框里是“${brief(now.value ?? '')}”（${[...(now.value ?? '')].length} 个字）`)
    }
    ctx.step('type', `回复框里已输入 ${[...text].length} 个字`)

    // 6. 发之前最后核对一遍：和上一次点击至少隔够时间，这期间运营动了页面就不发
    await ctx.waitClickSlot(signal)
    check()
    checkReply()
    // 平台不让发时弹的提示一两秒就没了，按回车之前就开始留意。多留 10 秒给按回车前的核对
    readTips = await bridge.watchTips?.(ctx.confirmTimeoutMs + 10_000).catch(() => undefined)
    const ready = await readBox()
    if (!ready.focused) throw new Bail('要按回车时输入焦点已经不在回复框上了')
    if (ready.value !== text) throw new Bail(`要按回车时回复框里的内容变了，现在是“${brief(ready.value ?? '')}”`)
    await checkHost()

    // 7. 按回车
    checkReply()
    await sending(bridge.pressEnter(signal, async () => {
      await recheck(text)
      checkReply()
    }))
    ctx.noteClick()
    sentAt = ctx.now()
    phase = 'sent'
    ctx.step('click', '回车')
    check()

    // 8. 回读：回复框清空，评论列表里新出现了这条
    let cleared = false
    const done = await waitFor(async () => {
      const box = await bridge.readInput(COMMENT_INPUT)
      cleared = box.found && (box.value ?? '') === ''
      if (!cleared) return undefined
      return replyAppeared(before, await readList(), text) ? true : undefined
    }, ctx.confirmTimeoutMs)
    const seconds = Math.round(ctx.confirmTimeoutMs / 100) / 10
    await lookTips()
    const tips = digest()
    if (done) {
      ctx.step('verify', '回复框已清空，评论列表里出现了这条')
      return { ok: true, verified: true, detail: `已发送评论“${brief(text)}”，评论列表里已出现${tips.refused ? tips.text : ''}` }
    }
    if (cleared) {
      ctx.step('verify', `${ctx.confirmTimeoutMs} 毫秒内评论列表里没有出现这条`)
      const unseen = `已按回车、回复框已清空，但 ${seconds} 秒内评论列表里没有读到“${brief(text)}”`
      const result: ExecResult = tips.refused
        ? { ok: false, verified: false, pressed: true, detail: `没发出去：${unseen}${tips.text}` }
        : { ok: true, verified: false, detail: `${unseen}，不确定有没有发出去，再接着看 ${FOLLOW_MS / 1000} 秒${tips.text}` }
      return { ...result, later: follow({ refused: tips.refused, result }) }
    }
    ctx.step('verify', '回复框没有清空')
    // 按了回车但框里的字还在：多半没发出去，也可能只是页面反应慢。运营没动过页面的话把字删掉，免得留在框里
    const how = await tidyUp()
    const stuck = `按了回车，但 ${seconds} 秒内回复框没有清空`
    const result: ExecResult = { ...fail(`${tips.refused ? `没发出去：${stuck}` : `${stuck}，评论可能没有发出去，请到百应评论区看一眼`}。${how}${tips.text}`), pressed: true }
    return { ...result, later: follow({ refused: tips.refused, result, left: how }) }
  } catch (error) {
    if (error instanceof Aborted) {
      if (phase === 'before') return fail(`${stopped()}，没有输入，也没有发送`)
      if (phase === 'clicked') return fail(`${stopped()}：只点了一下回复框，没有输入，也没有发送`)
      if (phase === 'typed') return fail(`${stopped()}：回复框里留着没发出去的“${brief(text)}”，没有按回车，请手动删掉或自己发出去`)
      return {
        ok: true, verified: false, detail: `${stopped()}：已经按了回车，有没有发出去没有确认，请看一下评论列表`,
        ...(signal.reason === YIELD_TO_EXPLAIN && { yielded: true, later: follow() })
      }
    }
    if (phase === 'sent') return { ok: true, verified: false, detail: `已经按了回车，但回读时出错（${error instanceof Error ? error.message : String(error)}），有没有发出去没有确认`, later: follow() }
    if (error instanceof StaleReply) {
      const cleanup = phase === 'typed' ? `。${await tidyUp()}` : ''
      return { ...fail(error.message + cleanup), replyBlocked: true }
    }
    if (error instanceof Interrupted) {
      if (phase === 'typed') return fail(`${error.message}，没有按回车。回复框里可能留着没发出去的“${brief(text)}”，没有再动它，请运营自己处理`)
      return fail(`${error.message}，没有输入，也没有发送`)
    }
    const message = error instanceof Error ? error.message : String(error)
    const prefix = error instanceof Bail ? message : `页面操作出错：${message}`
    // 点之前页面没就绪：一下都没点，和被弹窗挡住一样不计入连续失败
    if (phase === 'before' && error instanceof PageNotReadyError) return { ...fail(`${message}，没有发送`), pageBusy: true }
    if (phase !== 'typed') return fail(`${prefix}，没有发送`)
    if (error instanceof Bail && !error.tidy) return fail(`${prefix}。没有按回车，也没有再动页面`)
    return fail(`${prefix}，没有按回车。${await tidyUp()}`)
  }
}
