/** 本场商品（自动）：百应页面上读到的商品，和挂上的产品信息。只读，主进程全在内存里查 */
import { useEffect, useRef, useState, type RefObject } from 'react'
import type { CatalogStatus, SessionProductRow } from '@shared/productCatalog'
import type { CartReadStatus } from '@shared/types'
import { loadCartRead } from '../console/cartRead'
import { sameValue } from './logic'

export const SESSION_POLL_MS = 5000

export interface SessionProducts {
  rows: SessionProductRow[]
  linked: number
  catalog: CatalogStatus
  /** 商品列表读到哪了；页面还没接上是 null */
  read: CartReadStatus | null
  live: boolean
}

async function load(): Promise<SessionProducts> {
  const [view, state, read] = await Promise.all([window.wzk.getSessionProducts!(), window.wzk.getState(), loadCartRead(window.wzk)])
  // 主进程给的也包括只写在手动表里、页面上没有的号，手动表里有的号标题也是手动填的；这里只要页面上读到的
  const titles = new Map(state.cart?.map((r) => [r.cartIndex, r.title]))
  const rows = view.rows.flatMap((r) => {
    const title = titles.get(r.cartIndex)
    return title === undefined ? [] : [{ ...r, title }]
  })
  return { rows, linked: rows.filter((r) => r.info === 'linked').length, catalog: view.catalog, read, live: state.liveStartedAt !== undefined }
}

/** 这一页打开时取一次，之后每 5 秒取一次；切到别的页就停。ref 挂在这一页里随便哪个元素上 */
export function useSessionProducts<T extends HTMLElement>(): { ref: RefObject<T | null>; data?: SessionProducts; problem?: string } {
  const ref = useRef<T>(null)
  const [shown, setShown] = useState(true)
  const [data, setData] = useState<SessionProducts>()
  const [problem, setProblem] = useState<string>()
  // 切走的页只是加了 hidden，还挂着。App 切页时每一页都会重新渲染，所以渲染完看一眼就行
  useEffect(() => setShown(!ref.current?.closest('[hidden]')))
  useEffect(() => {
    if (!shown) return
    if (typeof window.wzk?.getSessionProducts !== 'function') {
      setProblem('这个版本还读不到本场商品，升级软件后才有。')
      return
    }
    let live = true
    const refresh = async (first: boolean): Promise<void> => {
      try {
        // 主窗口切去直播控制时，这个界面自己不知道，要问主进程
        if (!first && (await window.wzk.getPanels()).top !== 'config') return
        const next = await load()
        if (!live) return
        setData((prev) => (sameValue(prev, next) ? prev : next))
        setProblem(undefined)
      } catch {
        if (live) setProblem('暂时读不到本场商品，过几秒会自己再试。')
      }
    }
    void refresh(true)
    const timer = setInterval(() => void refresh(false), SESSION_POLL_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [shown])
  return { ref, ...(data ? { data } : {}), ...(problem ? { problem } : {}) }
}
