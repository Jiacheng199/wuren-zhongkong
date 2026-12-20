import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { WORKSPACES, type Workspace } from '@shared/ipc'
import type { EngineState } from '@shared/types'
import '../shared.css'
import './navigation.css'

const tabs: Record<Workspace, [string, string]> = {
  live: ['直播控制', 'M4 4h16v13H4z M9 21h6 M12 17v4 M10 8l5 2.5-5 2.5z'],
  baiying: ['百应', 'M3 4h18v16H3z M3 9h18 M7 6.5h.5 M11 6.5h.5'],
  products: ['商品', 'M3 7l9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5 M12 12v10 M7.5 4.5l9 5'],
  media: ['素材', 'M3 5h18v14H3z M10 9l5 3-5 3z'],
  config: ['开播配置', 'M4 6h7m4 0h5M4 12h3m4 0h9M4 18h9m4 0h3 M11 4h4v4h-4z M7 10h4v4H7z M13 16h4v4h-4z'],
  recap: ['复盘', 'M4 4v16h17 M9 15v-4 M14 15V6 M19 15V9'],
  feedback: ['反馈', 'M3 4h18v13H9l-5 4v-4H3z M8 9h8 M8 12h5']
}

function Navigation() {
  const [page, setPage] = useState<Workspace>('live')
  const [state, setState] = useState<EngineState>()
  const api = window.wzk
  useEffect(() => {
    const off = api.onPanels(s => setPage(s.current ?? 'live'))
    const stop = api.onState(setState)
    void api.getPanels().then(s => setPage(s.current ?? 'live'))
    void api.getState().then(setState)
    return () => { off(); stop() }
  }, [api])
  const running = state?.mode === 'running'
  const pending = state?.pending.filter(item => item.status === 'pendingConfirm').length ?? 0
  return <header>
    <div className="brand">
      <svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9" fill="currentColor" />
        <path d="M7 14v4m4.5-8v12M16 6v20m4.5-15v10M25 13v6" stroke="#0b2426" strokeWidth="2.6" strokeLinecap="round" />
      </svg>
      <strong>无人中控台</strong>
    </div>
    <nav aria-label="工作区">
      {WORKSPACES.map(key => <button key={key} data-nav={key} aria-current={page === key ? 'page' : undefined}
        onClick={() => void api.navigate(key)}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d={tabs[key][1]} /></svg>
        {tabs[key][0]}
        {key === 'live' && pending > 0 && <b title="等待确认">{pending}</b>}
      </button>)}
    </nav>
    <button className="prompter" title="在独立窗口打开主播提词屏" onClick={() => void api.openWindow('prompter')}>
      提词屏 <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 4h7v7M9 15L20 4 M10 5H4v15h15v-6" /></svg>
    </button>
    <button className={running ? 'stop' : 'status'} disabled={!state} onClick={() => running ? void api.takeover() : void api.navigate('live')}
      title={running ? '立即停止全部自动操作' : '回到直播控制，可在该页恢复运行'}>
      <i />{running ? '一键接管' : state ? '已暂停' : '连接中'}
    </button>
  </header>
}

createRoot(document.getElementById('root')!).render(<Navigation />)
