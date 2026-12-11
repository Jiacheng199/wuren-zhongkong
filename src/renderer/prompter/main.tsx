/** 提词屏（F4）的占位界面。F 路会换成：当前讲解商品、下一个脚本动作和倒数。 */
import { createRoot } from 'react-dom/client'
import '../shared.css'
import { useEngineState } from '../useEngineState'

function App() {
  const state = useEngineState()
  const current = state?.currentExplain
  return <p style={{ padding: 24, fontSize: 40 }}>{current ? `正在讲 ${current.cartIndex} 号` : '暂无讲解商品'}</p>
}

createRoot(document.getElementById('root')!).render(<App />)
