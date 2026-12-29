import type { PageSnapshotEx as Snapshot } from '../../preload/page/protocol'
import type { installBackgroundExplain } from './backgroundExplain'
import type { PageBridgeEx } from './bridge'
import { createCartCatalog, type CatalogRow } from './cartCatalog'
import { createCartSweeper, type CartSweeper, type SweepResult } from './cartSweep'
import { hiddenHint } from './hiddenWorkPage'
import { liveKey } from './pairedExplain'
import type { PageConnection } from './wire'

type Background = NonNullable<ReturnType<typeof installBackgroundExplain>>
// 行标识只能在原页使用。跨页必须能核实平台商品编号。
const pairedKey = (s: Snapshot) => s.cart.length && s.cart.every(r => r.productId) ? liveKey(s) : undefined
const unavailable = (s: Snapshot) => !s.loggedIn || s.page !== 'liveConsole' || s.offline || s.cartRestricted ||
  s.missing.some(m => ['rules', 'cart', 'cart.index', 'cart.title'].includes(m))
type Row = Omit<CatalogRow, 'seenAt'>
const id = (r: Row) => r.productId ? 'product:' + r.productId : r.pageRowId ? 'row:' + r.pageRowId : ''
const same = (a: Row, b: Row) => !!id(a) && id(a) === id(b) && a.title === b.title && a.pageRowId === b.pageRowId
function conflicts(old: Row[], rows: Row[]) {
  return rows.some(r => old.some(o => (o.cartIndex === r.cartIndex || (!!id(r) && id(o) === id(r))) &&
    (o.cartIndex !== r.cartIndex || !same(o, r))))
}
function prefix(rows: Row[]) {
  const gap = rows.findIndex((r, i) => r.cartIndex !== i + 1)
  return gap < 0 ? rows.length : gap
}
const valid = (rows: Row[]) => rows.every(r => id(r) && r.title.trim() && Number.isInteger(r.cartIndex) && r.cartIndex > 0) &&
  new Set(rows.map(id)).size === rows.length && new Set(rows.map(r => r.cartIndex)).size === rows.length

export function automaticCart(source: PageBridgeEx, background: Background, connection: PageConnection, fallback: CartSweeper, busy: () => boolean): CartSweeper {
  const { catalog } = connection
  let checkpoint: { key?: string; lease?: () => boolean; bridge: PageBridgeEx; stage: typeof catalog; expires: number; estimate?: number } | undefined
  let latest: Snapshot | undefined
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let scan: CartSweeper | undefined
  let scanEpoch = -1
  let pending: Promise<SweepResult> | undefined
  let message = ''
  let completeAt: number | undefined
  let stopped = false
  let quietUntil = 0
  let retryMs = 0
  let endCheck: ReturnType<typeof setTimeout> | undefined
  /** 原页的列表最初滚在哪。补读中途被打断、出错重来都留着，读完滚回去才清 */
  let origin: { top?: number } = {}
  const independent = (s: Snapshot) => background.originalOnly?.() ? undefined : pairedKey(s)
  function blocked() {
    if (busy() || Date.now() < quietUntil) return '等待当前操作结束'
    if (background.ready?.() === false) {
      return background.describeGuard?.(latest)?.cartMessage ?? '未自动补读商品列表：等待直播工作页或同场核验就绪'
    }
    if (latest && liveKey(latest) && !pairedKey(latest) && !background.originalOnly?.()) {
      return !background.work?.allowed()
        ? '未自动补读商品列表：商品行缺少稳定商品编号（暂不跨页补读），且原直播页当前在前台显示。请点顶部“后台运行”或切到其他标签隐藏原页后在原页补读'
        : '未自动补读商品列表：商品行缺少稳定商品编号，暂不跨页补读'
    }
    if (!background.work?.allowed()) {
      return background.describeGuard?.(latest)?.cartMessage ?? `未自动补读商品列表：${hiddenHint}`
    }
  }

  function invalidate(reason: string) {
    generation++
    checkpoint = undefined
    retryMs = 0
    clearTimeout(endCheck)
    endCheck = undefined
    clearTimeout(timer)
    timer = undefined
    scan?.stop()
    fallback.stop()
    catalog.clear()
    completeAt = undefined
    message = reason
  }
  function markComplete() {
    checkpoint = undefined
    retryMs = 0
    completeAt = Date.now()
    message = ''
    return completeAt
  }
  function schedule(delay: number) {
    if (timer || stopped || !latest?.cartPartial || !latest.live) return
    timer = setTimeout(() => {
      timer = undefined
      if (busy() || pending || fallback.isSweeping() || background.ready?.() === false) schedule(2000)
      else if (latest) {
        const reason = Date.now() < quietUntil ? '等待当前操作结束' : independent(latest) ? undefined : blocked()
        if (!reason) void read(false)
        else {
          message = reason
          schedule(2000)
        }
      }
    }, delay)
  }
  function observe(s: Snapshot) {
    const prev = latest
    latest = s
    if (unavailable(s)) {
      invalidate(s.cartRestricted ? '请恢复全部商品和默认排序，随后自动补读' : s.offline ? '网络已断开，重连后自动读取' : '等待登录或商品列表加载')
      latest = undefined
      return
    }
    if (prev?.live && !s.live) {
      invalidate('直播已结束，等待下一场')
      latest = undefined
      return
    }
    const old = catalog.rows()
    const changed = !prev || liveKey(prev) !== liveKey(s) || prev.live !== s.live ||
      prev.cartTotalEstimate !== s.cartTotalEstimate || prev.cartPartial !== s.cartPartial ||
      conflicts(old, s.cart) || (!!checkpoint && (independent(s) !== checkpoint.key || conflicts(checkpoint.stage.rows(), s.cart)))
    if (changed) invalidate('商品列表有变化，正在重新核对')
    if (s.cart.length && (new Set(s.cart.map(r => r.cartIndex)).size !== s.cart.length ||
        s.cart.some(r => !r.title.trim() || !Number.isInteger(r.cartIndex) || r.cartIndex < 1))) {
      invalidate('商品序号或标题无法核对，等待页面更新')
      latest = undefined
      return
    }
    if (!s.cartPartial) {
      if (!s.cart.length) catalog.clear()
      else catalog.ingest(s)
      message = ''
      return
    }
    if (!valid(s.cart)) {
      invalidate('商品标识缺失或重复，等待页面更新')
      catalog.ingest(s)
      return
    }
    catalog.ingest(s)
    if (!pairedKey(s) && !completeAt) message = blocked() ?? '仅显示已读取的商品，等待后台补读完整列表'
    if (!completeAt && !pending) {
      schedule(400)
      if (s.cartAtEnd && !endCheck && !pairedKey(s)) {
        // 运营自己浏览完所有行时也可读全，无需再滚一次。等到底懒加载结束。
        endCheck = setTimeout(() => {
          endCheck = undefined
          if (!latest?.cartAtEnd || pending || !latest.live) return
          const rows = catalog.rows()
          const end = Math.max(...latest.cart.map(r => r.cartIndex))
          if (rows.length !== end || !valid(rows) || rows.some((r, i) => r.cartIndex !== i + 1)) return
          catalog.confirmEnd(end)
          markComplete()
          connection.reportCart()
          clearTimeout(timer)
          timer = undefined
          // 补读到底、还没滚回去就被打断了：马上再读一遍，把列表滚回去
          schedule(origin.top === undefined ? 120000 : 1000)
        }, 1500)
      }
    }
  }
  connection.setCartReader(observe)
  const off = background.onNavigation(() => {
    latest = undefined
    origin = {}
    invalidate('等待直播间加载')
    connection.reportCart()
  })
  const failure = (manual: boolean, reason: string): SweepResult => ({
    manual, status: 'stopped', steps: 0, complete: false, reason, known: catalog.rows().length, missing: catalog.missing()
  })
  async function collect(key: string | undefined, epoch: number, manual: boolean): Promise<SweepResult> {
    const identity = latest && liveKey(latest)
    let invalid = false
    try {
      const lease = key ? undefined : await background.work.lease()
      const bridge = key ? background.reader(key) : source
      const current = () => epoch === generation && !busy() && background.ready?.() !== false && (lease ? lease() : background.current(bridge))
      if (!current()) throw Error('本轮已失效')
      if (!checkpoint || checkpoint.bridge !== bridge || checkpoint.key !== key || checkpoint.expires <= Date.now() ||
          (checkpoint.lease && !checkpoint.lease())) {
        checkpoint = { key, lease, bridge, stage: createCartCatalog(), expires: Date.now() + 90000 }
      }
      const saved = checkpoint
      const stage = saved.stage
      const resumeIndex = prefix(stage.rows())
      scanEpoch = epoch
      scan = createCartSweeper({
        bridge: {
          async getSnapshot() {
            const snap = await bridge.getSnapshot()
            if (!current() || !snap.live || unavailable(snap) || liveKey(snap) !== identity ||
                !valid(snap.cart) || !snap.cart.length || (key && !pairedKey(snap))) {
              invalid = true
              throw Error('后台商品暂时无法核实')
            }
            return snap
          },
          cartView: () => bridge.cartView({ passive: true }),
          async scrollAt(point, delta, signal) {
            if (!current()) throw Error('本轮已失效')
            if (lease) await bridge.scrollCartBy(delta, signal, Date.now() + 200)
            else await bridge.scrollAt(point, delta, signal, current)
          }
        },
        resumeIndex, ...(lease && { origin }), catalog: stage, isBusy: busy, isAllowed: current, stepGapMs: lease ? 40 : 180, settlePollMs: lease ? 65 : 100,
        ingest(s) {
          if (!current()) throw Error('本轮已失效')
          if ((lease && (s.url !== latest?.url || s.cartTotalEstimate !== latest.cartTotalEstimate)) ||
              conflicts(stage.rows(), s.cart) || conflicts(catalog.rows(), s.cart) ||
              !s.cartPartial || (saved.estimate !== undefined && s.cartTotalEstimate !== saved.estimate)) {
            invalid = true
            throw Error('后台排品不一致')
          }
          saved.estimate = s.cartTotalEstimate
          stage.ingest(s)
          // 同一隐藏原页刚核实的行立即可供讲解，谁在讲解也一起更新（页面自己报得慢，滚得快时会漏掉讲解中的那一行）；
          // 独立页仍须整轮一致才可合并。
          if (lease) connection.ingest(s)
        }
      })
      const result = await scan.sweepNow()
      if (!current() || result.status !== 'done' || !result.complete) {
        if (!current()) invalid = true
        throw Error(result.reason || '尚未读全')
      }
      const front = await source.getSnapshot()
      const rows = stage.rows()
      if (!current() || !front.live || unavailable(front) || liveKey(front) !== identity || !front.cartPartial || !front.cart.length ||
          front.cartTotalEstimate !== latest?.cartTotalEstimate || !valid(rows) || !valid(front.cart) ||
          rows.length !== stage.total() || rows.some((r, i) => r.cartIndex !== i + 1) ||
          [...front.cart, ...catalog.rows()].some(r => !rows[r.cartIndex - 1] || !same(r, rows[r.cartIndex - 1]!))) {
        invalid = true
        throw Error('两页商品或场次不一致')
      }
      // 只提交本轮商品，讲解、评论、在线人数仍完全来自前台。
      const at = markComplete()
      origin = {}
      catalog.clear()
      catalog.ingest({ at, cart: rows.map(r => ({ ...r, explaining: false })) })
      catalog.confirmEnd(rows.length)
      connection.reportCart()
      return { ...result, manual }
    } catch (err) {
      const reason = (err instanceof Error && err.message.includes('不一致') ? '商品或场次不一致' : '本轮未能读全商品') + '，稍后自动重试'
      if (epoch === generation) {
        const delay = Math.min(60000, retryMs * 2 || 8000)
        checkpoint = undefined
        if (!completeAt || invalid) {
          invalidate(reason)
          if (latest) catalog.ingest(latest)
        } else {
          message = reason
        }
        retryMs = delay
        connection.reportCart()
      }
      return failure(manual, reason)
    } finally {
      scan = undefined
    }
  }
  function read(manual: boolean): Promise<SweepResult> {
    if (pending) return pending
    const key = latest && independent(latest)
    if (!latest) return Promise.resolve(failure(manual, message || '等待商品列表加载'))
    if (!latest.cartPartial && latest.cart.length && !unavailable(latest)) {
      return Promise.resolve({ ...failure(manual, ''), status: 'done', complete: true })
    }
    if (!latest.live || background.ready?.() === false) {
      const why = !latest.live
        ? '直播尚未开始，开播后再补读'
        : (background.describeGuard?.(latest)?.cartMessage ?? '未自动补读商品列表：等直播工作页就绪后再补读')
      return Promise.resolve(failure(manual, why))
    }
    const reason = key ? undefined : blocked()
    if (reason) return Promise.resolve(failure(manual, reason))
    clearTimeout(timer)
    timer = undefined
    const epoch = generation
    pending = collect(key, epoch, manual).finally(() => {
      pending = undefined
      schedule(retryMs || (completeAt ? 120000 : 500))
    })
    return pending
  }
  return {
    ...fallback,
    readAll: () => read(true),
    sweepNow: () => read(false),
    start: () => schedule(400),
    stop() { stopped = true; off(); invalidate('读取已停止') },
    async pause() {
      // 不让执行器等待后台的快照请求，失效后连登记中的滚轮也不能发出。
      if (pending) {
        generation++
        scan?.stop()
        // 恢复时只信从 1 开始的连续段。动作可能把列表滚到任何一页。
        if (checkpoint) {
          const rows = checkpoint.stage.rows()
          const count = prefix(rows)
          const attached = checkpoint.lease ? checkpoint.lease() : background.current(checkpoint.bridge)
          if (!count || !attached) checkpoint = undefined
          else if (count < rows.length || checkpoint.stage.totalConfirmed()) {
            const stage = createCartCatalog()
            stage.ingest({ at: Date.now(), cartPartial: true, cart: rows.slice(0, count).map(row => ({ ...row, explaining: false })) })
            checkpoint = { ...checkpoint, stage }
          }
        }
        message = '等当前操作结束后自动补读'
        retryMs = 3000
      }
      await fallback.pause()
    },
    noteAction() { quietUntil = Date.now() + 3000; fallback.noteAction() },
    isSweeping: () => !!pending || fallback.isSweeping(),
    getStatus() {
      const status = fallback.getStatus()
      const count = checkpoint && checkpoint.expires > Date.now() ? prefix(checkpoint.stage.rows()) : 0
      if (scan && scanEpoch === generation) {
        const progress = scan.getStatus()
        return { ...progress, known: Math.max(progress.known, status.known), complete: false, totalConfirmed: false, state: 'reading' }
      }
      if (!status.complete && count > status.known) status.known = count
      if (latest && !latest.cartPartial && !latest.cart.length) return { ...status, total: 0, totalConfirmed: true, complete: true }
      if (completeAt && Date.now() - completeAt > 150000) return { ...status, totalConfirmed: false, complete: false, reason: { code: 'retryLater', message: '列表已过期，等待空闲后重新读取' } }
      if (completeAt && retryMs) return { ...status, complete: false, totalConfirmed: false, reason: { code: 'retryLater', message: '保留上次完整列表，' + message } }
      if (completeAt) return { ...status, lastCompleteAt: completeAt }
      if (message && !status.complete) return { ...status, reason: { code: 'notAllowed', message } }
      return status
    }
  }
}
