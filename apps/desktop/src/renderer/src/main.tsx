// Base styles first, then the interface's own primitives: a component's
// stylesheet is imported by the component itself and so always comes later,
// which lets it override these on equal specificity.
import './styles/base.css'
import './styles/ui.css'
import './styles/shell.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import BotsWindowApp from './BotsWindowApp'
import { ErrorBoundary } from './ui/ErrorBoundary'
import { installErrorLogging, log } from './util/log'
import { installEditableContextMenu } from './util/editableContextMenu'
import { currentWindowRole } from './util/windowNavigation'

const windowRole = currentWindowRole()
installErrorLogging()
log.info('page', 'renderer started', { url: location.href, windowRole, userAgent: navigator.userAgent })

// opengit draws its own context menus, letting editable text inputs pass through for spellcheck.
installEditableContextMenu()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      {windowRole === 'bots' ? <BotsWindowApp /> : <App />}
    </ErrorBoundary>
  </StrictMode>,
)
