// Base styles first, then the interface's own primitives: a component's
// stylesheet is imported by the component itself and so always comes later,
// which lets it override these on equal specificity.
import './styles/base.css'
import './styles/ui.css'
import './styles/shell.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { ErrorBoundary } from './ui/ErrorBoundary'

// opengit draws its own context menus.
window.addEventListener('contextmenu', (event) => event.preventDefault())

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
