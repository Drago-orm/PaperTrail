import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'
import App from './App'

const root = document.getElementById('root')
if (!root) throw new Error('找不到页面挂载节点')

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
