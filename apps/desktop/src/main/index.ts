import { app, BrowserWindow, shell } from 'electron'
import path from 'node:path'
import { startApi, type ApiHandle } from './api'
import { installMenu } from './menu'
import { locateProfiles } from './profiles'
import { watchLinks } from './links'

// The product name, before anything derives names from it: the application menu,
// the user data folder and the process list all show "opengit".
app.setName('opengit')

let handle: ApiHandle | null = null

/**
 * Tests run the app with its window never shown, so that they can run while the machine is in use:
 * nothing takes the focus, and on macOS there is no Dock icon either. The page still renders, and
 * Playwright drives it through the DevTools protocol, as it would a visible one.
 */
const hidden = process.env.OPENGIT_HIDDEN_WINDOW === '1'

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor: '#1e222a',
    title: 'opengit',
    webPreferences: {
      preload: path.join(import.meta.dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // A window that is never shown would otherwise have its timers and animation frames held back,
      // and the commit graph is drawn in an animation frame.
      backgroundThrottling: !hidden,
    },
  })
  if (!hidden) window.on('ready-to-show', () => window.show())
  // Links open in the browser; the app never opens a second window by itself.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  if (process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void window.loadFile(path.join(import.meta.dirname, '../renderer/index.html'))
  }
  return window
}

async function main(): Promise<void> {
  // Tests point the app at a scratch profile so they never touch real settings.
  if (process.env.OPENGIT_USER_DATA_DIR) app.setPath('userData', process.env.OPENGIT_USER_DATA_DIR)
  // Everything is kept per profile; the data folder is the one of the profile named on the command line.
  locateProfiles()
  // Links opened while the app runs come to the copy already running, which gets them as a second launch.
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }
  watchLinks()
  await app.whenReady()
  if (hidden) app.dock?.hide()
  if (process.platform === 'win32') app.setAppUserModelId('ai.opengit.desktop')
  handle = await startApi()
  installMenu()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}

app.on('before-quit', () => handle?.shutdown())

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

main().catch((error: unknown) => {
  console.error('opengit failed to start:', error)
  app.exit(1)
})
