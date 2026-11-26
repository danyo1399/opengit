import { app, BrowserWindow, shell } from 'electron'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { startApi, type ApiHandle } from './api'
import { installMenu } from './menu'
import { applyZoom, loadSettings } from './settings'
import { themeBackgroundColor } from '../shared/settings'
import { activeProfile, baseDataDir, currentWindowTitle, locateProfiles, markRunning } from './profiles'
import { watchLinks } from './links'
import { flushLogs, installFetchLogging, installGitLogging, installProcessLogging, logger, logsFolderUnder, startLogging } from './log'
import { DEFAULT_PROFILE } from '../shared/profiles'

const log = logger('app')

// Before anything else, so that whatever goes wrong from here on is written down.
installProcessLogging()
installGitLogging()
installFetchLogging()

// The product name, before anything derives names from it: the application menu,
// the user data folder and the process list all show "opengit".
app.setName('opengit')

// Tests point HOME at a scratch directory (with no macOS login keychain) and must never
// read, write, or prompt the user's OS keychain.
if (process.env.OPENGIT_MOCK_KEYCHAIN === '1') {
  app.commandLine.appendSwitch('use-mock-keychain')
}

let handle: ApiHandle | null = null

/**
 * Tests run the app with its window never shown, so that they can run while the machine is in use:
 * nothing takes the focus, and on macOS there is no Dock icon either. The page still renders, and
 * Playwright drives it through the DevTools protocol, as it would a visible one.
 */
const hidden = process.env.OPENGIT_HIDDEN_WINDOW === '1'

function createWindow(backgroundColor: string): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor,
    title: currentWindowTitle(),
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
  // At the zoom the settings keep, each time the page loads: a load would otherwise start it at 100%.
  window.webContents.on('dom-ready', () => {
    void loadSettings().then((settings) => applyZoom(settings.zoom, [window]))
  })
  // The title names the profile, which the page's own title would replace.
  window.on('page-title-updated', (event) => event.preventDefault())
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
  if (process.env.OPENGIT_USER_DATA_DIR) {
    mkdirSync(process.env.OPENGIT_USER_DATA_DIR, { recursive: true })
    app.setPath('userData', process.env.OPENGIT_USER_DATA_DIR)
    app.setPath('sessionData', process.env.OPENGIT_USER_DATA_DIR)
  }
  // Everything is kept per profile; the data folder is the one of the profile named on the command line.
  locateProfiles()
  const profile = activeProfile()
  const logs = logsFolderUnder(baseDataDir())
  startLogging({ dir: logs, profileId: profile.id, isDefaultProfile: profile.id === DEFAULT_PROFILE.id })
  app.setAppLogsPath(logs)
  // Links opened while the app runs come to the copy already running, which gets them as a second launch.
  // The lock is the profile's data folder's, so copies in different profiles run side by side.
  if (!app.requestSingleInstanceLock()) {
    log.info('another copy runs in this profile; handing over to it and quitting', { profile: profile.id })
    app.quit()
    return
  }
  markRunning()
  watchLinks()
  // Started again in this profile (a profile opened in a new window, say), the copy already running comes to the front.
  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows()[0]
    if (!window || hidden) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  })
  await app.whenReady()
  if (hidden) app.dock?.hide()
  if (process.platform === 'win32') app.setAppUserModelId('ai.opengit.desktop')
  handle = await startApi()
  installMenu()
  const initialSettings = await loadSettings()
  createWindow(themeBackgroundColor(initialSettings.theme))
  log.info('started', { startupMs: Math.round(performance.now()) })
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void loadSettings().then((settings) => createWindow(themeBackgroundColor(settings.theme)))
    }
  })
}

app.on('before-quit', () => {
  try {
    handle?.shutdown()
  } catch (error) {
    log.error('shutting down failed', { error })
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

main().catch((error: unknown) => {
  console.error('opengit failed to start:', error)
  flushLogs()
  app.exit(1)
})
