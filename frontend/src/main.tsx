import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { ContextMenuProvider } from './components/ContextMenu'
import { applyTheme, getTheme } from './theme'
import '@xterm/xterm/css/xterm.css'
import './index.css'

applyTheme(getTheme())

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ContextMenuProvider>
      <App />
    </ContextMenuProvider>
  </StrictMode>,
)
