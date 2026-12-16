import { useState } from 'react'
import type { AccountResult } from '../../main/qianchuan/types'
import { Section } from './fields'

export function QianchuanPanel() {
  const [result, setResult] = useState<AccountResult>()
  const [loading, setLoading] = useState(false)
  const query = window.queryQianchuanAccounts
  if (!query) return null

  async function load(page: number) {
    if (!query || loading) return
    setLoading(true)
    setResult(undefined)
    try {
      setResult(await query(page))
    } catch {
      setResult({ ok: false, message: '千川查询服务不可用，请重新打开测试环境。' })
    } finally {
      setLoading(false)
    }
  }

  return (
    <Section title="千川投放账户" hint="仅供测试。点击后向巨量千川查询测试店铺的 PC 投放账户，不会修改投放。"
      actions={<button type="button" disabled={loading} onClick={() => void load(1)}>查询账户</button>}>
      <div role="status" className="cp-line">
        {loading && '正在查询…'}
        {result && !result.ok && <span className="cp-warn">{result.message}</span>}
        {result?.ok && (result.accounts.length ? (
          <ul>{result.accounts.map(({ id, name }) => <li key={id}>{name && name + ' · '}ID {id}</li>)}</ul>
        ) : '这家测试店铺没有可查看的千川 PC 投放账户。')}
      </div>
      {result?.ok && result.pages > 1 && <div className="cp-line">
        <button type="button" disabled={result.page === 1} onClick={() => void load(result.page - 1)}>上一页</button>
        {' '}第 {result.page} / {result.pages} 页{' '}
        <button type="button" disabled={result.page === result.pages} onClick={() => void load(result.page + 1)}>下一页</button>
      </div>}
    </Section>
  )
}
