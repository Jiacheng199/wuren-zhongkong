/** 商品下面那一小行：公司货号和抖店商品 ID（RD-0101）。操作台和开播配置“商品”页共用。只给人看，讲解点哪一行不看它 */
import { memo, useEffect, useState } from 'react'
import { pageProductId, type StyleNoLookup } from '@shared/productCatalog'
import type { CartRow } from '@shared/types'
import './productIds.css'

/** 产品信息表更新了没有通知，隔一会儿再取一次 */
export const STYLE_NO_POLL_MS = 10_000

const MISS: Record<'none' | 'empty' | 'notFound' | 'ambiguous', { text: string; hint: string }> = {
  none: { text: '没读到', hint: '产品信息表里有这个商品 ID，但没读到公司货号' },
  empty: { text: '产品表是空的', hint: '产品信息表还没有内容，查不了货号' },
  notFound: { text: '表里没有', hint: '产品信息表里没有这个商品 ID。照着它在表里补上，货号就会出来' },
  ambiguous: { text: '对上不止一款', hint: '产品信息表里这个商品 ID 对上不止一款，不猜是哪个货号' }
}

export function styleNoView(s: StyleNoLookup): { text: string; hint: string; missing: boolean } {
  if (typeof s !== 'string' && s.length) return { text: s.join('、'), hint: `公司货号：${s.join('、')}`, missing: false }
  return { ...MISS[typeof s === 'string' ? s : 'none'], missing: true }
}

export const ProductIds = memo(function ProductIds({ id, styleNos }: { id?: string; styleNos?: StyleNoLookup }) {
  if (!id) return <span className="pid" title="这一行没读到抖店商品 ID，查不了货号；不按商品名猜">商品 ID 没读到</span>
  const style = styleNos && styleNoView(styleNos)
  return (
    <span className="pid">
      {style && (
        <span className={`pid-style${style.missing ? ' is-missing' : ''}`} title={style.hint}>
          <span className="pid-label">货号 </span>
          <span className="pid-code">{style.text}</span>
        </span>
      )}
      <span className="pid-id" title="从百应页面读到的抖店商品 ID。点一下选中，按 Ctrl+C 复制">
        <span className="pid-label">ID </span>
        <span className="pid-num">{id}</span>
      </span>
    </span>
  )
})

/** 商品 ID → 公司货号，主进程查好的。商品一变马上再取；没有商品（操作台折叠着）不取，取不到留着上一次的 */
export function useStyleNos(cart: readonly CartRow[] | undefined): ReadonlyMap<string, StyleNoLookup> {
  const [map, setMap] = useState<ReadonlyMap<string, StyleNoLookup>>(() => new Map())
  const key = (cart ?? []).flatMap((r) => pageProductId(r) ?? []).join()
  useEffect(() => {
    if (!key) return
    let alive = true
    const load = async (): Promise<void> => {
      const view = await window.wzk?.getSessionProducts?.().catch(() => undefined)
      if (alive && view) setMap(new Map(view.rows.flatMap((r) => (r.productId && r.styleNos ? [[r.productId, r.styleNos] as const] : []))))
    }
    void load()
    const timer = window.setInterval(() => void load(), STYLE_NO_POLL_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [key])
  return map
}
