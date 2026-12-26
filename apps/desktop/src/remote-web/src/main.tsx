import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { applyDocumentZoom, readStoredZoomPercent } from './displayZoom'
import { initPwaInstallListeners, registerServiceWorker } from './pwa'
import './styles.css'

// Apply persisted display zoom synchronously before initial mount to avoid a 100% layout jump.
applyDocumentZoom(readStoredZoomPercent())

// Capture `beforeinstallprompt` early and register the app-shell-only service worker.
initPwaInstallListeners()
registerServiceWorker()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
