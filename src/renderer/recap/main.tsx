import { createRoot } from 'react-dom/client'
import '../shared.css'
import './recap.css'
import { RecapApp } from './Recap'

createRoot(document.getElementById('root')!).render(<RecapApp source={window.wzk} onClose={() => void window.wzk.closeWindow('recap')} />)
