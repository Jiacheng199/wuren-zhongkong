/** 播中控制台（F5）入口。网址带 ?demo=1 时进演示模式，不连引擎。 */
import { createRoot } from 'react-dom/client'
import '../shared.css'
import './console.css'
import { ConsoleApp } from './App'
import { isDemoMode, useDemoSource, useLiveSource } from './source'

function LiveConsole() {
  return <ConsoleApp source={useLiveSource()} demo={false} />
}

function DemoConsole() {
  return <ConsoleApp source={useDemoSource()} demo />
}

createRoot(document.getElementById('root')!).render(isDemoMode() ? <DemoConsole /> : <LiveConsole />)
