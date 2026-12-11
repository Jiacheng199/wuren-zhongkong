/** 播中控制台（F5）的占位界面：状态 + 一键接管 / 恢复。B 路会换成完整界面。 */
import { createRoot } from 'react-dom/client'
import '../shared.css'
import { useEngineState } from '../useEngineState'

function App() {
  const state = useEngineState()
  if (!state) return <p style={{ padding: 16 }}>加载中…</p>
  const paused = state.mode === 'paused'
  return (
    <main style={{ padding: 16, display: 'grid', gap: 12 }}>
      <h1 style={{ margin: 0, fontSize: 18 }}>播中控制台</h1>
      <p style={{ margin: 0, color: paused ? '#f5a623' : '#3ddc84' }}>{paused ? '已暂停：软件不会自动做任何操作' : '运行中'}</p>
      {paused ? (
        <button onClick={() => void window.wzk.resume()} style={{ padding: '14px 0', fontSize: 16 }}>
          恢复
        </button>
      ) : (
        <button onClick={() => void window.wzk.takeover()} style={{ padding: '22px 0', fontSize: 20, background: '#d93025', color: '#fff', border: 0, borderRadius: 8 }}>
          一键接管（F12）
        </button>
      )}
      {state.alerts.map((a) => (
        <p key={a.id} style={{ margin: 0, color: '#f5a623' }}>
          告警：{a.message}
        </p>
      ))}
      <div style={{ display: 'flex', gap: 8 }}>
        <button onClick={() => void window.wzk.openWindow('config')}>开播配置</button>
        <button onClick={() => void window.wzk.openWindow('prompter')}>提词屏</button>
      </div>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
