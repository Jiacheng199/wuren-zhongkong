/**
 * 页面改价（flashStart / flashEnd）：把某个商品的价格（和库存）改成目标值。
 *
 * 步骤：核对商品（序号、商品编号、标题）→ 点“改价”→ 等改价窗口出现，核对窗口里是不是这个商品
 * → 点输入框、用真实键盘清空再打字（不直接改输入框的值）→ 核对填进去的内容 → 点“保存”
 * → 重新读页面，确认价格和库存已生效、窗口已关闭。
 *
 * 任何一步对不上就停手：窗口已经打开的，点“取消”退出来，不留下“改了一半”的状态。
 * 中止（一键接管）后立刻停，不再发任何点击和按键——这时窗口可能还开着（没有保存），由运营手动关。
 * 不重试：改价失败就如实返回失败。
 */
import type { CartItem, LocateResult, Rect } from '@shared/adapter'
import type { ExecResult } from '@shared/engine'
import type { ActionRecord } from '@shared/types'
import type { FormState, LocateTargetEx, PageSnapshotEx } from '../../preload/page/protocol'

export const PRICE_FORM = 'priceForm'
export const EDIT_PRICE_BUTTON = 'editPrice'

/** 改价需要的桥（createPageBridge 返回的桥都有） */
export interface FlashBridge {
  getSnapshot(): Promise<PageSnapshotEx>
  locate(target: LocateTargetEx): Promise<LocateResult>
  clickAt(rect: Rect, signal?: AbortSignal): Promise<void>
  readForm(key: string): Promise<FormState>
  typeText(text: string, signal?: AbortSignal): Promise<void>
  pressKey(key: string, times?: number, signal?: AbortSignal): Promise<void>
}

export interface FlashContext {
  bridge: FlashBridge
  now(): number
  verifyTimeoutMs: number
  verifyPollMs: number
  /** 等到可以发下一次点击（和上一次至少隔 minClickIntervalMs）；被中止时立刻返回 */
  waitClickSlot(signal: AbortSignal): Promise<void>
  noteClick(): void
  sleep(ms: number, signal: AbortSignal): Promise<void>
  step(name: 'snapshot' | 'locate' | 'click' | 'type' | 'verify', detail: string): void
  /** 配置里这个商品的标题，用来和页面核对；不知道就返回 undefined */
  expectedTitle(record: ActionRecord): string | undefined
  texts: { edit: string[]; save: string[]; cancel: string[] }
}

const squash = (s: string | undefined): string => (s ?? '').replace(/\s+/g, '')
const fail = (detail: string): ExecResult => ({ ok: false, verified: false, detail })
const samePrice = (a: number | undefined, b: number): boolean => a !== undefined && Math.abs(a - b) < 0.005
const yuan = (n: number | undefined): string => (n === undefined ? '读不到' : `${Math.round(n * 100) / 100} 元`)

/** 两个标题算不算同一个商品：去掉空白后相同，或者一个包含另一个（页面上可能带前后缀） */
export function titlesMatch(a: string, b: string): boolean {
  const x = squash(a)
  const y = squash(b)
  if (!x || !y) return false
  if (x === y) return true
  return Math.min(x.length, y.length) >= 4 && (x.includes(y) || y.includes(x))
}

/** 要打进输入框的价格：最多两位小数，不带多余的 0 */
export function priceText(price: number): string {
  return String(Math.round(price * 100) / 100)
}

class Aborted extends Error {}
/** 停手：phase 之后不能再继续 */
class Bail extends Error {}

export async function runFlash(ctx: FlashContext, record: ActionRecord, signal: AbortSignal): Promise<ExecResult> {
  const { bridge } = ctx
  const cartIndex = record.cartIndex
  const toPrice = record.toPrice
  const toStock = record.toStock
  if (cartIndex === undefined) return fail('改价动作没有带商品序号')
  if (toPrice === undefined || !Number.isFinite(toPrice) || toPrice <= 0) return fail('改价动作没有带正确的目标价')
  if (Math.abs(Math.round(toPrice * 100) - toPrice * 100) > 1e-6) return fail(`目标价 ${toPrice} 超过两位小数，没有操作`)
  if (toStock !== undefined && (!Number.isInteger(toStock) || toStock < 0)) return fail(`目标库存 ${toStock} 不是正确的数量，没有操作`)

  /** 做到哪一步了：决定出错或中止时怎么收尾、怎么说 */
  let phase: 'before' | 'opened' | 'saved' = 'before'
  const check = (): void => {
    if (signal.aborted) throw new Aborted()
  }
  const guarded = async <T>(promise: Promise<T>): Promise<T> => {
    const value = await promise
    check()
    return value
  }
  /** 反复读，直到 read 返回了东西或者超时 */
  const waitFor = async <T>(read: () => Promise<T | undefined>, timeoutMs: number): Promise<T | undefined> => {
    const deadline = ctx.now() + timeoutMs
    for (;;) {
      const value = await guarded(read())
      if (value !== undefined) return value
      if (ctx.now() >= deadline) return undefined
      await ctx.sleep(ctx.verifyPollMs, signal)
      check()
    }
  }
  /** 找到目标、核对文字、确认没被挡住，然后点一下 */
  const clickOn = async (target: LocateTargetEx, label: string, expected: string[] | null): Promise<void> => {
    const found = await guarded(bridge.locate(target))
    ctx.step('locate', `${label} found=${found.found} text=${found.text ?? ''} visible=${String(found.visible)}`)
    if (!found.found || !found.rect) throw new Bail(`页面上找不到${label}`)
    if (expected && !expected.map(squash).includes(squash(found.text))) throw new Bail(`${label}上的文字是“${found.text ?? ''}”，和预期的“${expected.join(' / ')}”不一致`)
    if (!found.visible) throw new Bail(`${label}被遮住了或不在屏幕内`)
    await ctx.waitClickSlot(signal)
    check()
    try {
      await bridge.clickAt(found.rect, signal)
    } catch (error) {
      check()
      throw error
    }
    ctx.noteClick()
    ctx.step('click', label)
  }
  /** 发按键：桥发现已中止会抛错，这里统一换成“已中止” */
  const keys = async (sending: Promise<void>): Promise<void> => {
    try {
      await sending
    } catch (error) {
      check()
      throw error
    }
    check()
  }
  const findItem = (snap: PageSnapshotEx): CartItem[] => snap.cart.filter((c) => c.cartIndex === cartIndex)
  const reached = (item: CartItem | undefined): boolean => !!item && samePrice(item.price, toPrice) && (toStock === undefined || item.stock === toStock)
  const target = `${yuan(toPrice)}${toStock === undefined ? '' : `、库存 ${toStock}`}`

  /** 用真实键盘把一个输入框改成 text：点一下 → 清空 → 打字 → 核对 */
  const fill = async (field: 'price' | 'stock', name: string, text: string): Promise<void> => {
    const before = (await guarded(bridge.readForm(PRICE_FORM))).fields[field]
    if (!before?.found) throw new Bail(`改价窗口里找不到${name}输入框`)
    if (before.editable === false) throw new Bail(`${name}输入框现在不能填`)
    await clickOn({ type: 'formField', form: PRICE_FORM, field }, `${name}输入框`, null)
    const focused = await waitFor(async () => ((await bridge.readForm(PRICE_FORM)).fields[field]?.focused ? true : undefined), 1000)
    if (!focused) throw new Bail(`点了${name}输入框，但它没有获得输入焦点`)
    // 光标可能在中间：往前删、往后删各按够原来的字数
    const length = (before.value ?? '').length
    if (length > 0) {
      await keys(bridge.pressKey('Backspace', length, signal))
      await keys(bridge.pressKey('Delete', length, signal))
      const cleared = await waitFor(async () => ((await bridge.readForm(PRICE_FORM)).fields[field]?.value === '' ? true : undefined), 1000)
      if (!cleared) throw new Bail(`${name}输入框里原来的内容清不掉`)
    }
    await keys(bridge.typeText(text, signal))
    const typed = await waitFor(async () => ((await bridge.readForm(PRICE_FORM)).fields[field]?.value === text ? true : undefined), 1000)
    if (!typed) {
      const now = (await guarded(bridge.readForm(PRICE_FORM))).fields[field]?.value ?? ''
      throw new Bail(`${name}输入框填不进去：要填“${text}”，框里是“${now}”`)
    }
    ctx.step('type', `${name}输入框填了 ${text}`)
  }

  /** 收尾：窗口开着就点“取消”，然后看窗口是不是真的关了、价格有没有被动过 */
  const cancelOut = async (): Promise<string> => {
    try {
      const form = await guarded(bridge.readForm(PRICE_FORM))
      if (!form.open) return '改价窗口已经关闭'
      await clickOn({ type: 'formButton', form: PRICE_FORM, button: 'cancel' }, '“取消”按钮', ctx.texts.cancel)
      const closed = await waitFor(async () => ((await bridge.readForm(PRICE_FORM)).open ? undefined : true), ctx.verifyTimeoutMs)
      return closed ? '已点“取消”关闭改价窗口，没有保存' : '点了“取消”但改价窗口没有关掉，请手动关闭（没有保存）'
    } catch (error) {
      if (error instanceof Aborted) throw error
      return `改价窗口没能自动关掉，请手动点“取消”（${error instanceof Error ? error.message : String(error)}）`
    }
  }

  try {
    check()
    // 1. 读页面，核对商品
    const snap = await guarded(bridge.getSnapshot())
    ctx.step('snapshot', `页面 ${snap.page}，购物车 ${snap.cart.length} 个`)
    if (!snap.loggedIn || snap.page === 'login') return fail('登录已失效，请重新登录')
    if (snap.page !== 'liveConsole') return fail('当前不在直播中控台页面')
    const items = findItem(snap)
    if (items.length === 0) return fail(`购物车里没有 ${cartIndex} 号商品`)
    if (items.length > 1) return fail(`购物车里有 ${items.length} 个 ${cartIndex} 号商品，不知道该改哪个`)
    const item = items[0]!
    if (record.productId && item.productId && record.productId !== item.productId) return fail(`${cartIndex} 号现在是另一个商品（页面上的商品编号和配置的对不上），没有改价`)
    const expectedTitle = ctx.expectedTitle(record)
    if (expectedTitle && !titlesMatch(expectedTitle, item.title)) return fail(`${cartIndex} 号在页面上是“${item.title}”，和配置的“${expectedTitle}”不是同一个商品，没有改价`)
    if (item.price === undefined) return fail(`读不到 ${cartIndex} 号商品现在的价格，没有改价`)
    if (toStock !== undefined && item.stock === undefined) return fail(`读不到 ${cartIndex} 号商品现在的库存，没有改价`)
    if (reached(item)) return { ok: true, verified: true, detail: `${cartIndex} 号已经是 ${target}，没有操作` }
    const original = { price: item.price, stock: item.stock }

    // 2. 改价窗口不能已经开着（可能是运营正在手动改）
    if ((await guarded(bridge.readForm(PRICE_FORM))).open) return fail('改价窗口已经开着（可能是运营正在操作），没有动它')

    // 3. 打开改价窗口
    try {
      await clickOn({ type: 'cartButton', cartIndex, button: EDIT_PRICE_BUTTON }, `${cartIndex} 号商品的“改价”按钮`, ctx.texts.edit)
    } catch (error) {
      if (error instanceof Bail) return fail(`${error.message}，没有改价`)
      throw error
    }
    // 点击已经发出去了：从这里开始，窗口就可能是开着的
    phase = 'opened'
    const opened = await waitFor(async () => {
      const f = await bridge.readForm(PRICE_FORM)
      return f.open ? f : undefined
    }, ctx.verifyTimeoutMs)
    if (!opened) return fail('点了“改价”，但改价窗口没有出现，价格没有改动')

    try {
      // 4. 核对窗口里是不是这个商品、该有的东西都在
      const shownIndex = opened.info['index'] === undefined ? undefined : Number(/\d+/.exec(opened.info['index'])?.[0])
      if (shownIndex !== undefined && shownIndex !== cartIndex) throw new Bail(`改价窗口里是 ${shownIndex} 号商品，不是要改的 ${cartIndex} 号`)
      const shownTitle = opened.info['title']
      if (shownTitle && item.title && !titlesMatch(shownTitle, item.title)) throw new Bail(`改价窗口里的商品是“${shownTitle}”，不是要改的“${item.title}”`)
      if (!opened.buttons['save']?.found) throw new Bail('改价窗口里找不到“保存”按钮')
      if (!opened.buttons['cancel']?.found) throw new Bail('改价窗口里找不到“取消”按钮')
      if (!opened.fields['price']?.found) throw new Bail('改价窗口里找不到价格输入框')
      if (toStock !== undefined && !opened.fields['stock']?.found) throw new Bail('改价窗口里找不到库存输入框')

      // 5. 填价格和库存
      await fill('price', '价格', priceText(toPrice))
      if (toStock !== undefined) await fill('stock', '库存', String(toStock))

      // 6. 保存前再整体核对一遍：填的是不是目标值、窗口里还是不是这个商品
      const ready = await guarded(bridge.readForm(PRICE_FORM))
      if (!ready.open) throw new Bail('改价窗口自己关掉了')
      if (!samePrice(Number(ready.fields['price']?.value), toPrice)) throw new Bail(`保存前核对：价格输入框里是“${ready.fields['price']?.value ?? ''}”，不是 ${priceText(toPrice)}`)
      if (toStock !== undefined && ready.fields['stock']?.value !== String(toStock)) throw new Bail(`保存前核对：库存输入框里是“${ready.fields['stock']?.value ?? ''}”，不是 ${toStock}`)
      const readyIndex = ready.info['index'] === undefined ? undefined : Number(/\d+/.exec(ready.info['index'])?.[0])
      if (readyIndex !== undefined && readyIndex !== cartIndex) throw new Bail(`保存前核对：改价窗口里变成了 ${readyIndex} 号商品`)

      // 7. 保存
      await clickOn({ type: 'formButton', form: PRICE_FORM, button: 'save' }, '“保存”按钮', ctx.texts.save)
      phase = 'saved'
    } catch (error) {
      if (!(error instanceof Bail)) throw error
      const how = await cancelOut()
      const after = findItem(await guarded(bridge.getSnapshot()))[0]
      const untouched = samePrice(after?.price, original.price) && after?.stock === original.stock
      return fail(`${error.message}，已停手。${how}。${untouched ? `页面上的价格没有变（${yuan(original.price)}）` : `注意：页面上现在是 ${yuan(after?.price)}、库存 ${after?.stock ?? '读不到'}，请人工核对`}`)
    }

    // 8. 回读：价格和库存生效了、窗口关了，才算成功
    const done = await waitFor(async () => {
      const [after, form] = [await bridge.getSnapshot(), await bridge.readForm(PRICE_FORM)]
      return reached(findItem(after)[0]) && !form.open ? true : undefined
    }, ctx.verifyTimeoutMs)
    if (done) {
      ctx.step('verify', '价格和库存已生效')
      return { ok: true, verified: true, detail: `${cartIndex} 号已改成 ${target}（原来 ${yuan(original.price)}），页面回读一致` }
    }
    ctx.step('verify', `${ctx.verifyTimeoutMs} 毫秒内没有生效`)
    const stillOpen = (await guarded(bridge.readForm(PRICE_FORM))).open
    const how = stillOpen ? await cancelOut() : '改价窗口已经关闭'
    const after = findItem(await guarded(bridge.getSnapshot()))[0]
    if (reached(after)) return { ok: true, verified: true, detail: `${cartIndex} 号已改成 ${target}（生效得比较慢），页面回读一致` }
    const untouched = samePrice(after?.price, original.price) && after?.stock === original.stock
    return fail(
      `点了“保存”，但 ${Math.round(ctx.verifyTimeoutMs / 100) / 10} 秒内页面没有变成 ${target}。${how}。` +
        (untouched ? `页面上还是原来的 ${yuan(original.price)}，改价没有生效` : `注意：页面上现在是 ${yuan(after?.price)}、库存 ${after?.stock ?? '读不到'}，和目标、原价都不一样，请人工核对`)
    )
  } catch (error) {
    if (error instanceof Aborted) {
      if (phase === 'before') return fail('已中止（一键接管），没有改价')
      if (phase === 'opened') return fail('已中止（一键接管）：改价窗口可能还开着，没有点保存，请手动点“取消”关掉')
      return fail('已中止（一键接管）：已经点了“保存”，结果没有确认，请人工核对价格')
    }
    // 页面不回答之类的意外：窗口可能开着就尽量点“取消”退出来，然后如实报失败
    const message = error instanceof Error ? error.message : String(error)
    if (phase === 'before') return fail(`页面操作出错：${message}，没有改价`)
    if (phase === 'saved') return fail(`页面操作出错：${message}。已经点了“保存”，结果没有确认，请人工核对价格`)
    try {
      return fail(`页面操作出错：${message}，已停手。${await cancelOut()}`)
    } catch {
      return fail(`页面操作出错：${message}，已停手。改价窗口可能还开着，请手动点“取消”关掉`)
    }
  }
}
