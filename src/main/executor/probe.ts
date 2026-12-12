/**
 * 页面探查工具（只在开发时用）：把当前页面的“按钮和结构清单”存成本地 JSON 文件，
 * 用来给真实中控台写规则。对页面只读，不点任何东西。
 * 清单里没有 cookie、账号、手机号、商品名、评论内容（见 src/preload/page/probe.ts 的脱敏说明）。
 *
 * 用法（开发时，在主进程里）：
 *   const file = await exportPageInventory(adapter.bridge, { dir: app.getPath('userData'), isPackaged: app.isPackaged })
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PageInventory } from '../../preload/page/probe'
import type { CartView, InputState, PageSnapshotEx } from '../../preload/page/protocol'

export interface ExportOptions {
  /** 存到哪个目录（会在里面建 page-probe 子目录） */
  dir: string
  /** 传 app.isPackaged：正式安装包里不允许用 */
  isPackaged: boolean
  now?: () => Date
}

export interface InventoryFile {
  inventory: PageInventory
  /** 用当前规则读这个页面的结果（只有数量和缺失项，没有内容） */
  rulesCheck: {
    page: string
    loggedIn: boolean
    live: boolean
    cartCount: number
    /** 购物车各字段读到了几行（只有数量） */
    cartFields: { title: number; price: number; stock: number; productId: number }
    /** 读到的序号是不是正好 1、2、3……连着排下来 */
    cartIndexesInOrder: boolean
    /** 按页面从上到下的顺序，每一行读到的序号（只是 1、2、3 这样的排位数字，不是商品内容）。用来查序号为什么不连续、有没有重复 */
    cartIndexes: number[]
    /** 正在讲解的是哪个序号 */
    explainingIndexes: number[]
    /** 认没认出“商品列表是虚拟列表、只画出了一部分”；按滚动区域高度估的商品总数 */
    cartPartial: boolean
    cartTotalEstimate?: number
    /**
     * 商品列表的“视野”（滚动找行要用的东西，只有数字）：画出了几行、各露出多少、有没有能发滚轮的位置、
     * 到顶 / 到底了没有、一行多高、露出来的行一共多高。桥不支持时没有。
     */
    cartView?: { rows: number; full: number; partial: number; hidden: number; hasWheelPoint: boolean; atStart?: boolean; atEnd?: boolean; rowHeight: number; visibleHeight: number }
    explainingCount: number
    grantCount: number
    hasOnlineCount: boolean
    hasLiveElapsed: boolean
    /** 读到了几条评论 */
    commentCount: number
    /**
     * 评论回复框和“给主播发消息”的输入框各找到了几个（正好 1 个才算找到）、回复框是不是空的、能不能输入。
     * 只有数量和是非，不带框里的字。桥不支持时没有。
     */
    replyBox?: { commentInputs: number; hostMessageInputs: number; empty?: boolean; editable?: boolean }
    missing: string[]
  }
}

export async function exportPageInventory(
  bridge: { probe(): Promise<PageInventory>; getSnapshot(): Promise<PageSnapshotEx>; cartView?(options?: { passive?: boolean }): Promise<CartView>; readInput?(key: string): Promise<InputState> },
  options: ExportOptions
): Promise<string> {
  if (options.isPackaged) throw new Error('页面探查只在开发时可用')
  const inventory = await bridge.probe()
  const snap = await bridge.getSnapshot()
  // 只看不动：探查不滚动页面
  const view = await bridge.cartView?.({ passive: true }).catch(() => undefined)
  const replyBox = await bridge.readInput?.('commentInput').catch(() => undefined)
  const hostBox = await bridge.readInput?.('hostMessageInput').catch(() => undefined)
  const content: InventoryFile = {
    inventory,
    rulesCheck: {
      page: snap.page,
      loggedIn: snap.loggedIn,
      live: snap.live,
      cartCount: snap.cart.length,
      cartFields: {
        title: snap.cart.filter((c) => c.title !== '').length,
        price: snap.cart.filter((c) => c.price !== undefined).length,
        stock: snap.cart.filter((c) => c.stock !== undefined).length,
        productId: snap.cart.filter((c) => c.productId !== undefined).length
      },
      cartIndexesInOrder: snap.cart.every((c, i) => c.cartIndex === i + 1),
      cartIndexes: snap.cart.map((c) => c.cartIndex),
      explainingIndexes: snap.cart.filter((c) => c.explaining).map((c) => c.cartIndex),
      cartPartial: snap.cartPartial === true,
      ...(snap.cartTotalEstimate !== undefined ? { cartTotalEstimate: snap.cartTotalEstimate } : {}),
      ...(view
        ? {
            cartView: {
              rows: view.rows.length,
              full: view.rows.filter((r) => r.visible === 'full').length,
              partial: view.rows.filter((r) => r.visible === 'partial').length,
              hidden: view.rows.filter((r) => r.visible === 'none').length,
              hasWheelPoint: !!view.wheelPoint,
              ...(view.atStart !== undefined ? { atStart: view.atStart } : {}),
              ...(view.atEnd !== undefined ? { atEnd: view.atEnd } : {}),
              rowHeight: Math.round(view.rowHeight),
              visibleHeight: Math.round(view.visibleHeight)
            }
          }
        : {}),
      explainingCount: snap.cart.filter((c) => c.explaining).length,
      grantCount: snap.grants.length,
      hasOnlineCount: snap.onlineCount !== undefined,
      hasLiveElapsed: snap.liveElapsedSec !== undefined,
      commentCount: inventory.commentCount ?? 0,
      ...(replyBox
        ? {
            replyBox: {
              commentInputs: replyBox.count,
              hostMessageInputs: hostBox?.count ?? 0,
              ...(replyBox.found ? { empty: (replyBox.value ?? '') === '', editable: replyBox.editable !== false } : {})
            }
          }
        : {}),
      missing: snap.missing
    }
  }
  const d = (options.now ?? (() => new Date()))()
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const dir = join(options.dir, 'page-probe')
  await mkdir(dir, { recursive: true })
  const file = join(dir, `页面清单-${stamp}.json`)
  await writeFile(file, JSON.stringify(content, null, 2), 'utf8')
  return file
}
