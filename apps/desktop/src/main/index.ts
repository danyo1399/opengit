import { app, BrowserWindow, protocol } from 'electron'
import { mkdirSync } from 'node:fs'
import { BOT_MEDIA_PROTOCOL } from '../shared/bots'
import type { NotificationSource } from '../shared/notifications'
import { startApi, type ApiHandle } from './api'
import { installMenu, setMenuActionHandler } from './menu'
import { activeProfile, baseDataDir, locateProfiles, markRunning, setRetitleWindowsHandler } from './profiles'
import { flushLinks, hasLinkInArgv, resetLinkListener, setLinkDispatcher, watchLinks } from './links'
import { flushLogs, installFetchLogging, installGitLogging, installProcessLogging, logger, logsFolderUnder, startLogging } from './log'
import { DEFAULT_PROFILE } from '../shared/profiles'
import { hasPendingUpdateRollback, triggerStartupRollback } from './updateRollback'
import { appId, appName } from './appIdentity'
import { handleSystemNotificationClick, setNotificationClickHandler } from './notifications'
import { sendToWindow } from './rpc'
import { WindowManager } from './windowManager'

const log = logger('app')

// Before anything else, so that whatever goes wrong from here on is written down.
installProcessLogging()
installGitLogging()
installFetchLogging()

// The product name, before anything derives names from it: the application menu,
// the user data folder and the process list all show the configured app name.
app.setName(appName())

// Register the renderer-scoped local media streaming protocol before `app.whenReady()`
// so HTML5 <video>/<audio>/<img> elements support streaming and HTTP Range requests.
protocol.registerSchemesAsPrivileged([
  {
    scheme: BOT_MEDIA_PROTOCOL,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true,
    },
  },
])

// Tests point HOME at a scratch directory (with no macOS login keychain) and must never
// read, write, or prompt the user's OS keychain.
if (process.env.OPENGIT_MOCK_KEYCHAIN === '1') {
  app.commandLine.appendSwitch('use-mock-keychain')
}

let handle: ApiHandle | null = null
let startupConfirmed = false
let pendingStartupRollback = false
const guardCleanupFns: (() => void)[] = []

function disarmStartupGuards(): void {
  while (guardCleanupFns.length > 0) {
    try {
      guardCleanupFns.pop()?.()
    } catch {
      // Ignore teardown errors during shutdown or window close.
    }
  }
}

function triggerFatalRollback(reason: unknown): void {
  if (startupConfirmed) return
  const dir = baseDataDir()
  if (!dir) return
  if (triggerStartupRollback(dir, app.getVersion(), reason)) {
    log.error('triggering auto-update rollback after startup failure', { reason })
    flushLogs()
    app.exit(1)
  }
}

function attachWindowStartupGuard(window: BrowserWindow): () => void {
  const contents = window.webContents
  const onFailLoad = (_event: Electron.Event, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean) => {
    if (startupConfirmed || !isMainFrame || errorCode === -3) return
    triggerFatalRollback(`Main window failed to load (${errorCode}): ${errorDescription} ${validatedURL}`)
  }
  const onRenderGone = (_event: Electron.Event, details: Electron.RenderProcessGoneDetails) => {
    if (startupConfirmed || details.reason === 'clean-exit') return
    triggerFatalRollback(`Renderer process exited during startup: ${details.reason} (exit ${details.exitCode})`)
  }
  const onPreloadError = (_event: Electron.Event, preloadPath: string, error: Error) => {
    if (startupConfirmed) return
    triggerFatalRollback(error instanceof Error ? error : new Error(`Preload error (${preloadPath}): ${String(error)}`))
  }
  contents.on('did-fail-load', onFailLoad)
  contents.on('render-process-gone', onRenderGone)
  contents.on('preload-error', onPreloadError)
  return () => {
    if (contents.isDestroyed()) return
    contents.removeListener('did-fail-load', onFailLoad)
    contents.removeListener('render-process-gone', onRenderGone)
    contents.removeListener('preload-error', onPreloadError)
  }
}

/**
 * Tests run the app with its window never shown, so that they can run while the machine is in use:
 * nothing takes the focus, and on macOS there is no Dock icon either. The page still renders, and
 * Playwright drives it through the DevTools protocol, as it would a visible one.
 */
const hidden = process.env.OPENGIT_HIDDEN_WINDOW === '1'

const windowManager = new WindowManager({
  attachPrimaryStartupGuard: (window) => {
    if (pendingStartupRollback && !startupConfirmed) {
      guardCleanupFns.push(attachWindowStartupGuard(window))
    }
  },
  onPrimaryClosed: () => {
    resetLinkListener()
  },
  onPrimaryReady: () => {
    handle?.onPrimaryReady()
    flushLinks()
  },
  onBotsPresenceChanged: (presence, update) => {
    handle?.onBotsPresenceChanged(presence, update)
  },
})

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
  setRetitleWindowsHandler(() => windowManager.retitleAllWindows())
  setMenuActionHandler((action, browserWindow) => windowManager.dispatchMenuAction(action, browserWindow))
  setNotificationClickHandler(async (id, source) => {
    if (source?.kind === 'bot') {
      await windowManager.openBotsWindow({ botId: source.botId })
      return
    }
    if (source?.kind === 'team-card') {
      await windowManager.openBotsWindow({ botId: source.teamId, subView: 'boards' })
      return
    }
    if (source?.kind === 'database' && source.database === 'bots') {
      await windowManager.openBotsWindow()
      return
    }
    const primary = await windowManager.ensurePrimaryWindow({ focus: true })
    sendToWindow(primary, 'notification:clicked', { id })
  })
  if (process.env.OPENGIT_NOTIFICATIONS_LOG) {
    ;(globalThis as Record<string, unknown>).__opengitClickNotification = (id: string, source?: NotificationSource) =>
      handleSystemNotificationClick(id, source)
  }
  watchLinks()
  if (hasPendingUpdateRollback(baseDataDir(), app.getVersion())) {
    pendingStartupRollback = true
    const onUncaught = (error: Error) => {
      triggerFatalRollback(error)
    }
    process.once('uncaughtException', onUncaught)
    guardCleanupFns.push(() => process.removeListener('uncaughtException', onUncaught))
  }
  // Started again in this profile: focus existing window (or Bots if primary is closed),
  // unless an opengit:// link is on argv (handled by watchLinks -> deliverLinkToPrimary).
  app.on('second-instance', (_event, argv) => {
    if (hasLinkInArgv(argv)) return
    windowManager.handleActivation()
  })
  await app.whenReady()
  if (hidden) app.dock?.hide()
  if (process.platform === 'win32') app.setAppUserModelId(appId())
  handle = await startApi({
    windowManager,
    onStartupConfirmed: () => {
      startupConfirmed = true
      pendingStartupRollback = false
      disarmStartupGuards()
    },
    onStartupFailure: (reason) => {
      if (!startupConfirmed && hasPendingUpdateRollback(baseDataDir(), app.getVersion())) {
        log.error('renderer reported fatal startup failure; exiting for rollback', { reason })
        flushLogs()
        app.exit(1)
      }
    },
  })
  protocol.handle(BOT_MEDIA_PROTOCOL, (request) =>
    handle ? handle.handleBotMediaRequest(request) : new Response('Service Unavailable', { status: 503 }),
  )
  installMenu()
  await windowManager.createPrimaryWindow({ initialStartup: true })
  // Register role-aware link dispatch only after initial primary startup completes so cold-start
  // links stay queued in links.ts (drained by bootstrapApp's takeLinks()) and never bypass startup guards.
  setLinkDispatcher((link, primaryListening) => windowManager.deliverLinkToPrimary(link, primaryListening))
  log.info('started', { startupMs: Math.round(performance.now()) })
  app.on('activate', () => {
    windowManager.handleActivation()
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
  console.error(`${appName()} failed to start:`, error)
  if (!startupConfirmed && baseDataDir()) {
    triggerStartupRollback(baseDataDir(), app.getVersion(), error)
  }
  flushLogs()
  app.exit(1)
})
