import { useEffect, useRef, useState } from 'react'
import { ROI_FRESH_MS, sentinelOrigin, type LiveRoiView } from '@shared/liveRoi'
import { formatClock } from './format'

const hints = {
  off: '消耗、成交与 ROI',
  idle: '开播后显示本场数据',
  waiting: '等待确认当前场次',
  loading: '正在读取本场数据…',
  login: '需要登录哨兵',
  forbidden: '没有本场数据权限',
  offline: '暂时连不上哨兵',
  missing: '未找到本场投放数据',
  ambiguous: '匹配到多场，暂不显示',
  stale: '数据已过期，等待更新'
}

function visibleView(view: LiveRoiView, live: boolean): LiveRoiView {
  if (view.status !== 'data') return view
  if (!live) return { status: 'idle' }
  return Date.now() < view.observedAt + ROI_FRESH_MS ? view : { status: 'stale' }
}

export function LiveRoi({ live }: { live: boolean }) {
  const [view, setView] = useState<LiveRoiView>()
  const [editing, setEditing] = useState(false)
  useEffect(() => {
    const api = window.wzk
    if (!api?.getLiveRoi || !api.onLiveRoi || !api.connectLiveRoi) return
    if (!live) setView((previous) => previous && visibleView(previous, live))
    let acceptInitialSnapshot = true
    let timer: number | undefined
    function receive(snapshot: LiveRoiView) {
      acceptInitialSnapshot = false
      window.clearTimeout(timer)
      const next = visibleView(snapshot, live)
      if (next.status === 'data') {
        timer = window.setTimeout(() => setView({ status: 'stale' }), next.observedAt + ROI_FRESH_MS - Date.now())
      }
      setView(next)
    }
    const unsubscribe = api.onLiveRoi(receive)
    void api.getLiveRoi().then(
      (snapshot) => acceptInitialSnapshot && receive(snapshot),
      () => acceptInitialSnapshot && receive({ status: 'offline' })
    )
    return () => {
      acceptInitialSnapshot = false
      window.clearTimeout(timer)
      unsubscribe()
    }
  }, [live])

  if (!view) return null
  return (
    <>
      <button className="live-roi" aria-haspopup="dialog" title="千川连接设置" onClick={() => setEditing(true)}>
        <RoiSummary view={visibleView(view, live)} />
      </button>
      {editing && <RoiDialog setup={view.status === 'off'} onClose={() => setEditing(false)} />}
    </>
  )
}

function RoiSummary({ view }: { view: LiveRoiView }) {
  if (view.status !== 'data') {
    return (
      <>
        <span>本场千川</span>
        <span>{hints[view.status]}</span>
        <span className="roi-link">{view.status === 'login' ? '去登录' : view.status === 'off' ? '连接千川' : '设置 ›'}</span>
      </>
    )
  }
  const payment = view.basis === 'payment'
  return (
    <>
      <span>本场千川<small title="数据更新时间">{formatClock(view.observedAt)}</small></span>
      <span>{payment ? '支付' : '营销'} ROI<b className="roi-value">{view.roi?.toFixed(2) ?? '—'}</b></span>
      <span>消耗<b>¥{view.spend.toFixed(2)}</b></span>
      <span>{payment ? '全域支付' : '营销成交'}<b>{view.amount === undefined ? '暂缺' : `¥${view.amount.toFixed(2)}`}</b></span>
    </>
  )
}

function RoiDialog({ setup, onClose }: { setup: boolean; onClose: () => void }) {
  const modal = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { modal.current?.showModal() }, [])

  async function connect(origin?: string | null) {
    if (busy) return
    if (origin != null && !sentinelOrigin(origin)) {
      setError('请填写以 https:// 开头的哨兵域名，不含端口、路径或登录链接。')
      input.current?.focus()
      return
    }
    setBusy(true)
    setError('')
    try {
      if (await window.wzk.connectLiveRoi?.(origin)) modal.current?.close()
      else setError('操作未完成，请重试。')
    } catch {
      setError('操作失败，请稍后重试。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog ref={modal} className="roi-dialog" aria-labelledby="roi-title" onClose={onClose}>
      <form onSubmit={(e) => {
        e.preventDefault()
        void connect(input.current?.value.trim())
      }}>
        <h2 id="roi-title">{setup ? '连接千川' : '千川连接设置'}</h2>
        <p>{setup ? '填写公司哨兵地址，仅读取本场数据。' : '如需更换哨兵地址，先断开连接。'}</p>
        {setup && <label>哨兵地址<input ref={input} inputMode="url" autoComplete="off" spellCheck={false} placeholder="https://" /></label>}
        {error && <p role="alert" className="tone-warn">{error}</p>}
        <footer>
          <button type="button" className="btn" onClick={() => modal.current?.close()}>取消</button>
          {!setup && <button type="button" className="btn" disabled={busy} onClick={() => void connect(null)}>断开连接</button>}
          <button className="btn btn-primary" disabled={busy}>{busy ? '处理中…' : '在哨兵用飞书登录'}</button>
        </footer>
      </form>
    </dialog>
  )
}
