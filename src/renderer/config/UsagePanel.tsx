import { useEffect, useState } from 'react'
import type { UsageSnapshot, UsageTotals } from '../../main/admin/usage'
import { Fold } from './fields'
import { costText, tokenText, tokens, usageSummary, type Dimension } from './usage'
import './usage.css'

const shortDate = (day: string) => day.slice(5).replace('-', '/')
function summary(r: UsageTotals) {
  if (!r.calls) return '暂无响应记录'
  const usage = r.calls === r.missing ? 'Token 未知' : tokenText(r) + ' Token'
  const fee = r.priced ? '预估 ' + costText(r) : '费用未知'
  return `${usage}　${fee}${r.priced < r.calls && r.priced ? `（已估 ${r.priced}/${r.calls} 次）` : ''}`
}

function Trend({ name, daily }: { name: string; daily: (UsageTotals & { day: string })[] }) {
  const [hover, setHover] = useState<string>()
  const focus = daily.find(d => d.day === hover) ?? daily.at(-1)!
  const maxTokens = Math.max(1, ...daily.map(tokens))
  const maxCost = Math.max(1, ...daily.map(d => d.costE8))
  return (
    <div className="usage-trend">
      <div className="usage-line">
        <b>{name}的逐日趋势</b>
        <span>{shortDate(focus.day)}　{summary(focus)}</span>
      </div>
      <div className="usage-chart">
        <div className="usage-axis"><span>Token</span><span>预估费用</span></div>
        <div className="usage-days" onMouseLeave={() => setHover(undefined)}>
          {daily.map((d, i) => (
            <button key={d.day} type="button" aria-label={d.day + '　' + summary(d)}
              className={d === focus ? 'current' : ''} onMouseEnter={() => setHover(d.day)}
              onFocus={() => setHover(d.day)} onBlur={() => setHover(undefined)} onClick={() => setHover(d.day)}>
              <span>{tokens(d) ? <i style={{ height: tokens(d) / maxTokens * 100 + '%' }} /> : d.calls ? tokenText(d) : null}</span>
              <span>{d.costE8 ? <i style={{ height: d.costE8 / maxCost * 100 + '%' }} /> : d.calls ? (d.priced ? '0' : '—') : null}</span>
              <small>{daily.length === 7 || i % 6 === 0 || i === daily.length - 1 ? shortDate(d.day) : ''}</small>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

export function UsagePanel({ active }: { active: boolean }) {
  const [data, setData] = useState<UsageSnapshot | null>(null)
  const [failed, setFailed] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [period, setPeriod] = useState(7)
  const [by, setBy] = useState<Dimension>('model')
  const [selected, select] = useState<string | null>(null)
  useEffect(() => {
    if (!active || !window.wzk.getModelUsage) return
    let live = true
    window.wzk.getModelUsage().then(s => {
      if (live) { setData(s); setFailed(false) }
    }, () => { if (live) setFailed(true) })
    return () => { live = false }
  }, [active, refresh])

  const reload = <button type="button" onClick={() => setRefresh(n => n + 1)}>{failed ? '重试' : '刷新'}</button>
  if (failed) return <p role="alert">本机用量读取失败。{reload}</p>
  if (!data) return null

  const { all, groups } = usageSummary(data, period, by)
  const current = (selected && groups.get(selected)) || all
  const total = all.total
  const heading = by === 'model' ? '模型' : '功能'
  return (
    <div className="section-fold usage">
      <Fold title="Token 用量与 API 费用" summary={`近 ${period} 天　${summary(total)}${data.storageError ? '　存储异常' : ''}`}>
        <div className="usage-line">
          <div role="group" aria-label="统计维度">
            {(['model', 'feature'] as const).map(dim => (
              <button type="button" key={dim} aria-pressed={by === dim} onClick={() => { setBy(dim); select(null) }}>
                {dim === 'model' ? '按模型' : '按功能'}
              </button>
            ))}
          </div>
          <span className="hint">{shortDate(all.daily[0]!.day)} 至 {shortDate(all.daily.at(-1)!.day)}（北京时间）</span>
          <select aria-label="统计周期" value={period} onChange={e => { setPeriod(Number(e.target.value)); select(null) }}>
            <option value={7}>近 7 天</option>
            <option value={30}>近 30 天</option>
          </select>
          {reload}
        </div>
        {data.storageError && <p className="warn" role="alert">本机用量文件读写失败，记录可能不完整。请检查磁盘空间和文件权限。</p>}
        {total.calls ? <>
          <div className="table-wrap">
            <table className="grid" aria-label={`按${heading}统计用量与费用`}>
              <thead><tr><th>{heading}（点选看趋势）</th><th>响应次数</th><th>输入</th><th>输出</th><th>总 Token</th><th>预估费用</th></tr></thead>
              <tbody>{[all, ...groups.values()].map(group => {
                const r = group.total
                return (
                  <tr key={group === all ? 'total' : 'item-' + group.name}>
                    <th scope="row"><button type="button" aria-pressed={group === current} onClick={() => select(group === all ? null : group.name)}>{group.name}</button></th>
                    <td>{r.calls}</td><td>{tokenText(r, r.input)}</td><td>{tokenText(r, r.output)}</td>
                    <td>{tokenText(r)}</td><td>{costText(r)}</td>
                  </tr>
                )
              })}</tbody>
            </table>
          </div>
          {total.priced < total.calls && <p className="note warn">
            {total.missing > 0 && `${total.missing} 次未返回完整 Token。`}
            共 {total.calls - total.priced} 次无法估价。* 仅合计已知部分，— 表示缺少数据。
          </p>}
          <Trend name={current === all ? '全部' + heading : current.name} daily={current.daily} />
        </> : <p className="empty">这段时间没有记录。收到模型响应后，点“刷新”查看。</p>}
        <p className="hint">按本机收到的对话接口响应统计，含今天和接口测试。语音识别、语音合成和未收到响应的请求不计入。</p>
        <details className="hint">
          <summary>费用怎么算</summary>
          以接口返回的输入和输出 Token 为准。按 2026-12-17 官方人民币单价逐次估算，计入缓存命中折扣。
          DeepSeek 官方 Flash 和 V4 Pro 按响应时间区分峰谷，周一至周五 9–12 点、14–18 点按峰价，未校正节假日。
          百炼北京站 qwen-flash 按单次输入量分档。其他接口、未知模型或缺少缓存数据的响应不估价。
          未扣免费额度和账户优惠，实付以服务商账单为准。
        </details>
        {data.lifetime.length > 0 && <details className="hint">
          <summary>本机历史累计（含近期）</summary>
          旧版仅按模型累计，无法拆分到日期和功能，不计入近期趋势。
          {data.lifetime.map(r => <div key={r.model}>{r.model}　{r.calls} 次响应　{r.calls > r.missing ? (r.input + r.output).toLocaleString('zh-CN') + ' Token' : '用量未知'}{r.missing > 0 && `（${r.missing} 次用量未知）`}</div>)}
        </details>}
      </Fold>
    </div>
  )
}
