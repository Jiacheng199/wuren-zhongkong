import { createRoot } from 'react-dom/client'
import '../shared.css'
import './feedback.css'
import { FeedbackApp } from './Feedback'

createRoot(document.getElementById('root')!).render(<FeedbackApp api={window.wzkFeedback!} openConfig={() => void window.wzk.openWindow('config')} onClose={() => void window.wzk.closeWindow('feedback')} />)
