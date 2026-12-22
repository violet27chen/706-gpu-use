import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { LazyMotion, MotionConfig } from 'motion/react'
import App from './App'
import { ContextMenuProvider } from './components/ContextMenu'
import { applyTheme, getTheme } from './theme'
import './index.css'

applyTheme(getTheme())

const loadMotionFeatures = () => import('./components/motionFeatures').then((features) => features.default)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <LazyMotion features={loadMotionFeatures} strict>
        <ContextMenuProvider>
          <App />
        </ContextMenuProvider>
      </LazyMotion>
    </MotionConfig>
  </StrictMode>,
)
