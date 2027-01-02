import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createStore, type StoreApi } from 'zustand'
import {
  DEFAULT_NOTIFICATION_CATEGORY_SETTINGS,
  NOTIFICATION_QUIET_WINDOW_MS,
  type NotificationCategorySettings,
} from '@shared/notifications'
import type { RepoState, TerminalTab } from '@renderer/state/repoStore'
import type { Tab } from '@renderer/state/appStore'

const showNotificationMock = vi.fn(async (_input: unknown) => undefined)
const openBotsWindowMock = vi.fn(async (_options?: unknown) => undefined)
const activateTabMock = vi.fn((id: string | null) => {
  appStore.setState({ activeTabId: id })
})
const openRepoMock = vi.fn(async (target: string): Promise<Tab | null> => {
  const existing = appStore.getState().tabs.find((tab) => tab.kind === 'repo' && tab.repoPath === target)
  if (existing) {
    appStore.setState({ activeTabId: existing.id })
    return existing
  }
  return null
})
const toastMock = vi.fn()
const showLeftAgentsPanelMock = vi.fn()

const appStore = createStore<{
  settings: { systemNotifications: boolean; notificationCategories?: NotificationCategorySettings }
  tabs: Tab[]
  activeTabId: string | null
  repoStores: Record<string, StoreApi<RepoState>>
  adoptedTerminals: Array<{ repoPath: string; tab: TerminalTab }>
  activateTab: (id: string | null) => void
  openRepo: (target: string) => Promise<Tab | null>
}>()(() => ({
  settings: { systemNotifications: true, notificationCategories: { ...DEFAULT_NOTIFICATION_CATEGORY_SETTINGS } },
  tabs: [],
  activeTabId: null,
  repoStores: {},
  adoptedTerminals: [],
  activateTab: activateTabMock,
  openRepo: openRepoMock,
}))

vi.mock('@renderer/api/client', () => ({
  api: {
    app: {
      showNotification: showNotificationMock,
      openBotsWindow: openBotsWindowMock,
    },
    terminal: {
      open: vi.fn(),
      close: vi.fn(),
    },
    ai: {
      agentSessionMeta: vi.fn(),
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

vi.mock('@renderer/state/appStore', () => ({
  syncSavedAgentSessions: vi.fn(),
  useApp: appStore,
}))

vi.mock('@renderer/state/uiStore', () => ({
  showLeftAgentsPanel: showLeftAgentsPanelMock,
  toast: toastMock,
}))

const {
  isNotificationSourceVisible,
  navigateToNotification,
  navigateToNotificationById,
  notifyAgentChatEvent,
  notifyBotEvent,
  notifyBotRoutineFailure,
  notifyDatabaseAlert,
  recordBotInteraction,
  recordChatInteraction,
  startNotificationEngagementTracking,
  useNotifications,
} = await import('@renderer/state/notificationsStore')
const { useBots } = await import('@renderer/state/botStore')
const {
  adoptCliAgentSession,
  adoptedAgentStatusHeard,
  adoptedTerminalExited,
  agentStatusHeard,
  closeTerminal,
  terminalExited,
} = await import('@renderer/state/actions/terminal')

function makeRepoStore(path: string, initial: Partial<RepoState> = {}): StoreApi<RepoState> {
  return createStore<RepoState>()(
    () =>
      ({
        path,
        info: { name: 'demo', isLinkedWorktree: false } as RepoState['info'],
        loaded: true,
        loadError: null,
        terminals: [],
        activeTerminal: null,
        terminalOpen: false,
        terminalMaximized: false,
        chatOpen: false,
        activeChatSessionId: null,
        worktrees: [],
        openChatSession: vi.fn(),
        toggleChat: vi.fn(),
        ...initial,
      }) as RepoState,
  )
}

describe('notificationsStore engagement suppression', () => {
  let stopTracking: (() => void) | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-18T00:00:00.000Z'))
    showNotificationMock.mockClear()
    openBotsWindowMock.mockClear()
    activateTabMock.mockClear()
    openRepoMock.mockClear()
    toastMock.mockClear()
    showLeftAgentsPanelMock.mockClear()
    useNotifications.getState().clear()
    appStore.setState({
      settings: { systemNotifications: true, notificationCategories: { ...DEFAULT_NOTIFICATION_CATEGORY_SETTINGS } },
      tabs: [],
      activeTabId: null,
      repoStores: {},
      adoptedTerminals: [],
    })
  })

  afterEach(() => {
    stopTracking?.()
    stopTracking = null
    vi.useRealTimers()
  })

  test('suppresses chat OS notifications while engaged and slides the quiet window on each interaction', () => {
    const repoPath = '/repos/demo'
    const repo = makeRepoStore(repoPath, { chatOpen: true, activeChatSessionId: 's-1' })
    appStore.setState({
      tabs: [
        { id: 'repo-1', kind: 'repo', repoPath, commonDir: '/repos/demo/.git', name: 'demo' },
        { id: 'launchpad', kind: 'launchpad' },
      ],
      activeTabId: 'repo-1',
      repoStores: { [repoPath]: repo },
    })
    stopTracking = startNotificationEngagementTracking()

    // While viewing the session, OS notification is skipped even if idle for longer than 60s.
    notifyAgentChatEvent(repoPath, 's-1', { type: 'user', text: 'hi' })
    vi.advanceTimersByTime(NOTIFICATION_QUIET_WINDOW_MS * 2)
    notifyAgentChatEvent(repoPath, 's-1', { type: 'text', delta: 'hello' })
    notifyAgentChatEvent(repoPath, 's-1', { type: 'settled', aborted: false })
    expect(useNotifications.getState().items).toHaveLength(1)
    expect(showNotificationMock).not.toHaveBeenCalled()

    // Leaving the tab records a fresh interaction timestamp; settling within 60s is still suppressed.
    notifyAgentChatEvent(repoPath, 's-1', { type: 'user', text: 'work' })
    appStore.setState({ activeTabId: 'launchpad' })
    vi.advanceTimersByTime(40_000)
    // Focusing/interacting again slides the window forward by another 60s.
    recordChatInteraction(repoPath, 's-1')
    vi.advanceTimersByTime(40_000)
    notifyAgentChatEvent(repoPath, 's-1', { type: 'text', delta: 'still quiet' })
    notifyAgentChatEvent(repoPath, 's-1', { type: 'settled', aborted: false })
    expect(useNotifications.getState().items).toHaveLength(2)
    expect(showNotificationMock).not.toHaveBeenCalled()

    // Once 60s elapse after the last interaction while away, the very next settle notifies.
    notifyAgentChatEvent(repoPath, 's-2', { type: 'user', text: 'other' })
    vi.advanceTimersByTime(NOTIFICATION_QUIET_WINDOW_MS)
    notifyAgentChatEvent(repoPath, 's-2', { type: 'text', delta: 'done' })
    notifyAgentChatEvent(repoPath, 's-2', { type: 'settled', aborted: false })
    expect(useNotifications.getState().items).toHaveLength(3)
    expect(showNotificationMock).toHaveBeenCalledTimes(1)
    expect(showNotificationMock.mock.calls[0]?.[0]).toMatchObject({ title: 'Agent chat completed' })
  })

  test('always sends OS notifications for failed chat and terminal runs even while visible', () => {
    const repoPath = '/repos/demo'
    const repo = makeRepoStore(repoPath, {
      chatOpen: true,
      activeChatSessionId: 's-fail',
      terminalOpen: true,
      activeTerminal: 't-fail',
      terminals: [{ id: 't-fail', title: 'Claude Code', exitCode: null, agent: { name: 'Claude Code', task: '' } }],
    })
    appStore.setState({
      tabs: [{ id: 'repo-1', kind: 'repo', repoPath, commonDir: '/repos/demo/.git', name: 'demo' }],
      activeTabId: 'repo-1',
      repoStores: { [repoPath]: repo },
    })
    stopTracking = startNotificationEngagementTracking()

    notifyAgentChatEvent(repoPath, 's-fail', { type: 'user', text: 'boom' })
    notifyAgentChatEvent(repoPath, 's-fail', { type: 'message_end', error: 'quota exceeded' })
    notifyAgentChatEvent(repoPath, 's-fail', { type: 'settled', aborted: false })

    agentStatusHeard(repo, 't-fail', { activity: 'failed', detail: 'crashed', at: Date.now() })

    expect(useNotifications.getState().items).toHaveLength(2)
    expect(showNotificationMock).toHaveBeenCalledTimes(2)
  })

  test('tracks terminal visibility only in the active repo tab and notifies after quiet window lapses', () => {
    const repoPath = '/repos/demo'
    const foreignPath = '/repos/demo.worktrees/wt'
    const repo = makeRepoStore(repoPath, {
      terminalOpen: true,
      activeTerminal: 't-local',
      terminals: [
        { id: 't-local', title: 'Claude Code', exitCode: null, agent: { name: 'Claude Code', task: '' } },
        { id: 't-bg', title: 'Claude Code · wt', exitCode: null, cwd: foreignPath, agent: { name: 'Claude Code', task: '' } },
      ],
    })
    appStore.setState({
      tabs: [
        { id: 'repo-1', kind: 'repo', repoPath, commonDir: '/repos/demo/.git', name: 'demo' },
        { id: 'launchpad', kind: 'launchpad' },
      ],
      activeTabId: 'repo-1',
      repoStores: { [repoPath]: repo },
    })
    stopTracking = startNotificationEngagementTracking()

    // Foreign worktree terminal is not visible and never interacted with -> notifies immediately.
    expect(
      isNotificationSourceVisible({ kind: 'agent-terminal', repoPath, terminalId: 't-bg', cwd: foreignPath, agentName: 'Claude Code' }),
    ).toBe(false)
    agentStatusHeard(repo, 't-bg', { activity: 'done', detail: 'bg done', at: Date.now() })
    expect(showNotificationMock).toHaveBeenCalledTimes(1)

    // Local visible terminal is suppressed.
    agentStatusHeard(repo, 't-local', { activity: 'done', detail: 'turn 1', at: Date.now() })
    expect(showNotificationMock).toHaveBeenCalledTimes(1)

    // Hide terminal, wait < 60s -> still suppressed.
    repo.setState({ terminalOpen: false })
    agentStatusHeard(repo, 't-local', { activity: 'working', detail: 'turn 2', at: Date.now() })
    vi.advanceTimersByTime(30_000)
    agentStatusHeard(repo, 't-local', { activity: 'done', detail: 'turn 2 done', at: Date.now() })
    expect(showNotificationMock).toHaveBeenCalledTimes(1)

    // Wait past 60s since hiding -> next completion notifies.
    agentStatusHeard(repo, 't-local', { activity: 'working', detail: 'turn 3', at: Date.now() })
    vi.advanceTimersByTime(30_000)
    agentStatusHeard(repo, 't-local', { activity: 'done', detail: 'turn 3 done', at: Date.now() })
    expect(showNotificationMock).toHaveBeenCalledTimes(2)
    expect(useNotifications.getState().items).toHaveLength(4)

    closeTerminal(repo, 't-local')

    // Closing a terminal drops its stored interaction timestamp even within the quiet window.
    repo.setState({
      terminals: [{ id: 't-reused', title: 'Claude Code', exitCode: null, agent: { name: 'Claude Code', task: '' } }],
      activeTerminal: 't-reused',
      terminalOpen: true,
    })
    closeTerminal(repo, 't-reused')
    useNotifications.getState().add({
      kind: 'agent-complete',
      title: 'Claude Code completed',
      body: 'after close',
      source: { kind: 'agent-terminal', repoPath, terminalId: 't-reused', cwd: repoPath, agentName: 'Claude Code' },
    })
    expect(showNotificationMock).toHaveBeenCalledTimes(3)
  })

  test('navigating to a CLI agent notification opens its terminal and switches the left panel to Agents, including via OS click and closed-terminal fallback', async () => {
    const repoPath = '/repos/demo'
    const repo = makeRepoStore(repoPath, {
      terminalOpen: false,
      activeTerminal: null,
      terminals: [{ id: 't-cli', title: 'Antigravity CLI', exitCode: null, cwd: repoPath, agent: { name: 'Antigravity CLI', task: '' } }],
    })
    appStore.setState({
      tabs: [
        { id: 'repo-1', kind: 'repo', repoPath, commonDir: '/repos/demo/.git', name: 'demo' },
        { id: 'launchpad', kind: 'launchpad' },
      ],
      activeTabId: 'launchpad',
      repoStores: { [repoPath]: repo },
    })

    const added = useNotifications.getState().add({
      kind: 'agent-complete',
      title: 'Antigravity CLI completed',
      body: 'Finished',
      context: 'demo',
      source: { kind: 'agent-terminal', repoPath, terminalId: 't-cli', cwd: repoPath, agentName: 'Antigravity CLI' },
    })
    expect(added).not.toBeNull()

    // Clicking via OS notification id routes through the shared CLI agent navigation.
    await navigateToNotificationById(added!.id)
    expect(appStore.getState().activeTabId).toBe('repo-1')
    expect(repo.getState().terminalOpen).toBe(true)
    expect(repo.getState().activeTerminal).toBe('t-cli')
    expect(showLeftAgentsPanelMock).toHaveBeenCalledTimes(1)
    expect(showLeftAgentsPanelMock).toHaveBeenCalledWith(repoPath)
    expect(toastMock).not.toHaveBeenCalled()

    // When the terminal was already closed, fallback activates the checkout, switches to Agents, and informs the user.
    showLeftAgentsPanelMock.mockClear()
    repo.setState({ terminals: [], terminalOpen: false, activeTerminal: null })
    appStore.setState({ activeTabId: 'launchpad' })

    await navigateToNotification(added!)
    expect(appStore.getState().activeTabId).toBe('repo-1')
    expect(showLeftAgentsPanelMock).toHaveBeenCalledTimes(1)
    expect(showLeftAgentsPanelMock).toHaveBeenCalledWith(repoPath)
    expect(toastMock).toHaveBeenCalledWith('info', 'Agent terminal was closed')
  })

  test('navigating to a built-in Agent Chat notification opens the chat session without switching the left panel to Agents', async () => {
    const repoPath = '/repos/demo'
    const openChatSession = vi.fn()
    const repo = makeRepoStore(repoPath, { openChatSession })
    appStore.setState({
      tabs: [
        { id: 'repo-1', kind: 'repo', repoPath, commonDir: '/repos/demo/.git', name: 'demo' },
        { id: 'launchpad', kind: 'launchpad' },
      ],
      activeTabId: 'launchpad',
      repoStores: { [repoPath]: repo },
    })

    const added = useNotifications.getState().add({
      kind: 'agent-chat-complete',
      title: 'Agent chat completed',
      body: 'Done',
      context: 'demo',
      source: { kind: 'agent-chat', repoPath, sessionId: 'chat-42' },
    })
    expect(added).not.toBeNull()

    await navigateToNotification(added!)
    expect(appStore.getState().activeTabId).toBe('repo-1')
    expect(openChatSession).toHaveBeenCalledWith('chat-42')
    expect(showLeftAgentsPanelMock).not.toHaveBeenCalled()
  })

  test('deduplicates database alerts and never suppresses OS notifications for error severity', () => {
    notifyDatabaseAlert({
      id: 'db-alert-1',
      database: 'bots',
      severity: 'error',
      kind: 'degraded',
      title: 'bots database unavailable',
      body: 'Corrupt database',
      at: Date.now(),
    })
    notifyDatabaseAlert({
      id: 'db-alert-1',
      database: 'bots',
      severity: 'error',
      kind: 'degraded',
      title: 'bots database unavailable',
      body: 'Corrupt database',
      at: Date.now(),
    })

    expect(useNotifications.getState().items).toHaveLength(1)
    expect(useNotifications.getState().items[0]).toMatchObject({
      kind: 'database',
      title: 'bots database unavailable',
      context: 'Database · bots',
      source: { kind: 'database', database: 'bots' },
    })
    expect(showNotificationMock).toHaveBeenCalledTimes(1)
  })

  test('in-app bot and bots-database notifications route to the dedicated Bots window and receiveExternal avoids duplicate OS dispatch', async () => {
    useBots.setState({
      activeBotId: null,
      bots: [
        {
          id: 'bot-alpha',
          name: 'Release Helper',
        } as never,
      ],
    })

    try {
      // 1. Main-generated bot notification received via receiveExternal populates Bell without calling showNotification.
      useNotifications.getState().receiveExternal({
        id: 'main-bot-notif-1',
        kind: 'bot-notification',
        title: 'Build complete',
        body: 'All checks passed.',
        context: 'Release Helper',
        source: { kind: 'bot', botId: 'bot-alpha' },
        createdAt: Date.now(),
        read: false,
      })

      expect(useNotifications.getState().items).toHaveLength(1)
      expect(useNotifications.getState().items[0]).toMatchObject({
        id: 'main-bot-notif-1',
        kind: 'bot-notification',
        title: 'Build complete',
        body: 'All checks passed.',
        context: 'Release Helper',
        source: { kind: 'bot', botId: 'bot-alpha' },
        read: false,
      })
      expect(showNotificationMock).not.toHaveBeenCalled()

      // 2. Clicking / navigating routes to openBotsWindow with the target botId without auto-marking read.
      const latest = useNotifications.getState().items[0]
      await navigateToNotification(latest)
      expect(openBotsWindowMock).toHaveBeenCalledWith({
        botId: 'bot-alpha',
        subView: 'chat',
        notificationId: 'main-bot-notif-1',
      })
      expect(useNotifications.getState().items[0].read).toBe(false)

      openBotsWindowMock.mockClear()
      await navigateToNotificationById(latest.id)
      expect(openBotsWindowMock).toHaveBeenCalledWith({
        botId: 'bot-alpha',
        subView: 'chat',
        notificationId: 'main-bot-notif-1',
      })

      // 3. Bot-scoped database alert routes to openBotsWindow().
      openBotsWindowMock.mockClear()
      notifyDatabaseAlert({
        id: 'db-alert-bots-nav',
        database: 'bots',
        severity: 'error',
        kind: 'degraded',
        title: 'bots database unavailable',
        body: 'Corrupt database',
        at: Date.now(),
      })
      const dbNotif = useNotifications.getState().items[0]
      await navigateToNotification(dbNotif)
      expect(openBotsWindowMock).toHaveBeenCalledWith(undefined)

      // 4. Mark read works cleanly.
      useNotifications.getState().markRead(latest.id)
      expect(useNotifications.getState().items.find((item) => item.id === latest.id)?.read).toBe(true)

      // 5. Fallback renderer notifyBotEvent still respects quiet window and systemNotifications=false.
      showNotificationMock.mockClear()
      recordBotInteraction('bot-alpha')
      vi.advanceTimersByTime(10_000)
      notifyBotEvent('bot-alpha', {
        type: 'notification',
        notificationId: 'notif_3',
        botId: 'bot-alpha',
        botName: 'Release Helper',
        title: 'Quiet check',
        message: 'Within 60s window',
      })
      expect(showNotificationMock).not.toHaveBeenCalled()

      vi.advanceTimersByTime(NOTIFICATION_QUIET_WINDOW_MS + 1_000)
      appStore.setState({ settings: { systemNotifications: false } })
      notifyBotEvent('bot-alpha', {
        type: 'notification',
        notificationId: 'notif_4',
        botId: 'bot-alpha',
        botName: 'Release Helper',
        title: 'Muted OS',
        message: 'Bell only',
      })
      expect(showNotificationMock).not.toHaveBeenCalled()
    } finally {
      useBots.setState({ activeBotId: null, bots: [] })
    }
  })

  test('default category policy suppresses routine and automated successes with zero bell or OS side effects', () => {
    useBots.setState({
      activeBotId: null,
      bots: [
        { id: 'bot-a', name: 'Architect' } as never,
        { id: 'bot-b', name: 'Reviewer' } as never,
      ],
    })
    const repoPath = '/repos/demo'
    const repo = makeRepoStore(repoPath)
    appStore.setState({ repoStores: { [repoPath]: repo } })

    try {
      // Direct add() returns null when category is disabled.
      const suppressedDirect = useNotifications.getState().add({
        kind: 'bot-message',
        category: 'routine-success',
        title: 'Reviewer replied',
        body: 'Routine done',
        source: { kind: 'bot', botId: 'bot-b' },
      })
      expect(suppressedDirect).toBeNull()

      // Scheduled, retry, and catch-up routine successes are suppressed by default.
      for (const triggerKind of ['scheduled', 'retry', 'catch-up'] as const) {
        notifyBotEvent('bot-b', {
          type: 'user',
          text: 'run',
          origin: { kind: 'system', source: 'routine', routineId: 'r1', label: 'Routine: Daily', triggerKind },
        })
        notifyBotEvent('bot-b', { type: 'text', delta: 'Routine completed cleanly' })
        notifyBotEvent('bot-b', { type: 'settled', aborted: false })
      }

      // Direct bot-to-bot, channel-origin, and system-wake successes are suppressed by default.
      const automatedOrigins = [
        { kind: 'bot' as const, botId: 'bot-a', botName: 'Architect', directKind: 'request' as const },
        { kind: 'bot' as const, botId: 'bot-a', botName: 'Architect', teamId: 'tm-1', teamSeq: 2, replyToSeq: 1 },
        { kind: 'system' as const, source: 'team-settle', label: 'Team settle' },
        { kind: 'system' as const, source: 'background-job', label: 'Background job' },
        { kind: 'system' as const, source: 'cli-agent-watch', label: 'CLI agent watch' },
      ]
      for (const origin of automatedOrigins) {
        notifyBotEvent('bot-b', { type: 'user', text: 'wake', origin })
        notifyBotEvent('bot-b', { type: 'text', delta: 'Done automatically' })
        notifyBotEvent('bot-b', { type: 'settled', aborted: false })
      }

      // Bot-launched CLI agents (both repo-hosted and unattached adoptedTerminals) are suppressed on success.
      adoptCliAgentSession({
        terminalId: 't-bot-repo',
        cliAgentId: 'cli-1',
        shell: 'zsh',
        cwd: repoPath,
        repoPath,
        worktreePath: null,
        branch: 'main',
        harnessId: 'claude',
        agentName: 'Claude Code',
        task: 'Automated check',
        origin: 'bot',
        launchedByBotId: 'bot-a',
        resumed: false,
      })
      expect(repo.getState().terminals.find((t) => t.id === 't-bot-repo')?.agent?.origin).toBe('bot')
      agentStatusHeard(repo, 't-bot-repo', { activity: 'done', detail: 'All good', at: Date.now() })

      adoptCliAgentSession({
        terminalId: 't-bot-repo-exit',
        cliAgentId: 'cli-2',
        shell: 'zsh',
        cwd: repoPath,
        repoPath,
        worktreePath: null,
        branch: 'main',
        harnessId: 'claude',
        agentName: 'Claude Code',
        task: 'Automated exit 0',
        origin: 'bot',
        launchedByBotId: 'bot-a',
        resumed: false,
      })
      terminalExited(repo, 't-bot-repo-exit', 0)

      adoptCliAgentSession({
        terminalId: 't-bot-orphan',
        cliAgentId: 'cli-3',
        shell: 'zsh',
        cwd: '/repos/unopened',
        repoPath: '/repos/unopened',
        worktreePath: null,
        branch: 'main',
        harnessId: 'claude',
        agentName: 'Claude Code',
        task: 'Orphan bot run',
        origin: 'bot',
        launchedByBotId: 'bot-a',
        resumed: false,
      })
      expect(appStore.getState().adoptedTerminals[0]?.tab.agent?.origin).toBe('bot')
      adoptedAgentStatusHeard('t-bot-orphan', { activity: 'done', detail: 'Finished', at: Date.now() })

      adoptCliAgentSession({
        terminalId: 't-bot-orphan-exit',
        cliAgentId: 'cli-4',
        shell: 'zsh',
        cwd: '/repos/unopened',
        repoPath: '/repos/unopened',
        worktreePath: null,
        branch: 'main',
        harnessId: 'claude',
        agentName: 'Claude Code',
        task: 'Orphan bot exit 0',
        origin: 'bot',
        launchedByBotId: 'bot-a',
        resumed: false,
      })
      adoptedTerminalExited('t-bot-orphan-exit', 0)

      expect(useNotifications.getState().items).toHaveLength(0)
      expect(showNotificationMock).not.toHaveBeenCalled()

      // User-initiated completions (user bot reply, manual routine success, user CLI agent, Agent Chat) and notify_user still notify.
      notifyBotEvent('bot-a', { type: 'user', text: 'hello', origin: { kind: 'user' } })
      vi.advanceTimersByTime(NOTIFICATION_QUIET_WINDOW_MS + 1_000)
      notifyBotEvent('bot-a', { type: 'text', delta: 'Hi there!' })
      notifyBotEvent('bot-a', { type: 'settled', aborted: false })

      notifyBotEvent('bot-a', {
        type: 'user',
        text: 'manual routine',
        origin: { kind: 'system', source: 'routine', routineId: 'r-man', label: 'Routine: Check', triggerKind: 'manual' },
      })
      notifyBotEvent('bot-a', { type: 'text', delta: 'Manual check passed' })
      notifyBotEvent('bot-a', { type: 'settled', aborted: false })

      notifyBotEvent('bot-b', {
        type: 'notification',
        notificationId: 'notif-explicit',
        botId: 'bot-b',
        botName: 'Reviewer',
        title: 'Heads up',
        message: 'PR ready for review',
      })

      adoptCliAgentSession({
        terminalId: 't-user-repo',
        cliAgentId: 'cli-user',
        shell: 'zsh',
        cwd: repoPath,
        repoPath,
        worktreePath: null,
        branch: 'main',
        harnessId: 'claude',
        agentName: 'Claude Code',
        task: 'User task',
        origin: 'user',
        resumed: false,
      })
      agentStatusHeard(repo, 't-user-repo', { activity: 'done', detail: 'User task done', at: Date.now() })

      expect(useNotifications.getState().items).toHaveLength(4)
      expect(useNotifications.getState().items.map((item) => item.category)).toEqual([
        'user-initiated',
        'bot-notification',
        'user-initiated',
        'user-initiated',
      ])
      expect(showNotificationMock).toHaveBeenCalledTimes(4)
    } finally {
      useBots.setState({ activeBotId: null, bots: [] })
    }
  })

  test('always preserves failures, manual routine failures, scheduled routine final failures, and database alerts even when all toggles are off', () => {
    useBots.setState({
      activeBotId: null,
      bots: [{ id: 'bot-a', name: 'Ops Bot' } as never],
    })
    const repoPath = '/repos/demo'
    const repo = makeRepoStore(repoPath)
    appStore.setState({
      settings: {
        systemNotifications: true,
        notificationCategories: {
          userInitiated: false,
          botNotifications: false,
          cardReminders: false,
          routineSuccess: false,
          automatedCompletions: false,
        },
      },
      repoStores: { [repoPath]: repo },
    })

    try {
      // Intermediate scheduled routine turn failure is still deferred to notifyBotRoutineFailure.
      notifyBotEvent('bot-a', {
        type: 'user',
        text: 'scheduled',
        origin: { kind: 'system', source: 'routine', routineId: 'r-1', label: 'Routine: Nightly', triggerKind: 'scheduled' },
      })
      notifyBotEvent('bot-a', { type: 'message_end', error: 'Transient network error' })
      notifyBotEvent('bot-a', { type: 'settled', aborted: false })
      expect(useNotifications.getState().items).toHaveLength(0)

      // Authoritative scheduled routine failure ALWAYS notifies.
      notifyBotRoutineFailure({
        botId: 'bot-a',
        botName: 'Ops Bot',
        routineId: 'r-1',
        routineName: 'Nightly',
        runId: 'run-3',
        attempt: 3,
        maxAttempts: 3,
        error: 'Retries exhausted',
        summary: null,
      })

      // Manual routine failure IS emitted by notifyBotEvent as system-warning-error.
      notifyBotEvent('bot-a', {
        type: 'user',
        text: 'manual',
        origin: { kind: 'system', source: 'routine', routineId: 'r-2', label: 'Routine: Deploy', triggerKind: 'manual' },
      })
      notifyBotEvent('bot-a', { type: 'message_end', error: 'Manual run crashed' })
      notifyBotEvent('bot-a', { type: 'settled', aborted: false })

      // Failed bot-to-bot turn ALWAYS notifies.
      notifyBotEvent('bot-a', {
        type: 'user',
        text: 'peer call',
        origin: { kind: 'bot', botId: 'bot-other', botName: 'Peer' },
      })
      notifyBotEvent('bot-a', { type: 'message_end', error: 'Provider timeout' })
      notifyBotEvent('bot-a', { type: 'settled', aborted: false })

      // Failed bot-launched CLI agent (status failed + non-zero exit) ALWAYS notifies.
      adoptCliAgentSession({
        terminalId: 't-bot-fail',
        cliAgentId: 'cli-fail-1',
        shell: 'zsh',
        cwd: repoPath,
        repoPath,
        worktreePath: null,
        branch: 'main',
        harnessId: 'claude',
        agentName: 'Claude Code',
        task: 'Bot task',
        origin: 'bot',
        launchedByBotId: 'bot-a',
        resumed: false,
      })
      agentStatusHeard(repo, 't-bot-fail', { activity: 'failed', detail: 'Build broken', at: Date.now() })

      adoptCliAgentSession({
        terminalId: 't-bot-exit-1',
        cliAgentId: 'cli-fail-2',
        shell: 'zsh',
        cwd: '/repos/unopened',
        repoPath: '/repos/unopened',
        worktreePath: null,
        branch: 'main',
        harnessId: 'claude',
        agentName: 'Claude Code',
        task: 'Orphan bot fail',
        origin: 'bot',
        launchedByBotId: 'bot-a',
        resumed: false,
      })
      adoptedTerminalExited('t-bot-exit-1', 1)

      // Database warning and error alerts ALWAYS notify and deduplicate by alert.id.
      notifyDatabaseAlert({
        id: 'db-warn-1',
        database: 'opengit',
        severity: 'warning',
        kind: 'restored',
        title: 'Database restored',
        body: 'Restored from backup',
        at: Date.now(),
      })
      notifyDatabaseAlert({
        id: 'db-warn-1',
        database: 'opengit',
        severity: 'warning',
        kind: 'restored',
        title: 'Database restored',
        body: 'Restored from backup',
        at: Date.now(),
      })

      expect(useNotifications.getState().items).toHaveLength(6)
      expect(useNotifications.getState().items.every((item) => item.category === 'system-warning-error')).toBe(true)
      expect(showNotificationMock).toHaveBeenCalledTimes(6)
    } finally {
      useBots.setState({ activeBotId: null, bots: [] })
    }
  })

  test('live category toggles control subsequent notifications without erasing bell history or breaking notify_user settle dedupe', () => {
    useBots.setState({
      activeBotId: null,
      bots: [{ id: 'bot-live', name: 'Ops Bot' } as never],
    })

    try {
      // Enable routineSuccess and automatedCompletions live.
      appStore.setState({
        settings: {
          systemNotifications: true,
          notificationCategories: {
            ...DEFAULT_NOTIFICATION_CATEGORY_SETTINGS,
            routineSuccess: true,
            automatedCompletions: true,
          },
        },
      })
      notifyBotEvent('bot-live', {
        type: 'user',
        text: 'scheduled',
        origin: { kind: 'system', source: 'routine', routineId: 'r-1', label: 'Routine: Sync', triggerKind: 'scheduled' },
      })
      notifyBotEvent('bot-live', { type: 'text', delta: 'Sync complete' })
      notifyBotEvent('bot-live', { type: 'settled', aborted: false })

      notifyBotEvent('bot-live', {
        type: 'user',
        text: 'bg wake',
        origin: { kind: 'system', source: 'background-job', label: 'Background job' },
      })
      notifyBotEvent('bot-live', { type: 'text', delta: 'Job output processed' })
      notifyBotEvent('bot-live', { type: 'settled', aborted: false })
      expect(useNotifications.getState().items).toHaveLength(2)
      expect(showNotificationMock).toHaveBeenCalledTimes(2)

      // Disabling routineSuccess & automatedCompletions stops future ones without erasing existing bell history.
      appStore.setState({
        settings: {
          systemNotifications: true,
          notificationCategories: {
            userInitiated: false,
            botNotifications: false,
            cardReminders: false,
            routineSuccess: false,
            automatedCompletions: false,
          },
        },
      })
      notifyBotEvent('bot-live', {
        type: 'user',
        text: 'scheduled 2',
        origin: { kind: 'system', source: 'routine', routineId: 'r-1', label: 'Routine: Sync', triggerKind: 'scheduled' },
      })
      notifyBotEvent('bot-live', { type: 'text', delta: 'Suppressed now' })
      notifyBotEvent('bot-live', { type: 'settled', aborted: false })

      // User-initiated suppressed when userInitiated is false.
      notifyBotEvent('bot-live', { type: 'user', text: 'user prompt', origin: { kind: 'user' } })
      notifyBotEvent('bot-live', { type: 'text', delta: 'Suppressed user reply' })
      notifyBotEvent('bot-live', { type: 'settled', aborted: false })

      // Disabling botNotifications suppresses notify_user AND preserves settle dedupe even when userInitiated is true!
      appStore.setState({
        settings: {
          systemNotifications: true,
          notificationCategories: {
            userInitiated: true,
            botNotifications: false,
            cardReminders: true,
            routineSuccess: false,
            automatedCompletions: false,
          },
        },
      })
      notifyBotEvent('bot-live', { type: 'user', text: 'notify me', origin: { kind: 'user' } })
      notifyBotEvent('bot-live', {
        type: 'notification',
        notificationId: 'notif-suppressed',
        botId: 'bot-live',
        botName: 'Ops Bot',
        title: 'Suppressed alert',
        message: 'Should not appear in bell',
      })
      notifyBotEvent('bot-live', { type: 'settled', aborted: false })

      // Still only the original 2 items — no erased history and no fallback "Response ready" settle notification.
      expect(useNotifications.getState().items).toHaveLength(2)
      expect(showNotificationMock).toHaveBeenCalledTimes(2)
    } finally {
      useBots.setState({ activeBotId: null, bots: [] })
    }
  })

  test('receiveExternal and receiveChanged never revert read:true back to read:false and never resurrect removed or cleared notifications', () => {
    const baseNotif = {
      id: 'notif_stale_read_guard',
      kind: 'bot-notification' as const,
      category: 'bot-notification' as const,
      title: 'Alert',
      body: 'Check deployment',
      context: 'Ops Bot',
      source: { kind: 'bot' as const, botId: 'bot-1', notificationId: 'notif_stale_read_guard' },
      createdAt: Date.now(),
      read: false,
    }

    // 1. Hydrate/receive notification, mark it read (simulating cold-start OS click or Remote Web sync),
    // then receive a stale pending flush with read: false -> MUST stay read: true (while still merging messageId).
    useNotifications.getState().receiveExternal(baseNotif)
    useNotifications.getState().markRead(baseNotif.id)
    expect(useNotifications.getState().items[0]?.read).toBe(true)

    useNotifications.getState().receiveExternal({
      ...baseNotif,
      read: false,
      source: { kind: 'bot', botId: 'bot-1', messageId: '55', notificationId: 'notif_stale_read_guard' },
    })
    expect(useNotifications.getState().items).toHaveLength(1)
    expect(useNotifications.getState().items[0]?.read).toBe(true)
    expect(useNotifications.getState().items[0]?.source).toEqual({
      kind: 'bot',
      botId: 'bot-1',
      messageId: '55',
      notificationId: 'notif_stale_read_guard',
    })

    // Authoritative upsert arriving while read:true also preserves monotonic read:true.
    useNotifications.getState().receiveChanged({
      action: 'upsert',
      notification: { ...baseNotif, read: false },
    })
    expect(useNotifications.getState().items[0]?.read).toBe(true)

    // 2. Removing a notification (locally or via live sync) prevents stale receiveExternal from resurrecting it.
    useNotifications.getState().remove(baseNotif.id)
    expect(useNotifications.getState().items).toHaveLength(0)

    useNotifications.getState().receiveExternal(baseNotif)
    expect(useNotifications.getState().items).toHaveLength(0)

    // 3. Clearing notifications prevents stale receiveExternal of cleared IDs from resurrecting them.
    const second = { ...baseNotif, id: 'notif_cleared_guard' }
    useNotifications.getState().receiveExternal(second)
    expect(useNotifications.getState().items).toHaveLength(1)
    useNotifications.getState().clear()
    expect(useNotifications.getState().items).toHaveLength(0)

    useNotifications.getState().receiveExternal(second)
    expect(useNotifications.getState().items).toHaveLength(0)
  })
})
