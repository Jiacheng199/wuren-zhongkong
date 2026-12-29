/** “商品”页最上面的“本场商品（自动）”：页面上读到的商品挂上了哪些产品信息。只能看，不用填 */
import { Fragment, useState } from 'react'
import type { SessionProductRow } from '@shared/productCatalog'
import type { Product } from '@shared/types'
import { ProductIds } from '../console/ProductIds'
import { CatalogSyncLine } from './CatalogSyncLine'
import { Section } from './fields'
import { useSessionProducts, type SessionProducts } from './useSessionProducts'
import './products.css'

const NOT_LINKED: Record<string, string> = { empty: '信息表还是空的', notFound: '信息表里没有', noId: '没读到商品编号，没挂', ambiguous: '对上不止一个，没挂' }

/** 手动表里这个号的标题和页面不一样时，查表也算“对不准”，信息表里其实不一定有重复 */
function notLinked(r: SessionProductRow, manual: readonly Product[]): string | undefined {
  const differs = r.info === 'ambiguous' && !!r.title && manual.some((p) => p.cartIndex === r.cartIndex && p.title.trim() !== r.title.trim())
  return differs ? '标题和手动表的不一样，没挂' : NOT_LINKED[r.info]
}

/** 没读到、没读全时说为什么；读全了没有。主进程说了原因就照着说，和操作台上的一致 */
function readHint({ rows, read, live }: SessionProducts): string | null {
  if (rows.length && (!read || read.complete)) return null
  if (read && read.state !== 'idle') return '正在读页面上的商品列表…'
  const reason = read?.complete ? undefined : read?.reason
  if (!rows.length) {
    const known = reason && reason.code !== 'noList' && reason.code !== 'notConsole'
    return `还没读到商品。${known ? reason.message : '打开百应中控台，商品会自己出现在这里'}。`
  }
  const missing = read?.totalConfirmed && read.missing ? `，还缺 ${read.missing} 个` : ''
  // 没开播时软件不滚页面，点“读全部商品”也读不了
  const why = live ? (reason && reason.code !== 'idle' ? reason.message : '到直播控制的操作台点“读全部商品”') : '没开播时只读得到百应画出来的几个，开播后软件会接着读'
  return `商品列表还没读全${missing}。${why}。`
}

/** manual：已经保存的手动商品表，有内容时讲解不按这里来；clearing：表清空了还没保存 */
export function SessionProductsList({ manual, clearing }: { manual: readonly Product[]; clearing: boolean }) {
  const { ref, data, problem } = useSessionProducts<HTMLDivElement>()
  const [open, setOpen] = useState<number | null>(null)
  const hint = data ? readHint(data) : null
  return (
    <Section title="本场商品（自动）" hint="软件自己从百应页面上读商品、挂上产品信息，不用手动选。点一下商品 ID 就选中，可以复制。">
      <div ref={ref} className="session-products">
        {problem && <p className="warn note">⚠ {problem}</p>}
        {data && (
          <>
            {data.rows.length > 0 && (
              <p className="session-count">
                读到 <b>{data.rows.length}</b> 个，挂上 <b>{data.linked}</b> 个
              </p>
            )}
            <CatalogSyncLine catalog={data.catalog} />
            {data.rows.length > 0 && hint && <p className="warn note">{hint}</p>}
          </>
        )}
        {manual.length > 0 && (
          <p className="warn note">
            ⚠ {clearing ? '手动商品表清空了，还没保存。点右上角“保存”以后，讲解才改用页面上的商品。' : `手动商品表里存着 ${manual.length} 个商品，讲解现在只认那张表里的序号。`}
          </p>
        )}
        {data && !data.rows.length && <p className="empty">{hint}</p>}
        {!!data?.rows.length && (
          <div className="session-scroll" tabIndex={0} role="region" aria-label="本场商品列表">
            <table className="grid">
              <thead>
                <tr>
                  <th>序号</th>
                  <th>页面标题、货号、商品 ID</th>
                  <th>产品信息</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => {
                  const on = open === r.cartIndex
                  return (
                    <Fragment key={r.cartIndex}>
                      <tr>
                        <td>{r.cartIndex}</td>
                        <td>
                          {r.title || <span className="muted">没读到标题</span>}
                          <div className="session-ids">
                            <ProductIds id={r.productId} styleNos={r.styleNos} />
                          </div>
                        </td>
                        <td>
                          {r.info !== 'linked' ? (
                            <span className={r.info === 'empty' ? 'muted' : 'warn'}>{notLinked(r, manual)}</span>
                          ) : r.facts?.length ? (
                            <button className="tag" aria-expanded={on} aria-label={`${r.cartIndex} 号的产品信息`} onClick={() => setOpen(on ? null : r.cartIndex)}>
                              {on ? '收起' : '已挂上，看资料'}
                            </button>
                          ) : (
                            <span className="muted">已挂上，资料是空的</span>
                          )}
                          {r.manualUnused && <div className="warn">手动表的 {r.cartIndex} 号和页面对不上，价格和资料没用。把手动表的标题改成左边这个；填了商品 ID、SKU 的也要改对</div>}
                        </td>
                      </tr>
                      {on && r.facts && (
                        <tr className="knowledge-row">
                          <td colSpan={3}>
                            <dl className="knowledge-view">
                              {r.facts.map((f) => (
                                <Fragment key={f.label}>
                                  <dt>{f.label}</dt>
                                  <dd>{f.value}</dd>
                                </Fragment>
                              ))}
                            </dl>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Section>
  )
}
