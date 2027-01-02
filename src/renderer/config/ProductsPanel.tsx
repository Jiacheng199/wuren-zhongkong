/** “商品”一页：上面是自动读到的本场商品，手动商品表（导入、排品）收在下面的折叠块里 */
import type { Product, SessionConfig } from '@shared/types'
import { checkProductList, FIELD_LABEL, PRODUCT_COLUMNS, productTemplateCsv, splitAliases } from '../../main/config/products'
import { hasKnowledge, KNOWLEDGE_FIELDS } from '../../main/config/knowledge'
import { Fragment, useEffect, useState } from 'react'
import { KnowledgeImportButton, KnowledgeTemplateLink } from './KnowledgeImport'
import { Fold, NumberInput, Row, Section, TextInput } from './fields'
import { byCart, moveProduct, nextCartIndex, renumber, sameValue } from './logic'
import { ProductTableSection } from './ProductTableSection'
import { SessionProductsList } from './SessionProductsList'

type Field = keyof typeof FIELD_LABEL

/** 只有改价、秒杀才用到的列（暂缓）：平时收起来，把位置让给常用的列 */
const FLASH_FIELDS = ['priceMin', 'priceMax', 'flashPrice', 'flashStock'] as const

function downloadTemplate(): void {
  const blob = new Blob([productTemplateCsv()], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = '商品表模板.csv'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

interface Props {
  config: SessionConfig
  onChange: (products: Product[]) => void
  onImport: () => void
  importing: boolean
  onKnowledgeImport: (next: SessionConfig, message: string) => void
}

/** 已经保存的手动商品表：讲解、查产品信息都按它来，这一页上没保存的改动不算 */
function useSavedProducts(): Product[] | undefined {
  const [saved, setSaved] = useState<Product[]>()
  useEffect(() => {
    void window.wzk.getConfig().then((c) => setSaved(c.products), () => undefined)
    return window.wzk.onConfig((c) => setSaved(c.products))
  }, [])
  return saved
}

export function ProductsPanel(props: Props) {
  const count = props.config.products.length
  const wrong = checkProductList(props.config.products).length
  const saved = useSavedProducts() ?? props.config.products
  const now = count
    ? `填了 ${count} 个，${sameValue(saved, props.config.products) ? '' : '改动还没保存，保存后'}讲解只认表里的序号`
    : saved.length
      ? `清空了，还没保存；保存前讲解还是只认原来那 ${saved.length} 个`
      : '空着，讲解按页面上的商品来'
  return (
    <>
      <SessionProductsList manual={saved} clearing={!count} />
      <ProductTableSection />
      <div className="section-fold manual-products">
        {/* Fold 只在挂上时看 defaultOpen：表里从没有到有（比如在“评论回复”页导入）时换个 key，让它重新展开 */}
        <Fold
          key={count ? 'filled' : 'empty'}
          title="手动商品表（一般不用填）"
          defaultOpen={count > 0}
          summary={
            <>
              {now}
              {wrong > 0 && <span className="error">　有 {wrong} 处要改</span>}
            </>
          }
        >
          <ManualProducts {...props} />
        </Fold>
      </div>
    </>
  )
}

function ManualProducts(props: Props) {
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

  const [showFlash, setShowFlash] = useState(false)
  const flashFilled = products.filter((p) => FLASH_FIELDS.some((f) => p[f] !== undefined)).length
  // 这几列里有错时一定要露出来，不然看不到哪里要改
  const flashIssue = issues.some((i) => (FLASH_FIELDS as readonly string[]).includes(i.field))
  const flashOpen = showFlash || flashIssue
  const columns = flashOpen ? 13 : 9

  const num = (index: number, p: Product, field: 'price' | 'priceMin' | 'priceMax' | 'flashPrice' | 'flashStock', width = 58) => (
    <td>
      <NumberInput ariaLabel={`${p.cartIndex} 号 ${FIELD_LABEL[field]}`} value={p[field]} width={width} invalid={!!issueAt(index, field)} title={issueAt(index, field)} onCommit={(v) => update(index, { [field]: v })} />
    </td>
  )

  const clear = (): void => {
    const used = [...new Set(products.flatMap((p) => usedBy(p.id)))]
    const known = products.filter(hasKnowledge).length
    const msg = [
      `确定清空手动商品表里的 ${products.length} 个商品？`,
      `别名、短名（提词屏上显示的）、价格和手动写的商品知识${known ? `（${known} 个商品有）` : ''}会一起清掉。`,
      ...(used.length ? [`直播脚本里的「${used.join('」「')}」用到了这些商品，清空后会失效。`] : []),
      '页面上读不到商品编号的，产品信息和“按商品找素材”要靠表里的商品 ID、SKU 和标题来对；清空后这些商品可能挂不上产品信息、播不出素材。',
      '清空后讲解按页面上的商品来，模型回复评论时也不再知道价格。点右上角“保存”才生效，保存后找不回来。'
    ]
    if (window.confirm(msg.join('\n'))) props.onChange([])
  }

  return (
    <>
    <p className={products.length ? 'warn note' : 'hint'}>填了这张表，讲解只认表里的序号，页面上的其他商品讲不了。这些时候才用得到：改价、秒杀、直播脚本里选商品；想让模型回复时能说价格；想在提词屏上显示短名；上面有商品没挂上，或者“按商品找素材”找不到，要用表里的商品 ID、SKU 来对。</p>
    {products.length > 0 && (
      <div className="row-actions">
        <button onClick={clear}>清空手动表，改用页面上的商品</button>
      </div>
    )}
    <Section title="导入">
      <Row label="知识库表格" desc="飞书导出的 Excel，带商品、全店规则和问答。按序号合并，点“保存”后只更新本机。">
        <KnowledgeImportButton config={props.config} onApply={props.onKnowledgeImport} />
      </Row>
      <Row label="商品表" desc="会整个换掉下面的商品表，选完文件马上保存。">
        <button disabled={props.importing} onClick={props.onImport}>
          {props.importing ? '正在导入…' : '导入商品表'}
        </button>
      </Row>
      <Fold title="表格怎么填" summary="模版、列名和导入后放到哪">
        <h3>知识库表格</h3>
        <ul className="tips">
          <li>
            在飞书里把模版复制一份，填好「商品知识」「全店规则」「通用问答」三张表。<KnowledgeTemplateLink />
          </li>
          <li>点飞书右上角「…」，选“下载为 → Excel”，再到这里导入。</li>
          <li>商品按序号合并进下面的表。全店规则和通用问答放进“评论回复”页的本机知识库和本机标准答案库。</li>
        </ul>
        <h3>商品表</h3>
        <ul className="tips">
          <li>
            CSV 或 Excel 都行。可以先
            <button className="link" onClick={downloadTemplate}>
              下载空白模板
            </button>
            照着填。
          </li>
          <li>列名：{PRODUCT_COLUMNS.map((c) => c.label + (c.required ? '（必填）' : '')).join('、')}。</li>
          <li>别名有多个时，用顿号或逗号隔开。填了秒杀价就必须填价格上下限。</li>
        </ul>
      </Fold>
    </Section>
    <Section
      title="表里的商品"
      hint="序号要和百应页面上的一样，主播说的“3 号链接”就是它。用 ↑ ↓ 换顺序，序号会跟着互换。"
      actions={
        <button aria-expanded={flashOpen} disabled={flashIssue} onClick={() => setShowFlash(!showFlash)} title="价格上下限、秒杀价、秒杀库存，只有改价和秒杀用得到">
          {flashOpen ? '收起秒杀用的列' : `显示秒杀用的列${flashFilled ? `（${flashFilled} 个商品填了）` : ''}`}
        </button>
      }
    >
      <div className="table-wrap">
      <table className="grid products">
        <thead>
          <tr>
            <th>排品</th>
            <th>序号</th>
            <th>商品 ID</th>
            <th>标题</th>
            <th>短名</th>
            <th>别名</th>
            <th>价格</th>
            {flashOpen && (
              <>
                <th>下限</th>
                <th>上限</th>
                <th>秒杀价</th>
                <th>秒杀库存</th>
              </>
            )}
            <th>知识</th>
            <th className="col-x" />
          </tr>
        </thead>
        <tbody>
          {rows.map(({ p, index }, pos) => (
            <Fragment key={index}>
            <tr>
              <td className="nowrap">
                <button className="icon" disabled={pos === 0} title="上移" aria-label={`${p.cartIndex} 号上移`} onClick={() => props.onChange(moveProduct(products, p.id, -1))}>
                  ↑
                </button>
                <button className="icon" disabled={pos === rows.length - 1} title="下移" aria-label={`${p.cartIndex} 号下移`} onClick={() => props.onChange(moveProduct(products, p.id, 1))}>
                  ↓
                </button>
              </td>
              <td>
                <NumberInput ariaLabel="序号" value={p.cartIndex} width={48} invalid={!!issueAt(index, 'cartIndex')} title={issueAt(index, 'cartIndex')} onCommit={(v) => update(index, { cartIndex: v ?? 0 })} />
              </td>
              <td className="col-id">
                <TextInput ariaLabel={`${p.cartIndex} 号 商品 ID`} value={p.id} width="100%" invalid={!!issueAt(index, 'id')} title={issueAt(index, 'id')} onCommit={(v) => update(index, { id: v.trim() })} />
              </td>
              <td className="col-title">
                <TextInput ariaLabel={`${p.cartIndex} 号 标题`} value={p.title} width="100%" invalid={!!issueAt(index, 'title')} title={issueAt(index, 'title') ?? p.title} onCommit={(v) => update(index, { title: v.trim() })} />
              </td>
              <td className="col-short">
                <TextInput ariaLabel={`${p.cartIndex} 号 短名`} value={p.shortName ?? ''} width="100%" onCommit={(v) => update(index, { shortName: v.trim() || undefined })} />
              </td>
              <td className="col-alias">
                <TextInput ariaLabel={`${p.cartIndex} 号 别名`} value={p.aliases.join('、')} width="100%" placeholder="可不填" onCommit={(v) => update(index, { aliases: splitAliases(v) })} />
              </td>
              {num(index, p, 'price')}
              {flashOpen && (
                <>
                  {num(index, p, 'priceMin')}
                  {num(index, p, 'priceMax')}
                  {num(index, p, 'flashPrice')}
                  {num(index, p, 'flashStock', 52)}
                </>
              )}
              <td>
                {hasKnowledge(p) ? (
                  <button className="tag" title="这个商品带了知识库里的内容，点开看" onClick={() => setOpenKnowledge(openKnowledge === index ? null : index)}>
                    {openKnowledge === index ? '收起' : '有知识'}
                  </button>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td className="col-x">
                <button
                  aria-label={`删掉 ${p.cartIndex} 号`}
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
                <td colSpan={columns}>
                  <dl className="knowledge-view">
                    {KNOWLEDGE_FIELDS.filter((f) => p.knowledge?.[f.field]).map((f) => (
                      <Fragment key={f.field}>
                        <dt>{f.label}</dt>
                        <dd>{p.knowledge![f.field]}</dd>
                      </Fragment>
                    ))}
                  </dl>
                  <p className="muted small">本机商品知识要在飞书表格里改好后重新导入。共享知识库生效时，仍保留本机的“不能说”。</p>
                </td>
              </tr>
            )}
            </Fragment>
          ))}
          {!rows.length && (
            <tr>
              <td colSpan={columns} className="empty">
                还没有商品。从上面导入，或者点下面的“添加商品”一个个加。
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
