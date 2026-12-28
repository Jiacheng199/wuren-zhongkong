/** 正在讲解的商品后面的小标签：它的资料在产品信息表里对上没有（RD-0092）。取不到就不显示，不猜 */
import { useEffect, useState } from 'react'
import { pageProductId, type SessionProductRow } from '@shared/productCatalog'
import type { EngineState } from '@shared/types'

/** 产品信息表更新了没有通知，隔一会儿再取一次 */
const POLL_MS = 30_000
/** 标签只说产品信息表；开播配置里导入的商品知识另算，回复评论照样会用 */
const ONLY_MANUAL = '回复评论只能用开播配置“商品”里导入的商品知识'

const MANUAL_UNUSED = '开播配置“商品”里手动填的这一行和页面对不上，价格和资料没用上'

export function explainInfoView(row: Pick<SessionProductRow, 'info' | 'facts' | 'manualUnused'>): { text: string; hint: string; tone: 'ok' | 'warn' | 'muted' } {
  const manual = row.manualUnused ? MANUAL_UNUSED : ONLY_MANUAL
  const also = row.manualUnused ? `；${MANUAL_UNUSED}` : ''
  switch (row.info) {
    case 'linked':
      return row.facts?.length
        ? { text: '资料已对上', hint: `产品信息表里有：${row.facts.map((f) => f.label).join('、')}${also}`, tone: 'ok' }
        : { text: '资料没填', hint: `产品信息表里有这款，但能用的几列都是空的${also}`, tone: 'warn' }
    case 'notFound':
      return { text: '产品表里没有', hint: `产品信息表里没有这款的商品 ID，${manual}`, tone: 'warn' }
    case 'noId':
      return { text: '没认出是哪款', hint: `页面没读到商品编号，按标题也没对上产品信息表，${manual}`, tone: 'warn' }
    case 'ambiguous':
      return { text: '对上不止一款', hint: `产品信息表里对上不止一款，${manual}`, tone: 'warn' }
    case 'empty':
      return { text: '产品表是空的', hint: `产品信息表还没有内容${also}`, tone: 'muted' }
  }
}

export function ExplainInfoTag({ state, cartIndex }: { state: Pick<EngineState, 'cart' | 'cartUpdatedAt' | 'currentExplain'>; cartIndex: number }) {
  const row = state.currentExplain?.cartIndex === cartIndex ? state.currentExplain : state.cart?.find((r) => r.cartIndex === cartIndex)
  // 换了商品，上一个的结果立刻不算
  const key = [cartIndex, pageProductId(row), row?.title].join('|')
  const [got, setGot] = useState<{ key: string; row: SessionProductRow | undefined } | null>(null)
  useEffect(() => {
    let alive = true
    const load = async (): Promise<void> => {
      const view = await window.wzk?.getSessionProducts?.().catch(() => undefined)
      if (alive) setGot({ key, row: view?.rows.find((r) => r.cartIndex === cartIndex) })
    }
    void load()
    const timer = window.setInterval(() => void load(), POLL_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [key, cartIndex, state.cartUpdatedAt])
  if (got?.key !== key || !got.row) return null
  const v = explainInfoView(got.row)
  return (
    <span className={`explain-info tone-${v.tone}`} title={v.hint}>
      {v.text}
    </span>
  )
}
