/** “商品”页最上面的“本场商品（自动）”：页面上读到的商品挂上了哪些产品信息。只能看，不用填 */
import { Fragment, useState } from 'react'
import type { ProductInfoStatus } from '@shared/productCatalog'
import type { CartReadStatus } from '@shared/types'
import { CatalogSyncLine } from './CatalogSyncLine'
import { Section } from './fields'
import { useSessionProducts } from './useSessionProducts'
import './products.css'

const NOT_LINKED: Record<Exclude<ProductInfoStatus, 'linked'>, string> = { empty: '信息表还是空的', notFound: '信息表里没有', ambiguous: '对上不止一个，没挂' }

function readHint(read: CartReadStatus | null): string | null {
  if (!read || read.complete) return null
  if (read.state !== 'idle') return '正在读页面上的商品列表…'
  return `商品列表还没读全${read.totalConfirmed && read.missing ? `，还缺 ${read.missing} 个` : ''}。到直播控制的操作台点“读全部商品”。`
}

/** manualCount：手动商品表里填了几个；填了的时候讲解不按这里来，要说明白 */
export function SessionProductsList({ manualCount }: { manualCount: number }) {
  const { ref, data, problem } = useSessionProducts<HTMLDivElement>()
  const [open, setOpen] = useState<number | null>(null)
  const hint = data ? readHint(data.read) : null
  return (
    <Section title="本场商品（自动）" hint="软件自己从百应页面上读商品、挂上产品信息，不用手动选。">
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
        {manualCount > 0 && <p className="warn note">⚠ 下面的手动商品表填着 {manualCount} 个商品，讲解现在只认那张表里的序号。</p>}
        {data && !data.rows.length && <p className="empty">还没读到商品。打开百应中控台，商品会自己出现在这里。</p>}
        {!!data?.rows.length && (
          <div className="session-scroll" tabIndex={0} role="region" aria-label="本场商品列表">
            <table className="grid">
              <thead>
                <tr>
                  <th>序号</th>
                  <th>页面标题</th>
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
                        <td>{r.title || <span className="muted">没读到标题</span>}</td>
                        <td>
                          {r.info !== 'linked' ? (
                            <span className={r.info === 'empty' ? 'muted' : 'warn'}>{NOT_LINKED[r.info]}</span>
                          ) : r.facts?.length ? (
                            <button className="tag" aria-expanded={on} aria-label={`${r.cartIndex} 号的产品信息`} onClick={() => setOpen(on ? null : r.cartIndex)}>
                              {on ? '收起' : '已挂上，看资料'}
                            </button>
                          ) : (
                            <span className="muted">已挂上，资料是空的</span>
                          )}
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
