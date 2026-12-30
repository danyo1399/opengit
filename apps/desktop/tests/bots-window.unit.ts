import { describe, expect, it, vi } from 'vitest'
import {
  BOTS_WIDE_BREAKPOINT,
  BOTS_WINDOW_DEFAULT_HEIGHT,
  BOTS_WINDOW_DEFAULT_WIDTH,
  BOTS_WINDOW_MIN_HEIGHT,
  BOTS_WINDOW_MIN_WIDTH,
  clampWindowBounds,
  classifyMenuActionRoute,
  deriveBotsWorkspaceLayout,
  isBotActivelyVisible,
  resolveActivationTarget,
  sanitizeStoredBounds,
  shouldSuppressBotSystemNotification,
  type BotsWindowPresenceState,
  type DisplayWorkArea,
} from '../src/shared/botsWindow'
import {
  BOTS_SIDEBAR_DEFAULT_WIDTH,
  BOTS_SIDEBAR_MIN_WIDTH,
  DESKTOP_BOTS_SIDEBAR_STORAGE_KEY,
  clampSidebarWidth,
  computeKeyboardSidebarWidth,
  getSidebarWidthBounds,
  readStoredSidebarWidthForKey,
  writeStoredSidebarWidthForKey,
} from '../src/shared/botsSidebarWidth'
import {
  DEFAULT_NOTIFICATION_CATEGORY_SETTINGS,
  NOTIFICATION_QUIET_WINDOW_MS,
  type AppNotification,
  type NotificationCategorySettings,
  type SystemNotificationInput,
} from '../src/shared/notifications'
import { createBotNotificationService } from '../src/main/botNotifications'

const PRIMARY_DISPLAY: DisplayWorkArea = { x: 0, y: 25, width: 1440, height: 875 }
const EXTERNAL_DISPLAY: DisplayWorkArea = { x: 1440, y: 0, width: 1920, height: 1080 }

describe('Bots window bounds persistence and monitor clamping', () => {
  it('sanitizes valid persisted bounds and rejects malformed records', () => {
    expect(sanitizeStoredBounds(null)).toBeNull()
    expect(sanitizeStoredBounds({})).toBeNull()
    expect(sanitizeStoredBounds({ width: 0, height: 500 })).toBeNull()
    expect(sanitizeStoredBounds({ width: Number.NaN, height: 500 })).toBeNull()
    expect(sanitizeStoredBounds({ x: 100.4, y: 200.6, width: 800.2, height: 600.8, isMaximized: true })).toEqual({
      x: 100,
      y: 201,
      width: 800,
      height: 601,
      isMaximized: true,
    })
  })

  it('uses defaults clamped to primary work area when no saved bounds exist', () => {
    expect(clampWindowBounds(null, [PRIMARY_DISPLAY], PRIMARY_DISPLAY)).toEqual({
      width: BOTS_WINDOW_DEFAULT_WIDTH,
      height: BOTS_WINDOW_DEFAULT_HEIGHT,
    })
    const tiny: DisplayWorkArea = { x: 0, y: 0, width: 640, height: 480 }
    expect(clampWindowBounds(null, [tiny], tiny)).toEqual({
      width: 640,
      height: 480,
    })
  })

  it('preserves valid bounds on a connected secondary monitor and clamps overhanging edges', () => {
    const onExternal = clampWindowBounds(
      { x: 1600, y: 100, width: 900, height: 700 },
      [PRIMARY_DISPLAY, EXTERNAL_DISPLAY],
      PRIMARY_DISPLAY,
    )
    expect(onExternal).toEqual({ x: 1600, y: 100, width: 900, height: 700 })

    // Partially off the right/bottom edge of external monitor -> clamped inside external work area.
    const clampedExternal = clampWindowBounds(
      { x: 2900, y: 800, width: 900, height: 700 },
      [PRIMARY_DISPLAY, EXTERNAL_DISPLAY],
      PRIMARY_DISPLAY,
    )
    expect(clampedExternal).toEqual({
      x: EXTERNAL_DISPLAY.x + EXTERNAL_DISPLAY.width - 900,
      y: EXTERNAL_DISPLAY.y + EXTERNAL_DISPLAY.height - 700,
      width: 900,
      height: 700,
    })
  })

  it('falls back to primary display when a previously used monitor is disconnected', () => {
    const disconnected = clampWindowBounds(
      { x: 2000, y: 100, width: 1000, height: 750 },
      [PRIMARY_DISPLAY],
      PRIMARY_DISPLAY,
    )
    expect(disconnected.x).toBeGreaterThanOrEqual(PRIMARY_DISPLAY.x)
    expect(disconnected.y).toBeGreaterThanOrEqual(PRIMARY_DISPLAY.y)
    expect((disconnected.x ?? 0) + disconnected.width).toBeLessThanOrEqual(PRIMARY_DISPLAY.x + PRIMARY_DISPLAY.width)
    expect((disconnected.y ?? 0) + disconnected.height).toBeLessThanOrEqual(PRIMARY_DISPLAY.y + PRIMARY_DISPLAY.height)
    expect(disconnected.width).toBe(1000)
    expect(disconnected.height).toBe(750)
  })

  it('enforces Bots window narrow minWidth (360) and minHeight (420) bounds', () => {
    expect(BOTS_WINDOW_MIN_WIDTH).toBe(360)
    expect(BOTS_WINDOW_MIN_HEIGHT).toBe(420)
    const tooSmall = clampWindowBounds(
      { x: 20, y: 40, width: 200, height: 250 },
      [PRIMARY_DISPLAY],
      PRIMARY_DISPLAY,
    )
    expect(tooSmall).toEqual({ x: 20, y: 40, width: 360, height: 420 })
  })
})

describe('Responsive Bots workspace layout and shared sidebar sizing', () => {
  it('shows sidebar + empty detail placeholder in wide mode (>= 768px) with no bot selected', () => {
    expect(
      deriveBotsWorkspaceLayout({ viewportWidth: BOTS_WIDE_BREAKPOINT, activeBotId: null, skillLibraryOpen: false }),
    ).toEqual({
      mode: 'wide',
      showSidebar: true,
      showDetail: true,
      detailKind: 'empty',
      showBackToList: false,
    })
  })

  it('renders Skill Library in the right detail pane in wide mode and full-width with Back in narrow mode', () => {
    expect(
      deriveBotsWorkspaceLayout({ viewportWidth: 960, activeBotId: null, skillLibraryOpen: true }),
    ).toEqual({
      mode: 'wide',
      showSidebar: true,
      showDetail: true,
      detailKind: 'skill-library',
      showBackToList: false,
    })

    expect(
      deriveBotsWorkspaceLayout({ viewportWidth: BOTS_WIDE_BREAKPOINT - 1, activeBotId: null, skillLibraryOpen: true }),
    ).toEqual({
      mode: 'narrow',
      showSidebar: false,
      showDetail: true,
      detailKind: 'skill-library',
      showBackToList: true,
    })
  })

  it('collapses to single-column list <-> bot navigation below 768px', () => {
    expect(
      deriveBotsWorkspaceLayout({ viewportWidth: 420, activeBotId: null, skillLibraryOpen: false }),
    ).toEqual({
      mode: 'narrow',
      showSidebar: true,
      showDetail: false,
      detailKind: 'empty',
      showBackToList: false,
    })

    expect(
      deriveBotsWorkspaceLayout({ viewportWidth: 420, activeBotId: 'alpha-bot', skillLibraryOpen: false }),
    ).toEqual({
      mode: 'narrow',
      showSidebar: false,
      showDetail: true,
      detailKind: 'bot',
      showBackToList: true,
    })
  })

  it('clamps desktop Bots sidebar width, handles keyboard steps, and persists under desktop storage key', () => {
    expect(getSidebarWidthBounds(768)).toEqual({ min: BOTS_SIDEBAR_MIN_WIDTH, max: 422 })
    expect(clampSidebarWidth(900, 960)).toBe(528)
    expect(computeKeyboardSidebarWidth('ArrowRight', { currentWidth: 320, viewportWidth: 960 })).toBe(336)
    expect(computeKeyboardSidebarWidth('ArrowLeft', { currentWidth: 320, viewportWidth: 960, shiftKey: true })).toBe(272)
    expect(computeKeyboardSidebarWidth('Home', { currentWidth: 320, viewportWidth: 960 })).toBe(BOTS_SIDEBAR_MIN_WIDTH)
    expect(computeKeyboardSidebarWidth('End', { currentWidth: 320, viewportWidth: 960 })).toBe(528)
    expect(computeKeyboardSidebarWidth('Enter', { currentWidth: 450, viewportWidth: 960 })).toBe(BOTS_SIDEBAR_DEFAULT_WIDTH)

    const map = new Map<string, string>()
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v)
      },
    }
    expect(readStoredSidebarWidthForKey(DESKTOP_BOTS_SIDEBAR_STORAGE_KEY, storage)).toBe(BOTS_SIDEBAR_DEFAULT_WIDTH)
    writeStoredSidebarWidthForKey(DESKTOP_BOTS_SIDEBAR_STORAGE_KEY, 412, storage)
    expect(readStoredSidebarWidthForKey(DESKTOP_BOTS_SIDEBAR_STORAGE_KEY, storage)).toBe(412)
  })
})

describe('Cross-window menu routing and activation decisions', () => {
  it('classifies Bots, primary-routed, and focused window-local menu actions accurately', () => {
    expect(classifyMenuActionRoute('bots')).toBe('bots')
    expect(classifyMenuActionRoute('preferences')).toBe('primary')
    expect(classifyMenuActionRoute('bots-dashboard')).toBe('primary')
    expect(classifyMenuActionRoute('activity')).toBe('primary')
    expect(classifyMenuActionRoute('jobs')).toBe('primary')
    expect(classifyMenuActionRoute('workflows')).toBe('primary')
    expect(classifyMenuActionRoute('cli-sessions')).toBe('primary')

    expect(classifyMenuActionRoute('close-tab')).toBe('focused')
    expect(classifyMenuActionRoute('undo')).toBe('focused')
    expect(classifyMenuActionRoute('redo')).toBe('focused')
    expect(classifyMenuActionRoute('select-all')).toBe('focused')
    expect(classifyMenuActionRoute('toggle-theme')).toBe('focused')
    expect(classifyMenuActionRoute('zoom-in')).toBe('focused')
    expect(classifyMenuActionRoute('zoom-out')).toBe('focused')
    expect(classifyMenuActionRoute('zoom-reset')).toBe('focused')
  })

  it('focuses Bots when primary is closed, creates primary when neither exists, and respects focus when both exist', () => {
    expect(resolveActivationTarget({ hasPrimary: false, hasBots: true, lastFocusedRole: 'bots' })).toBe('focus-bots')
    expect(resolveActivationTarget({ hasPrimary: false, hasBots: true, lastFocusedRole: 'primary' })).toBe('focus-bots')
    expect(resolveActivationTarget({ hasPrimary: false, hasBots: false, lastFocusedRole: null })).toBe('create-primary')
    expect(resolveActivationTarget({ hasPrimary: true, hasBots: false, lastFocusedRole: null })).toBe('focus-primary')
    expect(resolveActivationTarget({ hasPrimary: true, hasBots: true, lastFocusedRole: 'primary' })).toBe('focus-primary')
    expect(resolveActivationTarget({ hasPrimary: true, hasBots: true, lastFocusedRole: 'bots' })).toBe('focus-bots')
  })
})

describe('Main-process bot notification suppression and primary-closed dispatch', () => {
  const basePresence = (overrides: Partial<BotsWindowPresenceState> = {}): BotsWindowPresenceState => ({
    open: true,
    focused: true,
    activeBotId: 'bot-a',
    subView: 'chat',
    skillLibraryOpen: false,
    ...overrides,
  })

  it('only suppresses OS notifications when the relevant bot is actively visible in the focused Bots window', () => {
    const now = 1_000_000
    // Actively visible in focused Bots window -> suppressed.
    expect(isBotActivelyVisible(basePresence(), 'bot-a')).toBe(true)
    expect(
      shouldSuppressBotSystemNotification({ presence: basePresence(), botId: 'bot-a', failed: false, now }),
    ).toBe(true)

    // Bots window open with bot-a selected, but UNFOCUSED -> NEVER suppressed (even with recent interaction).
    expect(isBotActivelyVisible(basePresence({ focused: false }), 'bot-a')).toBe(false)
    expect(
      shouldSuppressBotSystemNotification({
        presence: basePresence({ focused: false }),
        botId: 'bot-a',
        failed: false,
        lastInteractionAt: now - 1_000,
        now,
      }),
    ).toBe(false)

    // Bots window CLOSED -> NEVER suppressed (even with recent interaction).
    expect(
      shouldSuppressBotSystemNotification({
        presence: basePresence({ open: false, focused: false, activeBotId: null }),
        botId: 'bot-a',
        failed: false,
        lastInteractionAt: now - 1_000,
        now,
      }),
    ).toBe(false)

    // Skill Library open in focused Bots window -> bot is not actively visible.
    expect(isBotActivelyVisible(basePresence({ skillLibraryOpen: true }), 'bot-a')).toBe(false)
    expect(
      shouldSuppressBotSystemNotification({
        presence: basePresence({ skillLibraryOpen: true }),
        botId: 'bot-a',
        failed: false,
        now,
      }),
    ).toBe(false)

    // Different bot with no recent interaction -> notifies.
    expect(
      shouldSuppressBotSystemNotification({
        presence: basePresence({ activeBotId: 'bot-b' }),
        botId: 'bot-a',
        failed: false,
        now,
      }),
    ).toBe(false)

    // Failures are NEVER suppressed even while actively visible.
    expect(
      shouldSuppressBotSystemNotification({ presence: basePresence(), botId: 'bot-a', failed: true, now }),
    ).toBe(false)
  })

  it('posts OS bot notifications when primary window is closed and flushes Bell entries once primary reopens', async () => {
    let clock = 500_000
    let primaryOpen = false
    let presence: BotsWindowPresenceState = {
      open: true,
      focused: false,
      activeBotId: 'bot-a',
      subView: 'chat',
      skillLibraryOpen: false,
    }
    const bellItems: AppNotification[] = []
    const osNotifs: SystemNotificationInput[] = []

    const service = createBotNotificationService({
      getBotsPresence: () => presence,
      resolveBotName: (id) => (id === 'bot-a' ? 'Alpha' : id === 'bot-b' ? 'Beta' : null),
      isSystemNotificationsEnabled: async () => true,
      showSystemNotification: async (input) => {
        osNotifs.push(input)
      },
      deliverToPrimaryBell: (notif) => {
        if (!primaryOpen) return false
        bellItems.push(notif)
        return true
      },
      now: () => clock,
    })

    // Primary is closed and Bots window is unfocused: completion still emits OS notification!
    service.handleBotEvent('bot-a', { type: 'user', text: 'Hello' })
    service.handleBotEvent('bot-a', { type: 'text', delta: 'All done!' })
    service.handleBotEvent('bot-a', { type: 'settled', aborted: false })
    await Promise.resolve()
    expect(osNotifs).toHaveLength(1)
    expect(osNotifs[0]).toMatchObject({
      title: 'Alpha replied',
      body: 'Bot: All done!',
      source: { kind: 'bot', botId: 'bot-a' },
    })
    expect(bellItems).toHaveLength(0)

    // Reopening primary flushes the pending notification into the Bell once.
    primaryOpen = true
    service.flushPendingToPrimary()
    expect(bellItems).toHaveLength(1)
    expect(bellItems[0].title).toBe('Alpha replied')

    // Focusing Bots on bot-a suppresses non-failed reply and notify_user OS alert (while still recording notify_user in Bell).
    presence = { open: true, focused: true, activeBotId: 'bot-a', subView: 'chat', skillLibraryOpen: false }
    service.handlePresenceChanged(presence, { activeBotId: 'bot-a', interacted: true })
    service.handleBotEvent('bot-a', {
      type: 'notification',
      notificationId: 'n-1',
      botId: 'bot-a',
      botName: 'Alpha',
      title: 'Deploy ready',
      message: 'Green checks',
    })
    await Promise.resolve()
    expect(bellItems).toHaveLength(2)
    expect(osNotifs).toHaveLength(1)

    // Routine failure always sends OS notification even when actively visible.
    service.handleRoutineFailure({
      botId: 'bot-a',
      botName: 'Alpha',
      routineId: 'r-1',
      routineName: 'Nightly',
      runId: 'run-1',
      error: 'Timed out',
      attempt: 3,
      maxAttempts: 3,
      summary: null,
    })
    await Promise.resolve()
    expect(osNotifs).toHaveLength(2)
    expect(osNotifs[1].title).toBe('Alpha — Routine failed')

    // After quiet window lapses on bot-b while focused on bot-a, bot-b notifies.
    clock += NOTIFICATION_QUIET_WINDOW_MS + 1000
    service.handleBotEvent('bot-b', {
      type: 'notification',
      notificationId: 'n-2',
      botId: 'bot-b',
      botName: 'Beta',
      title: 'Audit alert',
      message: 'Check branch',
    })
    await Promise.resolve()
    expect(osNotifs).toHaveLength(3)
    expect(osNotifs[2]).toMatchObject({ title: 'Audit alert', source: { kind: 'bot', botId: 'bot-b' } })
  })

  it('enforces notification category policy centrally in main-process botNotifications before bell, pending queue, and OS dispatch', async () => {
    let categories: NotificationCategorySettings = { ...DEFAULT_NOTIFICATION_CATEGORY_SETTINGS }
    const bellItems: AppNotification[] = []
    const osNotifs: SystemNotificationInput[] = []

    const service = createBotNotificationService({
      getBotsPresence: () => ({
        open: false,
        focused: false,
        activeBotId: null,
        subView: null,
        skillLibraryOpen: false,
      }),
      resolveBotName: (id) => (id === 'bot-a' ? 'Alpha' : id === 'bot-b' ? 'Beta' : null),
      isSystemNotificationsEnabled: async () => true,
      getNotificationCategories: () => categories,
      showSystemNotification: async (input) => {
        osNotifs.push(input)
      },
      deliverToPrimaryBell: (notif) => {
        bellItems.push(notif)
        return true
      },
    })

    // Default policy suppresses scheduled routine success, bot-to-bot, and system wakes.
    service.handleBotEvent('bot-a', {
      type: 'user',
      text: 'scheduled',
      origin: { kind: 'system', source: 'routine', routineId: 'r1', label: 'Routine: Daily', triggerKind: 'scheduled' },
    })
    service.handleBotEvent('bot-a', { type: 'text', delta: 'Routine done' })
    service.handleBotEvent('bot-a', { type: 'settled', aborted: false })

    service.handleBotEvent('bot-b', {
      type: 'user',
      text: 'peer msg',
      origin: { kind: 'bot', botId: 'bot-a', botName: 'Alpha' },
    })
    service.handleBotEvent('bot-b', { type: 'text', delta: 'Peer reply' })
    service.handleBotEvent('bot-b', { type: 'settled', aborted: false })

    service.handleBotEvent('bot-a', {
      type: 'user',
      text: 'watch wake',
      origin: { kind: 'system', source: 'cli-agent-watch', label: 'CLI agent watch' },
    })
    service.handleBotEvent('bot-a', { type: 'text', delta: 'Watched' })
    service.handleBotEvent('bot-a', { type: 'settled', aborted: false })
    await Promise.resolve()
    expect(bellItems).toHaveLength(0)
    expect(osNotifs).toHaveLength(0)

    // Manual routine success & failure both emit by default (user-initiated & system-warning-error).
    service.handleBotEvent('bot-a', {
      type: 'user',
      text: 'manual ok',
      origin: { kind: 'system', source: 'routine', routineId: 'r2', label: 'Routine: Manual', triggerKind: 'manual' },
    })
    service.handleBotEvent('bot-a', { type: 'text', delta: 'Manual ok' })
    service.handleBotEvent('bot-a', { type: 'settled', aborted: false })

    service.handleBotEvent('bot-a', {
      type: 'user',
      text: 'manual fail',
      origin: { kind: 'system', source: 'routine', routineId: 'r2', label: 'Routine: Manual', triggerKind: 'manual' },
    })
    service.handleBotEvent('bot-a', { type: 'message_end', error: 'Manual routine error' })
    service.handleBotEvent('bot-a', { type: 'settled', aborted: false })
    await Promise.resolve()
    expect(bellItems.map((n) => n.category)).toEqual(['user-initiated', 'system-warning-error'])
    expect(osNotifs).toHaveLength(2)

    // Disabling botNotifications suppresses notify_user and still prevents redundant settle notification.
    categories = { ...categories, botNotifications: false }
    service.handleBotEvent('bot-a', { type: 'user', text: 'check', origin: { kind: 'user' } })
    service.handleBotEvent('bot-a', {
      type: 'notification',
      notificationId: 'n-disabled',
      botId: 'bot-a',
      botName: 'Alpha',
      title: 'Muted',
      message: 'Should not appear',
    })
    service.handleBotEvent('bot-a', { type: 'settled', aborted: false })
    await Promise.resolve()
    expect(bellItems).toHaveLength(2)
    expect(osNotifs).toHaveLength(2)

    // Enabling routineSuccess and automatedCompletions live immediately allows subsequent events.
    categories = { ...categories, routineSuccess: true, automatedCompletions: true }
    service.handleBotEvent('bot-a', {
      type: 'user',
      text: 'scheduled 2',
      origin: { kind: 'system', source: 'routine', routineId: 'r1', label: 'Routine: Daily', triggerKind: 'scheduled' },
    })
    service.handleBotEvent('bot-a', { type: 'text', delta: 'Now enabled' })
    service.handleBotEvent('bot-a', { type: 'settled', aborted: false })
    await Promise.resolve()
    expect(bellItems).toHaveLength(3)
    expect(bellItems[2].category).toBe('routine-success')
    expect(osNotifs).toHaveLength(3)
  })

  it('menuTemplate includes View -> Bots and routes clicks through setMenuActionHandler when registered', async () => {
    const { menuTemplate, setMenuActionHandler } = await import('../src/main/menu')
    const dispatched: Array<{ action: string; win: unknown }> = []
    setMenuActionHandler((action, win) => {
      dispatched.push({ action, win })
    })
    try {
      for (const mac of [true, false]) {
        const template = menuTemplate(mac)
        const viewMenu = template.find((item) => item.id === 'view')
        const submenu = viewMenu!.submenu as Array<{ label?: string; click?: (...args: unknown[]) => void }>
        const botsItem = submenu.find((item) => item.label === 'Bots')
        expect(botsItem, `mac=${mac}`).toBeDefined()
        const fakeWin = { id: 42 }
        botsItem!.click?.(undefined, fakeWin)
        expect(dispatched.at(-1)).toEqual({ action: 'bots', win: fakeWin })
      }
    } finally {
      setMenuActionHandler(null)
    }
  })
})

describe('WindowManager primary readiness gate and link delivery', () => {
  it('gates sendToPrimary on primaryReady so bot notifications queue until onPrimaryReady flushes them, and delivers links immediately once primaryListening is true', async () => {
    vi.resetModules()
    const sentEvents: Array<{ event: string; payload: unknown }> = []
    let nextId = 1

    class FakeBrowserWindow {
      readonly id = nextId++
      private destroyed = false
      private listeners = new Map<string, Array<(...args: unknown[]) => void>>()
      readonly webContents = {
        isDestroyed: () => this.destroyed,
        send: (_channel: string, event: string, payload: unknown) => {
          sentEvents.push({ event, payload })
        },
        on: () => {},
        setWindowOpenHandler: () => {},
      }
      isDestroyed() {
        return this.destroyed
      }
      isMinimized() {
        return false
      }
      isMaximized() {
        return false
      }
      restore() {}
      show() {}
      focus() {}
      close() {
        this.destroyed = true
      }
      setTitle() {}
      loadFile() {
        return Promise.resolve()
      }
      loadURL() {
        return Promise.resolve()
      }
      on(event: string, listener: (...args: unknown[]) => void) {
        const list = this.listeners.get(event) ?? []
        list.push(listener)
        this.listeners.set(event, list)
        return this
      }
      static getFocusedWindow() {
        return null
      }
      static getAllWindows() {
        return []
      }
    }

    vi.doMock('electron', () => ({
      app: { focus: () => {}, on: () => {} },
      BrowserWindow: FakeBrowserWindow,
      screen: {
        getAllDisplays: () => [{ workArea: PRIMARY_DISPLAY }],
        getPrimaryDisplay: () => ({ workArea: PRIMARY_DISPLAY }),
      },
    }))
    vi.doMock('../src/main/contextMenu', () => ({ attachEditableContextMenu: () => {} }))
    vi.doMock('../src/main/externalLinks', () => ({ openExternalUrl: async () => {} }))
    vi.doMock('../src/main/profiles', () => ({
      activeProfileDataDir: () => '/tmp/opengit-test-profile',
      currentBotsWindowTitle: () => 'Bots — opengit',
      currentWindowTitle: () => 'opengit',
    }))
    vi.doMock('../src/main/settings', () => ({
      applyZoom: () => {},
      loadSettings: async () => ({ theme: 'dark', zoom: 100 }),
    }))
    vi.doMock('../src/main/log', () => ({
      logger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
    }))

    try {
      const { WindowManager } = await import('../src/main/windowManager')
      let startupGuardAttached = 0
      let primaryReadyCount = 0
      let botNotifs: ReturnType<typeof createBotNotificationService> | null = null

      const wm = new WindowManager({
        attachPrimaryStartupGuard: () => {
          startupGuardAttached++
        },
        onPrimaryReady: () => {
          primaryReadyCount++
          botNotifs?.flushPendingToPrimary()
        },
      })

      botNotifs = createBotNotificationService({
        getBotsPresence: () => wm.getBotsPresence(),
        resolveBotName: () => 'Alpha',
        isSystemNotificationsEnabled: async () => false,
        showSystemNotification: async () => {},
        deliverToPrimaryBell: (notification) => wm.sendToPrimary('notification:bot', notification),
      })

      await wm.createPrimaryWindow({ initialStartup: true })
      expect(startupGuardAttached).toBe(1)

      // Primary window is live, but renderer has NOT called markWindowReady('primary') yet.
      // sendToPrimary must return false so bot notifications queue instead of dropping.
      botNotifs.handleBotEvent('bot-a', {
        type: 'notification',
        notificationId: 'n-early',
        botId: 'bot-a',
        botName: 'Alpha',
        title: 'Early alert',
        message: 'Queued during startup',
      })
      expect(sentEvents.filter((m) => m.event === 'notification:bot')).toHaveLength(0)

      // Meanwhile, if primary has started listening (`takeLinks()` ran before `markWindowReady('primary')`),
      // deliverLinkToPrimary must deliver immediately instead of stranding the link in the queue.
      const delivered = wm.deliverLinkToPrimary(
        { url: 'https://github.com/octocat/demo.git', commit: 'abc1234' },
        true,
      )
      expect(delivered).toBe(true)
      expect(sentEvents.filter((m) => m.event === 'app:link')).toHaveLength(1)

      // Once markWindowReady('primary') fires, onPrimaryReady flushes the queued Notification Bell entry.
      wm.markWindowReady('primary')
      expect(primaryReadyCount).toBe(1)
      const bellMessages = sentEvents.filter((m) => m.event === 'notification:bot')
      expect(bellMessages).toHaveLength(1)
      expect((bellMessages[0].payload as AppNotification).title).toBe('Early alert')

      // Subsequent notifications deliver directly now that primaryReady is true.
      botNotifs.handleBotEvent('bot-a', {
        type: 'notification',
        notificationId: 'n-ready',
        botId: 'bot-a',
        botName: 'Alpha',
        title: 'Ready alert',
        message: 'Delivered immediately',
      })
      expect(sentEvents.filter((m) => m.event === 'notification:bot')).toHaveLength(2)
    } finally {
      vi.doUnmock('electron')
      vi.doUnmock('../src/main/contextMenu')
      vi.doUnmock('../src/main/externalLinks')
      vi.doUnmock('../src/main/profiles')
      vi.doUnmock('../src/main/settings')
      vi.doUnmock('../src/main/log')
      vi.resetModules()
    }
  })

  it('queues cold-start links before dispatcher registration and flushes deferred links via flushLinks()', async () => {
    vi.resetModules()
    vi.doMock('electron', () => ({ app: { on: () => {} } }))
    vi.doMock('../src/main/rpc', () => ({ broadcast: () => {} }))

    try {
      const links = await import('../src/main/links')
      links.setLinkDispatcher(null)
      links.resetLinkListener()

      // Cold-start link taken before dispatcher registration stays queued for listenForLinks().
      const coldLink = 'opengit://repo?url=https%3A%2F%2Fgithub.com%2Foctocat%2Fdemo.git&commit=1111111'
      links.takeLink(coldLink)
      expect(links.listenForLinks()).toEqual([coldLink])

      // If dispatcher temporarily refuses delivery while listening, flushLinks() delivers once it succeeds.
      const deliveredUrls: string[] = []
      let accept = false
      links.setLinkDispatcher((link, primaryListening) => {
        if (!primaryListening || !accept) return false
        deliveredUrls.push(link.url)
        return true
      })

      const gapLink = 'opengit://repo?url=https%3A%2F%2Fgithub.com%2Foctocat%2Fsecond.git&branch=main'
      links.takeLink(gapLink)
      expect(deliveredUrls).toEqual([])

      accept = true
      links.flushLinks()
      expect(deliveredUrls).toEqual(['https://github.com/octocat/second.git'])

      // Calling flushLinks() again does not duplicate already-delivered links.
      links.flushLinks()
      expect(deliveredUrls).toEqual(['https://github.com/octocat/second.git'])
    } finally {
      vi.doUnmock('electron')
      vi.doUnmock('../src/main/rpc')
      vi.resetModules()
    }
  })
})
