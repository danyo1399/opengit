/**
 * Explicit role-tracked Electron BrowserWindow lifecycle manager for the
 * primary repository window and the singleton dedicated Bots window.
 *
 * - Tracks `primary` and `bots` windows explicitly by role (never assuming
 *   `BrowserWindow.getAllWindows()[0]` is the primary window).
 * - Persists profile-scoped Bots-window bounds in `window-state.json` under
 *   `activeProfileDataDir()` with debounced move/resize saves, immediate save
 *   on close, and multi-monitor work-area clamping on restore.
 * - Routes menu actions to the focused window (or explicit primary/Bots role)
 *   rather than broadcasting window-local commands to every window.
 * - Supports primary-window recovery on cross-window navigation or `opengit://`
 *   links while keeping Dock/relaunch/second-instance activation focused on
 *   the existing Bots window when primary is closed.
 */
import { app, BrowserWindow, screen } from 'electron'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  BOTS_WINDOW_DEFAULT_HEIGHT,
  BOTS_WINDOW_DEFAULT_WIDTH,
  BOTS_WINDOW_MIN_HEIGHT,
  BOTS_WINDOW_MIN_WIDTH,
  clampWindowBounds,
  classifyMenuActionRoute,
  resolveActivationTarget,
  sanitizeStoredBounds,
  type BotsWindowPresenceState,
  type BotsWindowPresenceUpdate,
  type OpenBotsWindowOptions,
  type PersistedWindowState,
  type PrimaryWindowNavigationTarget,
  type StoredWindowBounds,
  type WindowRole,
} from '../shared/botsWindow'
import type { RepoLink } from '../shared/links'
import { themeBackgroundColor, zoomToFactor } from '../shared/settings'
import type { AppEvents, MenuAction } from '../shared/types'
import { attachEditableContextMenu } from './contextMenu'
import { openExternalUrl } from './externalLinks'
import { logger } from './log'
import { activeProfileDataDir, currentBotsWindowTitle, currentWindowTitle } from './profiles'
import { sendToWindow, senderWindow } from './rpc'
import { applyZoom, loadSettings } from './settings'

const log = logger('windows')

const WINDOW_STATE_FILE = 'window-state.json'
const BOUNDS_SAVE_DEBOUNCE_MS = 250
const READY_TIMEOUT_MS = 15_000

export interface WindowManagerHooks {
  /** Called only when creating the initial primary window (startup rollback guard). */
  attachPrimaryStartupGuard?: (window: BrowserWindow) => void
  /** Called when the primary window closes (e.g. reset link listener). */
  onPrimaryClosed?: () => void
  /** Called when the primary window renderer reports ready. */
  onPrimaryReady?: () => void
  /** Called whenever Bots window open/focus/selection state changes. */
  onBotsPresenceChanged?: (presence: BotsWindowPresenceState, update?: BotsWindowPresenceUpdate) => void
}

function windowStatePath(): string {
  return path.join(activeProfileDataDir(), WINDOW_STATE_FILE)
}

function readWindowState(): PersistedWindowState {
  try {
    const raw = JSON.parse(readFileSync(windowStatePath(), 'utf8')) as unknown
    if (!raw || typeof raw !== 'object') return {}
    const record = raw as Record<string, unknown>
    const bots = sanitizeStoredBounds(record.bots)
    return bots ? { bots } : {}
  } catch {
    return {}
  }
}

function writeWindowStateSync(state: PersistedWindowState): void {
  try {
    const target = windowStatePath()
    const dir = path.dirname(target)
    mkdirSync(dir, { recursive: true })
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    renameSync(tmp, target)
  } catch (error) {
    log.warn('failed to persist window state', { error })
  }
}

function isLive(win: BrowserWindow | null): win is BrowserWindow {
  return Boolean(win && !win.isDestroyed())
}

function attachSharedWindowSecurity(window: BrowserWindow): void {
  // At the zoom the settings keep, each time the page loads: a load would otherwise start it at 100%.
  window.webContents.on('dom-ready', () => {
    void loadSettings().then((settings) => applyZoom(settings.zoom, [window]))
  })
  // The title names the role and profile, which the page's own title would replace.
  window.on('page-title-updated', (event) => event.preventDefault())
  // Links open in the browser; the app never opens a third window by itself.
  window.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalUrl(url).catch(() => {
      // Rejection details are logged (sanitized) by openExternalUrl.
    })
    return { action: 'deny' }
  })
  // Keep top-level navigation strictly on opengit itself so embedded previews cannot navigate the app window away.
  window.webContents.on('will-navigate', (details) => {
    if (!details.isMainFrame) return
    const devOrigin = process.env.ELECTRON_RENDERER_URL ? new URL(process.env.ELECTRON_RENDERER_URL).origin : null
    try {
      const target = new URL(details.url)
      if (devOrigin && target.origin === devOrigin) return
      if (!devOrigin && target.protocol === 'file:') return
    } catch {
      // Invalid URLs are blocked below.
    }
    details.preventDefault()
  })
  attachEditableContextMenu(window)
}

function loadRendererForRole(window: BrowserWindow, role: WindowRole): void {
  if (process.env.ELECTRON_RENDERER_URL) {
    const url = new URL(process.env.ELECTRON_RENDERER_URL)
    if (role === 'bots') url.searchParams.set('window', 'bots')
    void window.loadURL(url.toString())
    return
  }
  const file = path.join(import.meta.dirname, '../renderer/index.html')
  if (role === 'bots') {
    void window.loadFile(file, { query: { window: 'bots' } })
  } else {
    void window.loadFile(file)
  }
}

export class WindowManager {
  private readonly hidden = process.env.OPENGIT_HIDDEN_WINDOW === '1'
  private readonly hooks: WindowManagerHooks
  private primaryWindow: BrowserWindow | null = null
  private botsWindow: BrowserWindow | null = null
  private primaryReady = false
  private botsReady = false
  private primaryReadyWaiters: Array<() => void> = []
  private botsReadyWaiters: Array<() => void> = []
  private pendingPrimaryNavigations: PrimaryWindowNavigationTarget[] = []
  private pendingBotsNavigations: OpenBotsWindowOptions[] = []
  private creatingPrimary: Promise<BrowserWindow> | null = null
  private creatingBots: Promise<BrowserWindow> | null = null
  private lastFocusedRole: WindowRole | null = null
  private botsPresence: BotsWindowPresenceState = {
    open: false,
    focused: false,
    activeBotId: null,
    subView: null,
    skillLibraryOpen: false,
  }
  private botsBoundsSaveTimer: ReturnType<typeof setTimeout> | null = null
  private lastNormalBotsBounds: StoredWindowBounds | null = null

  constructor(hooks: WindowManagerHooks = {}) {
    this.hooks = hooks
  }

  getPrimaryWindow(): BrowserWindow | null {
    return isLive(this.primaryWindow) ? this.primaryWindow : null
  }

  getBotsWindow(): BrowserWindow | null {
    return isLive(this.botsWindow) ? this.botsWindow : null
  }

  getBotsPresence(): BotsWindowPresenceState {
    return { ...this.botsPresence }
  }

  getRoleOf(win: BrowserWindow | null | undefined): WindowRole | null {
    if (!win || win.isDestroyed()) return null
    if (this.primaryWindow && !this.primaryWindow.isDestroyed() && this.primaryWindow.id === win.id) return 'primary'
    if (this.botsWindow && !this.botsWindow.isDestroyed() && this.botsWindow.id === win.id) return 'bots'
    return null
  }

  /** Resolve a dialog parent window from the current IPC sender, falling back to focused or primary/Bots window. */
  resolveParentWindow(): BrowserWindow | null {
    const fromSender = senderWindow()
    if (fromSender) return fromSender
    const focused = BrowserWindow.getFocusedWindow()
    if (focused && !focused.isDestroyed()) return focused
    return this.getPrimaryWindow() ?? this.getBotsWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
  }

  /** Focus a window, respecting hidden E2E mode so hidden windows are never shown or OS-focused. */
  focusWindow(win: BrowserWindow | null, role?: WindowRole): void {
    if (!isLive(win)) return
    const resolvedRole = role ?? this.getRoleOf(win)
    if (resolvedRole) {
      this.lastFocusedRole = resolvedRole
      if (this.hidden) {
        const nextBotsFocused = resolvedRole === 'bots'
        if (this.botsPresence.focused !== nextBotsFocused) {
          this.botsPresence = { ...this.botsPresence, focused: nextBotsFocused }
          this.hooks.onBotsPresenceChanged?.(this.getBotsPresence())
        }
      }
    }
    if (this.hidden) return
    if (process.platform === 'darwin') app.focus({ steal: true })
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }

  markWindowReady(role: WindowRole): void {
    if (role === 'primary') {
      this.primaryReady = true
      // Flush pending main->primary state before resolving waiters or draining
      // cold-start `primary:navigate` targets so stale pending notifications
      // can never overtake a cold-start OS click's markRead transition.
      this.hooks.onPrimaryReady?.()
      const waiters = this.primaryReadyWaiters.splice(0)
      for (const resolve of waiters) resolve()
      if (isLive(this.primaryWindow) && this.pendingPrimaryNavigations.length > 0) {
        const queued = this.pendingPrimaryNavigations.splice(0)
        for (const target of queued) {
          sendToWindow(this.primaryWindow, 'primary:navigate', target)
        }
      }
      return
    }
    this.botsReady = true
    const waiters = this.botsReadyWaiters.splice(0)
    for (const resolve of waiters) resolve()
    if (isLive(this.botsWindow) && this.pendingBotsNavigations.length > 0) {
      const queued = this.pendingBotsNavigations.splice(0)
      for (const options of queued) {
        sendToWindow(this.botsWindow, 'bots:navigate', options)
      }
    }
  }

  private waitForReady(role: WindowRole): Promise<void> {
    if (role === 'primary' ? this.primaryReady : this.botsReady) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(done, READY_TIMEOUT_MS)
      if (role === 'primary') this.primaryReadyWaiters.push(done)
      else this.botsReadyWaiters.push(done)
    })
  }

  private flushWaiters(role: WindowRole): void {
    const waiters = role === 'primary' ? this.primaryReadyWaiters.splice(0) : this.botsReadyWaiters.splice(0)
    for (const resolve of waiters) resolve()
  }

  /** Create the primary repository window (or return the existing one). */
  async createPrimaryWindow(options: { initialStartup?: boolean } = {}): Promise<BrowserWindow> {
    if (isLive(this.primaryWindow)) return this.primaryWindow
    if (this.creatingPrimary) return this.creatingPrimary

    this.creatingPrimary = (async () => {
      const settings = await loadSettings()
      const backgroundColor = themeBackgroundColor(settings.theme)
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
          zoomFactor: zoomToFactor(settings.zoom),
          // A window that is never shown would otherwise have its timers and animation frames held back,
          // and the commit graph is drawn in an animation frame.
          backgroundThrottling: !this.hidden,
        },
      })
      this.primaryWindow = window
      this.primaryReady = false
      this.lastFocusedRole = 'primary'
      if (this.hidden && this.botsPresence.focused) {
        this.botsPresence = { ...this.botsPresence, focused: false }
        this.hooks.onBotsPresenceChanged?.(this.getBotsPresence())
      }

      if (!this.hidden) window.on('ready-to-show', () => window.show())
      window.on('focus', () => {
        this.lastFocusedRole = 'primary'
        if (this.botsPresence.focused) {
          this.botsPresence = { ...this.botsPresence, focused: false }
          this.hooks.onBotsPresenceChanged?.(this.getBotsPresence())
        }
      })
      window.on('close', () => {
        if (this.primaryWindow === window) {
          this.primaryReady = false
          this.hooks.onPrimaryClosed?.()
        }
      })
      window.on('closed', () => {
        if (this.primaryWindow === window) {
          this.primaryWindow = null
          this.primaryReady = false
          if (this.lastFocusedRole === 'primary') {
            this.lastFocusedRole = isLive(this.botsWindow) ? 'bots' : null
          }
          this.flushWaiters('primary')
          this.hooks.onPrimaryClosed?.()
        }
      })

      attachSharedWindowSecurity(window)
      if (options.initialStartup) {
        this.hooks.attachPrimaryStartupGuard?.(window)
      }
      loadRendererForRole(window, 'primary')
      return window
    })()

    try {
      return await this.creatingPrimary
    } finally {
      this.creatingPrimary = null
    }
  }

  /** Ensure the primary window exists, optionally focusing it, and wait until its renderer is ready. */
  async ensurePrimaryWindow(options: { focus?: boolean } = {}): Promise<BrowserWindow> {
    const existing = this.getPrimaryWindow()
    const win = existing ?? (await this.createPrimaryWindow({ initialStartup: false }))
    if (options.focus !== false) this.focusWindow(win, 'primary')
    await this.waitForReady('primary')
    return win
  }

  private captureBotsBounds(window: BrowserWindow): StoredWindowBounds | null {
    if (window.isDestroyed()) return this.lastNormalBotsBounds
    const isMaximized = window.isMaximized()
    const rect = isMaximized ? window.getNormalBounds() : window.getBounds()
    const sanitized = sanitizeStoredBounds({
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      isMaximized,
    })
    if (sanitized) this.lastNormalBotsBounds = sanitized
    return this.lastNormalBotsBounds
  }

  private persistBotsBoundsNow(window?: BrowserWindow | null): void {
    if (this.botsBoundsSaveTimer) {
      clearTimeout(this.botsBoundsSaveTimer)
      this.botsBoundsSaveTimer = null
    }
    const bounds = window ? this.captureBotsBounds(window) : this.lastNormalBotsBounds
    if (!bounds) return
    const existing = readWindowState()
    writeWindowStateSync({ ...existing, bots: bounds })
  }

  private scheduleBotsBoundsSave(window: BrowserWindow): void {
    this.captureBotsBounds(window)
    if (this.botsBoundsSaveTimer) clearTimeout(this.botsBoundsSaveTimer)
    this.botsBoundsSaveTimer = setTimeout(() => {
      this.botsBoundsSaveTimer = null
      this.persistBotsBoundsNow(isLive(window) ? window : null)
    }, BOUNDS_SAVE_DEBOUNCE_MS)
  }

  /**
   * Open the singleton Bots window for the current profile (or focus the
   * existing one). When `options` targets a bot or sub-view, waits for the
   * Bots renderer to be ready and sends `bots:navigate`.
   */
  async openBotsWindow(options?: OpenBotsWindowOptions): Promise<BrowserWindow> {
    let win = this.getBotsWindow()
    if (!win) {
      if (!this.creatingBots) {
        this.creatingBots = (async () => {
          const settings = await loadSettings()
          const backgroundColor = themeBackgroundColor(settings.theme)
          const savedState = readWindowState()
          const displays = screen.getAllDisplays().map((d) => d.workArea)
          const primaryWorkArea = screen.getPrimaryDisplay().workArea
          const restored = clampWindowBounds(
            savedState.bots ?? null,
            displays,
            primaryWorkArea,
            { width: BOTS_WINDOW_DEFAULT_WIDTH, height: BOTS_WINDOW_DEFAULT_HEIGHT },
            { minWidth: BOTS_WINDOW_MIN_WIDTH, minHeight: BOTS_WINDOW_MIN_HEIGHT },
          )

          const window = new BrowserWindow({
            ...(restored.x !== undefined ? { x: restored.x } : {}),
            ...(restored.y !== undefined ? { y: restored.y } : {}),
            width: restored.width,
            height: restored.height,
            minWidth: BOTS_WINDOW_MIN_WIDTH,
            minHeight: BOTS_WINDOW_MIN_HEIGHT,
            show: false,
            backgroundColor,
            title: currentBotsWindowTitle(),
            webPreferences: {
              preload: path.join(import.meta.dirname, '../preload/index.js'),
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
              zoomFactor: zoomToFactor(settings.zoom),
              backgroundThrottling: !this.hidden,
            },
          })

          this.botsWindow = window
          this.botsReady = false
          this.lastNormalBotsBounds = restored
          this.lastFocusedRole = 'bots'
          this.botsPresence = {
            open: true,
            focused: this.hidden,
            activeBotId: null,
            subView: null,
            skillLibraryOpen: false,
          }
          this.hooks.onBotsPresenceChanged?.(this.getBotsPresence())

          if (!this.hidden) {
            window.on('ready-to-show', () => {
              if (restored.isMaximized) window.maximize()
              window.show()
              window.focus()
            })
          }

          window.on('move', () => this.scheduleBotsBoundsSave(window))
          window.on('resize', () => this.scheduleBotsBoundsSave(window))
          window.on('maximize', () => this.scheduleBotsBoundsSave(window))
          window.on('unmaximize', () => this.scheduleBotsBoundsSave(window))

          window.on('focus', () => {
            this.lastFocusedRole = 'bots'
            if (!this.botsPresence.focused) {
              this.botsPresence = { ...this.botsPresence, open: true, focused: true }
              this.hooks.onBotsPresenceChanged?.(this.getBotsPresence())
            }
          })
          const markUnfocused = () => {
            if (this.botsPresence.focused) {
              this.botsPresence = { ...this.botsPresence, focused: false }
              this.hooks.onBotsPresenceChanged?.(this.getBotsPresence())
            }
          }
          window.on('blur', markUnfocused)
          window.on('minimize', markUnfocused)
          window.on('hide', markUnfocused)

          window.on('close', () => {
            this.persistBotsBoundsNow(window)
          })

          window.on('closed', () => {
            if (this.botsWindow === window) {
              if (this.botsBoundsSaveTimer) {
                clearTimeout(this.botsBoundsSaveTimer)
                this.botsBoundsSaveTimer = null
              }
              this.botsWindow = null
              this.botsReady = false
              if (this.lastFocusedRole === 'bots') {
                this.lastFocusedRole = isLive(this.primaryWindow) ? 'primary' : null
              }
              this.botsPresence = {
                open: false,
                focused: false,
                activeBotId: null,
                subView: null,
                skillLibraryOpen: false,
              }
              this.flushWaiters('bots')
              this.hooks.onBotsPresenceChanged?.(this.getBotsPresence())
            }
          })

          attachSharedWindowSecurity(window)
          loadRendererForRole(window, 'bots')
          return window
        })()
      }
      try {
        win = await this.creatingBots
      } finally {
        this.creatingBots = null
      }
    } else {
      this.focusWindow(win, 'bots')
    }

    if (
      options?.botId ||
      options?.subView ||
      options?.messageId ||
      options?.notificationId ||
      options?.boardId ||
      options?.cardId
    ) {
      await this.waitForReady('bots')
      if (this.botsReady && isLive(this.botsWindow)) {
        sendToWindow(this.botsWindow, 'bots:navigate', options)
      } else if (isLive(this.botsWindow)) {
        this.pendingBotsNavigations.push(options)
      }
    }
    return win
  }

  /** Report active bot / sub-view / skill-library state from the Bots window renderer. */
  reportBotsWindowState(update: BotsWindowPresenceUpdate): void {
    const open = isLive(this.botsWindow)
    this.botsPresence = {
      open,
      focused: open ? this.botsPresence.focused : false,
      activeBotId: open ? update.activeBotId : null,
      subView: open ? (update.subView ?? null) : null,
      skillLibraryOpen: open ? Boolean(update.skillLibraryOpen) : false,
    }
    this.hooks.onBotsPresenceChanged?.(this.getBotsPresence(), update)
  }

  /** Navigate the primary window to an app view, recreating and focusing it if needed. */
  async navigatePrimaryWindow(target: PrimaryWindowNavigationTarget): Promise<void> {
    const win = await this.ensurePrimaryWindow({ focus: true })
    if (this.primaryReady && isLive(win)) {
      sendToWindow(win, 'primary:navigate', target)
    } else if (isLive(win)) {
      this.pendingPrimaryNavigations.push(target)
    }
  }

  /** Send an event strictly to the primary window (only when open and renderer-ready). */
  sendToPrimary<K extends keyof AppEvents>(event: K, payload: AppEvents[K]): boolean {
    if (!this.primaryReady) return false
    return sendToWindow(this.getPrimaryWindow(), event, payload)
  }

  /** Deliver an `opengit://` link to the primary window, recreating it if closed. Returns true only when delivered immediately. */
  deliverLinkToPrimary(link: RepoLink, primaryListening: boolean): boolean {
    if (isLive(this.primaryWindow) && primaryListening) {
      this.focusWindow(this.primaryWindow, 'primary')
      return sendToWindow(this.primaryWindow, 'app:link', { link })
    }
    // Primary is closed or has not started listening yet: ensure it exists so its bootstrap drains via `takeLinks()`.
    void this.ensurePrimaryWindow({ focus: true }).catch((error: unknown) => {
      log.warn('failed to recreate primary window for opengit:// link', { error })
    })
    return false
  }

  /** Handle macOS `activate` or `second-instance` (without a link). */
  handleActivation(): void {
    const decision = resolveActivationTarget({
      hasPrimary: isLive(this.primaryWindow),
      hasBots: isLive(this.botsWindow),
      lastFocusedRole: this.lastFocusedRole,
    })
    if (decision === 'create-primary') {
      void this.createPrimaryWindow({ initialStartup: false })
    } else if (decision === 'focus-bots') {
      this.focusWindow(this.botsWindow, 'bots')
    } else {
      this.focusWindow(this.primaryWindow, 'primary')
    }
  }

  /** Route an Electron application menu action strictly to the appropriate window. */
  dispatchMenuAction(action: MenuAction, browserWindow?: Electron.BaseWindow): void {
    const route = classifyMenuActionRoute(action)
    if (route === 'bots') {
      void this.openBotsWindow()
      return
    }
    if (route === 'primary') {
      void this.ensurePrimaryWindow({ focus: true }).then((win) => {
        sendToWindow(win, 'menu:action', { action })
      })
      return
    }
    // Window-local action: route strictly to the focused window (never broadcast to both).
    const explicit =
      browserWindow instanceof BrowserWindow && !browserWindow.isDestroyed() ? browserWindow : null
    const focused = BrowserWindow.getFocusedWindow()
    const target =
      explicit ??
      (focused && !focused.isDestroyed() ? focused : null) ??
      (this.lastFocusedRole === 'bots' ? this.getBotsWindow() : this.getPrimaryWindow()) ??
      this.getPrimaryWindow() ??
      this.getBotsWindow()
    if (target) {
      sendToWindow(target, 'menu:action', { action })
    }
  }

  /** Close the window that invoked the current IPC call. */
  closeCurrentWindow(): void {
    const win = senderWindow()
    if (win && !win.isDestroyed()) {
      win.close()
    }
  }

  /** Update every open window's title according to its role and current profile list. */
  retitleAllWindows(): void {
    const primary = this.getPrimaryWindow()
    if (primary) primary.setTitle(currentWindowTitle())
    const bots = this.getBotsWindow()
    if (bots) bots.setTitle(currentBotsWindowTitle())
  }
}
