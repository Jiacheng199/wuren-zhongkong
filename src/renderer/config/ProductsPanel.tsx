/** 商品表和本场排品 */
import type { Product, SessionConfig } from '@shared/types'
import { checkProductList, FIELD_LABEL, PRODUCT_COLUMNS, productTemplateCsv, splitAliases } from '../../main/config/products'
import { hasKnowledge, KNOWLEDGE_FIELDS } from '../../main/config/knowledge'
import { Fragment, useState } from 'react'
import { KnowledgeImportButton } from './KnowledgeImport'
import { NumberInput, Section, TextInput } from './fields'
import { byCart, moveProduct, nextCartIndex, renumber } from './logic'

type Field = keyof typeof FIELD_LABEL

function downloadTemplate(): void {
  const blob = new Blob([productTemplateCsv()], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = '商品表模板.csv'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function ProductsPanel(props: {
  config: SessionConfig
  onChange: (products: Product[]) => void
  onImport: () => void
  importing: boolean
  onKnowledgeImport: (next: SessionConfig, message: string) => void
}) {
  const { products } = props.config
  const [openKnowledge, setOpenKnowledge] = useState<number | null>(null)
  const issues = checkProductList(products)
  const issueAt = (index: number, field: Field): string | undefined =>
    issues
      .filter((i) => i.index === index && i.field === field)
      .map((i) => i.message)
      .join('；') || undefined

  // 按序号显示；key 用数组下标，改序号时这一行跟着走
  const rows = products.map((p, index) => ({ p, index })).sort((a, b) => byCart(a.p, b.p))
  const update = (index: number, patch: Partial<Product>): void => {
    props.onChange(
      products.map((p, i) => {
        if (i !== index) return p
        const next: Product = { ...p, ...patch }
        // 清空的可选字段不留 undefined 键
        for (const k of Object.keys(next) as (keyof Product)[]) if (next[k] === undefined) delete next[k]
        return next
      })
    )
  }
  const usedBy = (id: string): string[] =>
    props.config.timeline.filter((r) => r.action.productId === id || (r.trigger.type === 'onProduct' && r.trigger.productId === id)).map((r) => r.name)

  const num = (index: number, p: Product, field: 'price' | 'priceMin' | 'priceMax' | 'flashPrice' | 'flashStock', width = 58) => (
    <td>
      <NumberInput value={p[field]} width={width} invalid={!!issueAt(index, field)} title={issueAt(index, field)} onCommit={(v) => update(index, { [field]: v })} />
    </td>
  )

  return (
    <>
    <section className="section kb-entry">
      <div className="kb-entry-row">
        <div>
          <h2>知识库表格</h2>
          <p className="hint">产品信息以飞书为准：开播前在飞书里把「商品知识」「全店规则」「通用问答」填好、导出成 Excel，在这里导入。商品按序号合并进下面的表，全店规则进“评论回复”的知识库，通用问答进标准答案库。</p>
        </div>
      </div>
      <div className="row-actions">
        <KnowledgeImportButton primary config={props.config} onApply={props.onKnowledgeImport} />
      </div>
    </section>
    <Section
      title="商品表与本场排品"
      hint={
        <>
          序号就是中控台购物车里的序号（主播说的“3 号链接”）。用 ↑ ↓ 调整排品顺序，序号会跟着互换。填了秒杀价就必须填价格上下限。
          <br />
          表格列：{PRODUCT_COLUMNS.map((c) => c.label + (c.required ? '（必填）' : '')).join('、')}。别名多个用顿号或逗号隔开。
        </>
      }
      actions={
        <>
          <button onClick={downloadTemplate}>下载空白模板</button>
          <button className="primary" disabled={props.importing} onClick={props.onImport}>
            {props.importing ? '正在导入…' : '导入商品表（CSV / Excel）'}
          </button>
        </>
      }
    >
      <div className="table-wrap">
      <table className="grid">
        <thead>
          <tr>
            <th>排品</th>
            <th>序号</th>
            <th>商品 ID</th>
            <th>标题</th>
            <th>短名</th>
            <th>别名</th>
            <th>价格</th>
            <th>下限</th>
            <th>上限</th>
            <th>秒杀价</th>
            <th>秒杀库存</th>
            <th>知识</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map(({ p, index }, pos) => (
            <Fragment key={index}>
            <tr>
              <td className="nowrap">
                <button className="icon" disabled={pos === 0} title="上移" onClick={() => props.onChange(moveProduct(products, p.id, -1))}>
                  ↑
                </button>
                <button className="icon" disabled={pos === rows.length - 1} title="下移" onClick={() => props.onChange(moveProduct(products, p.id, 1))}>
                  ↓
                </button>
              </td>
              <td>
                <NumberInput value={p.cartIndex} width={48} invalid={!!issueAt(index, 'cartIndex')} title={issueAt(index, 'cartIndex')} onCommit={(v) => update(index, { cartIndex: v ?? 0 })} />
              </td>
              <td>
                <TextInput value={p.id} width={150} invalid={!!issueAt(index, 'id')} title={issueAt(index, 'id')} onCommit={(v) => update(index, { id: v.trim() })} />
              </td>
              <td>
                <TextInput value={p.title} width={170} invalid={!!issueAt(index, 'title')} title={issueAt(index, 'title') ?? p.title} onCommit={(v) => update(index, { title: v.trim() })} />
              </td>
              <td>
                <TextInput value={p.shortName ?? ''} width={80} onCommit={(v) => update(index, { shortName: v.trim() || undefined })} />
              </td>
              <td>
                <TextInput value={p.aliases.join('、')} width={100} placeholder="可不填" onCommit={(v) => update(index, { aliases: splitAliases(v) })} />
              </td>
              {num(index, p, 'price')}
              {num(index, p, 'priceMin')}
              {num(index, p, 'priceMax')}
              {num(index, p, 'flashPrice')}
              {num(index, p, 'flashStock', 52)}
              <td>
                {hasKnowledge(p) ? (
                  <button className="tag" title="这个商品带了知识库里的内容，点开看" onClick={() => setOpenKnowledge(openKnowledge === index ? null : index)}>
                    {openKnowledge === index ? '收起' : '有知识'}
                  </button>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td>
                <button
                  className="icon danger"
                  title="删掉这个商品"
                  onClick={() => {
                    const used = usedBy(p.id)
                    const msg = used.length ? `直播脚本里的「${used.join('」「')}」用到了这个商品，删掉后这些规则会失效。确定删掉 ${p.cartIndex} 号？` : `确定删掉 ${p.cartIndex} 号 ${p.title}？`
                    if (window.confirm(msg)) props.onChange(products.filter((_, i) => i !== index))
                  }}
                >
                  ×
                </button>
              </td>
            </tr>
            {openKnowledge === index && p.knowledge && (
              <tr className="knowledge-row">
                <td colSpan={13}>
                  <dl className="knowledge-view">
                    {KNOWLEDGE_FIELDS.filter((f) => p.knowledge?.[f.field]).map((f) => (
                      <Fragment key={f.field}>
                        <dt>{f.label}</dt>
                        <dd>{p.knowledge![f.field]}</dd>
                      </Fragment>
                    ))}
                  </dl>
                  <p className="muted small">商品知识以飞书表格为准，这里只能看；要改就在飞书里改了重新导入。</p>
                </td>
              </tr>
            )}
            </Fragment>
          ))}
          {!rows.length && (
            <tr>
              <td colSpan={13} className="empty">
                还没有商品。先“下载空白模板”填好，再“导入商品表”；也可以点下面的“添加商品”一个个加。
              </td>
            </tr>
          )}
        </tbody>
      </table>
      </div>
      <div className="row-actions">
        <button onClick={() => props.onChange([...products, { id: '', cartIndex: nextCartIndex(products), title: '', aliases: [] }])}>+ 添加商品</button>
        <button disabled={products.length < 2} onClick={() => props.onChange(renumber(products))} title="按现在的顺序，把序号改成 1、2、3……">
          序号重排成 1…{products.length || 'N'}
        </button>
        <span className="muted">共 {products.length} 个商品</span>
      </div>
      {issues.length > 0 && (
        <ul className="problems">
          {issues.map((i, k) => (
            <li key={k}>
              {products[i.index]?.cartIndex ?? '?'} 号「{FIELD_LABEL[i.field]}」：{i.message}
            </li>
          ))}
        </ul>
      )}
    </Section>
    </>
  )
}
