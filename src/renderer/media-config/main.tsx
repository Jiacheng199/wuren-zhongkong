/**
 * 素材设置窗口（临时入口）：在集成会话把面板挂进开播配置、把快捷播放条挂进控制台之前，
 * 从播放窗口右键“素材设置…”打开这里，功能可以完整演示。
 */
import { createRoot } from 'react-dom/client'
import '../shared.css'
import '../config/config.css'
import { MediaCuePanel } from './MediaCuePanel'
import { MediaQuickBar } from './MediaQuickBar'

function Page() {
  return (
    <div className="app">
      <header className="topbar">
        <h1>语音播素材</h1>
      </header>
      <main className="content">
        <div style={{ marginBottom: 16 }}>
          <MediaQuickBar />
        </div>
        <MediaCuePanel showNowPlaying={false} />
      </main>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<Page />)
