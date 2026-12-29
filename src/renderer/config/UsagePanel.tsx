import { useEffect, useState } from 'react'
import type { UsageSnapshot, UsageTotals } from '../../main/admin/usage'
import { Fold } from './fields'
import {
  aboutCost, amountText, costText, kindNames, lostSince, onlyKind, sessionFrom, sinceText, tokenText, trendUnit, usageOverview, usageSummary, usageText, type Dimension
} from './usage'
import './usage.css'

const shortDate = (day: string) => day.slice(5).replace('-', '/')
function summary(r: UsageTotals) {
  if (!r.calls) return '暂无记录'
  const usage = r.calls === r.missing ? '用量未知' : usageText(r)
  const fee = r.priced ? '预估 ' + costText(r) : '费用未知'
  return `${usage}　${fee}${r.priced < r.calls && r.priced ? `（已估 ${r.priced}/${r.calls} 次）` : ''}`
}

function Trend({ name, total, daily }: { name: string; total: UsageTotals; daily: (UsageTotals & { day: string })[] }) {
  const [hover, setHover] = useState<string>()
  const focus = daily.find(d => d.day === hover) ?? daily.at(-1)!
  const unit = trendUnit(total)
  const maxAmount = Math.max(1, ...daily.map(unit.of))
  const maxCost = Math.max(1, ...daily.map(d => d.costE8))
  return (
    <div className="usage-trend">
      <div className="usage-line">
        <b>{name}每天的用量</b>
        <span>{shortDate(focus.day)}　{summary(focus)}</span>
      </div>
      <div className="usage-chart">
        <div className="usage-axis"><span>{unit.label}</span><span>预估费用</span></div>
        <div className="usage-days" onMouseLeave={() => setHover(undefined)}>
          {daily.map((d, i) => (
            <button key={d.day} type="button" aria-label={d.day + '　' + summary(d)}
              className={d === focus ? 'current' : ''} onMouseEnter={() => setHover(d.day)}
              onFocus={() => setHover(d.day)} onBlur={() => setHover(undefined)} onClick={() => setHover(d.day)}>
              <span>{unit.of(d) ? <i style={{ height: unit.of(d) / maxAmount * 100 + '%' }} /> : d.calls ? (d.missing === d.calls ? '—' : '0') : null}</span>
              <span>{d.costE8 ? <i style={{ height: d.costE8 / maxCost * 100 + '%' }} /> : d.calls ? (d.priced ? '0' : '—') : null}</span>
              <small>{daily.length === 7 || i % 6 === 0 || i === daily.length - 1 ? shortDate(d.day) : ''}</small>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

/** 一格：用了多少、约多少钱、有几次没拿到用量 */
function cellLines(r: UsageTotals): string[] {
  if (!r.calls) return ['—']
  const lost = r.missing ? `${r.missing} 次没拿到用量` : ''
  if (r.missing === r.calls) return [lost]
  return [amountText(r), aboutCost(r), lost && '另有 ' + lost].filter(Boolean)
}

function Overview({ data }: { data: UsageSnapshot }) {
  const rows = usageOverview(data).filter(r => r.kind !== 'tts' || r.week.calls || r.session.calls)
  const { session, since } = data
  const lost = rows.some(r => r.week.missing || r.session.missing)
  const lostFrom = lostSince(since)
  return <>
    <p className="note">{sinceText(since)}</p>
    <div className="table-wrap">
      <table className="grid usage-overview" aria-label="今天、本场、近 7 天的用量与费用">
        <thead><tr>
          <th />
          <th>今天</th>
          <th>{session && !session.live ? '上一场' : '本场'}{session && <small>{sessionFrom(session.from)} 起记</small>}</th>
          <th>近 7 天</th>
        </tr></thead>
        <tbody>{rows.map(r => (
          <tr key={r.kind}>
            <th scope="row">{kindNames[r.kind]}</th>
            {[r.today, r.session, r.week].map((total, i) => (
              <td key={i}>{cellLines(total).map((line, n) => n ? <small key={n}>{line}</small> : <b key={n}>{line}</b>)}</td>
            ))}
          </tr>
        ))}</tbody>
      </table>
    </div>
    {session && !session.live && <p className="note">上一场只算到下播。下播后给评论归类用的对话模型不在“上一场”里，只算进当天。</p>}
    {lost && <p className="note warn">
      “没拿到用量”是超时、断线或接口没返回用量，可能已收费，也可能没送到，没有算进上面的数。
      {lostFrom && `超时和断线的从 ${lostFrom} 起才数。`}
    </p>}
  </>
}

/** 每天的明细。对话模型可以按模型或按功能分 */
function Detail({ data }: { data: UsageSnapshot }) {
  const [period, setPeriod] = useState(7)
  const [by, setBy] = useState<Dimension>('model')
  const [selected, select] = useState<string | null>(null)
  const asr = usageSummary(onlyKind(data, 'asr'), period, 'model').all
  const { all, groups } = usageSummary(onlyKind(data, 'chat'), period, by)
  const current = (selected && groups.get(selected)) || all
  const total = all.total
  const heading = by === 'model' ? '模型' : '功能'
  return <>
    <div className="usage-line">
      <span className="hint">{shortDate(all.daily[0]!.day)} 至 {shortDate(all.daily.at(-1)!.day)}（北京时间）</span>
      <select aria-label="统计周期" value={period} onChange={e => { setPeriod(Number(e.target.value)); select(null) }}>
        <option value={7}>近 7 天</option>
        <option value={30}>近 30 天</option>
      </select>
    </div>
    {asr.total.calls > 0 && <Trend name="语音识别" total={asr.total} daily={asr.daily} />}
    <div className="usage-line">
      <b>对话模型</b>
      <div role="group" aria-label="统计维度">
        {(['model', 'feature'] as const).map(dim => (
          <button type="button" key={dim} aria-pressed={by === dim} onClick={() => { setBy(dim); select(null) }}>
            {dim === 'model' ? '按模型' : '按功能'}
          </button>
        ))}
      </div>
    </div>
    {total.calls ? <>
      <div className="table-wrap">
        <table className="grid" aria-label={`对话模型按${heading}统计用量与费用`}>
          <thead><tr><th>{heading}（点选看每天）</th><th>请求次数</th><th>输入 Token</th><th>输出 Token</th><th>预估费用</th></tr></thead>
          <tbody>{[all, ...groups.values()].map(group => {
            const r = group.total
            return (
              <tr key={group === all ? 'total' : 'item-' + group.name}>
                <th scope="row"><button type="button" aria-pressed={group === current} onClick={() => select(group === all ? null : group.name)}>{group.name}</button></th>
                <td>{r.calls}</td><td>{tokenText(r, r.input)}</td><td>{tokenText(r, r.output)}</td><td>{costText(r)}</td>
              </tr>
            )
          })}</tbody>
        </table>
      </div>
      {total.priced < total.calls && <p className="note warn">
        {total.missing > 0 && `${total.missing} 次没拿到用量。`}
        {total.calls - total.missing > total.priced && `${total.calls - total.missing - total.priced} 次有用量但算不出钱。`}
        * 仅合计已知部分，— 表示没有这项数据。
      </p>}
      <Trend name={current === all ? '全部' + heading : current.name} total={current.total} daily={current.daily} />
    </> : <p className="empty">这段时间没有用过对话模型。</p>}
  </>
}

export function UsagePanel({ active }: { active: boolean }) {
  const [data, setData] = useState<UsageSnapshot | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!active || !window.wzk.getModelUsage) return
    let live = true
    const load = () => void window.wzk.getModelUsage().then(s => {
      if (live) { setData(s); setFailed(false) }
    }, () => { if (live) setFailed(true) })
    load()
    const timer = setInterval(load, 5000)
    return () => { live = false; clearInterval(timer) }
  }, [active])

  if (failed) return <p role="alert">本机用量读取失败，每 5 秒会自动再试。</p>
  // 没有 since 是界面热更新跑在旧的主程序上：不显示，不能让整页白掉
  if (!data?.since) return null

  const today = usageOverview(data).filter(r => r.today.calls).map(r => `${kindNames[r.kind]} ${cellLines(r.today)[0]}${r.today.priced ? '，' + aboutCost(r.today) : ''}`)
  return (
    <div className="section-fold usage">
      <Fold title="模型用量与费用" summary={`今天　${today.join('　') || '还没有记录'}${data.storageError ? '　存储异常' : ''}`}>
        {data.storageError && <p className="warn" role="alert">本机用量文件读写失败，记录可能不完整。请检查磁盘空间和文件权限。</p>}
        <Overview data={data} />
        <p className="hint">自动更新，直播中大约晚 10 秒。钱是按官方单价估的，实付以服务商账单为准。</p>
        <details className="hint">
          <summary>和服务商后台对账</summary>
          <p>先对齐范围：后台算的是这把密钥的全部用量，别的电脑、别的软件用了也在里面，后台可以按 API Key 筛选。开始记录的那天只记了一部分，从第二天起比。</p>
          <p>阿里云百炼：打开百炼控制台“费用用量 → 模型用量”，选同一天、同一个模型。语音识别比“视频/语音时长”，对话模型比 Token。后台大约晚 10 分钟，扣了多少钱看“账单明细”。</p>
          <p>DeepSeek：打开 platform.deepseek.com 的“用量信息”，比同一个模型的 Token。它的一天不一定从北京时间零点算起，几天合起来比更准。</p>
          <p>范围对齐后，后台还多，可能是没拿到用量的那几次；账单上的钱更少，可能是免费额度和优惠，这里没有扣。</p>
        </details>
        <details>
          <summary>每天的明细</summary>
          <Detail data={data} />
        </details>
        <details className="hint">
          <summary>费用怎么算</summary>
          单价按官方人民币刊例价，2026-12-29 核对过；服务商改了价，要等软件更新才跟着改。
          <p>语音识别：每句话说完，百炼会返回这次连接到目前为止的计费秒数，以它为准；两句话之间先按发出去的音频算。软件连着识别就在发音频，没人说话也在发。paraformer-realtime-v2 每小时约 0.86 元，fun-asr-realtime 每小时约 1.19 元。</p>
          <p>对话模型：按接口返回的 Token 逐次估算，思考过程算在输出里，命中缓存的按缓存价。DeepSeek 官方 Flash 和 V4 Pro 分峰谷，周一至周五 9–12 点、14–18 点按峰价，没有扣除节假日。百炼北京站 qwen-flash 按单次输入量分档。别的接口和模型没有单价，只记用量。</p>
          <p>素材配音：每万字符 1 元，一个汉字算 2 个字符，按百炼返回的字符数算。</p>
          <p>直播中关软件、关电脑，或者软件崩溃、断电，最后十几秒可能没记上。</p>
        </details>
        {data.lifetime.length > 0 && <details className="hint">
          <summary>本机历史累计（含近期）</summary>
          旧版仅按模型累计，无法拆分到日期和功能，不计入近期趋势。
          {data.lifetime.map(r => <div key={r.model}>{r.model}　{r.calls} 次　{r.calls > r.missing ? usageText(r) : '用量未知'}{r.missing > 0 && `（${r.missing} 次用量未知）`}</div>)}
        </details>}
      </Fold>
    </div>
  )
}
