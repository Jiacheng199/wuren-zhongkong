/** “商品”页的“产品信息表”一节。改了就生效，不进顶栏的“保存” */
import { PRODUCT_FACT_COLUMNS, type ProductTableView } from '@shared/productCatalog'
import { useEffect, useState } from 'react'
import { Fold, Section } from './fields'
import { describeProductTable } from './productTable'

export function ProductTableSection() {
  const [view, setView] = useState<ProductTableView>()
  const [asked, setAsked] = useState(false)
  const [error, setError] = useState('')
  const api = window.wzk
  const run = (p: Promise<ProductTableView> | undefined): void => {
    void p?.then((v) => { setView(v); setError('') }, () => setError('暂时读不到产品信息表的情况'))
  }
  useEffect(() => {
    if (!api?.getProductTable) return
    run(api.getProductTable())
    const timer = setInterval(() => { run(api.getProductTable?.()); setAsked(false) }, 5000)
    return () => clearInterval(timer)
  }, [])
  if (!api?.getProductTable || !view) return error ? <p className="error">{error}</p> : null
  const t = describeProductTable(view)
  return (
    <Section
      title="产品信息表"
      hint="从飞书“商品资料总库”自动取，约 5 分钟更新一次，直播中也会更新。按抖店商品ID 对上商品，不用手动选。回复评论和按商品找素材都用它。"
      actions={
        <button disabled={!t.canSync || asked} onClick={() => { setAsked(true); run(api.syncProductTable?.()) }}>
          {asked || view.feishu?.syncing ? '正在同步…' : '马上同步'}
        </button>
      }
    >
      <p className={t.ok ? 'ok' : 'warn'}>{t.main}</p>
      {t.notes.map((n) => <p key={n} className="warn">{n}</p>)}
      {error && <p className="error">{error}</p>}
      {t.switchTo && <button onClick={() => run(api.useProductTable?.(t.switchTo!))}>{t.switchTo === 'feishu' ? '改用飞书这份' : '改用本机导入的表'}</button>}
      <Fold title="会用到哪些列" summary="价格、库存、工厂、ERP 这些内部列不会离开 Mac">
        <p className="hint">给回复模型看的只有：{PRODUCT_FACT_COLUMNS.map((c) => c.label).join('、')}。飞书里再加别的列，软件不会取。</p>
      </Fold>
    </Section>
  )
}
