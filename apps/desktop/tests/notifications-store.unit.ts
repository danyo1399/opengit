import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createStore, type StoreApi } from 'zustand'
import { NOTIFICATION_QUIET_WINDOW_MS } from '@shared/notifications'
import type { RepoState } from '@renderer/state/repoStore'
import type { Tab } from '@renderer/state/appStore'

const showNotificationMock = vi.fn(async (_input: unknown) => undefined)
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
  settings: { systemNotifications: boolean }
  tabs: Tab[]
  activeTabId: string | null
  repoStores: Record<string, StoreApi<RepoState>>
  activateTab: (id: string | null) => void
  openRepo: (target: string) => Promise<Tab | null>
}>()(() => ({
  settings: { systemNotifications: true },
  tabs: [],
  activeTabId: null,
  repoStores: {},
  activateTab: activateTabMock,
  openRepo: openRepoMock,
}))

vi.mock('@renderer/api/client', () => ({
  api: {
    app: {
      showNotification: showNotificationMock,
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
  notifyDatabaseAlert,
  recordBotInteraction,
  recordChatInteraction,
  startNotificationEngagementTracking,
  useNotifications,
} = await import('@renderer/state/notificationsStore')
const { useBots } = await import('@renderer/state/botStore')
const { agentStatusHeard, closeTerminal } = await import('@renderer/state/actions/terminal')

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
    activateTabMock.mockClear()
    openRepoMock.mockClear()
    toastMock.mockClear()
    showLeftAgentsPanelMock.mockClear()
    useNotifications.getState().clear()
    appStore.setState({
      settings: { systemNotifications: true },
      tabs: [],
      activeTabId: null,
      repoStores: {},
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

    // Clicking via OS notification id routes through the shared CLI agent navigation.
    await navigateToNotificationById(added.id)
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

    await navigateToNotification(added)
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

    await navigateToNotification(added)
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

  test('notify_user creates bell entry, suppresses OS alert while bot chat is visible, shows OS alert when hidden, and navigates to bot chat', async () => {
    const openBotMock = vi.fn(async () => null)
    const prevOpenBot = useBots.getState().openBot
    useBots.setState({
      paneOpen: true,
      activeBotId: 'bot-alpha',
      bots: [
        {
          id: 'bot-alpha',
          name: 'Release Helper',
        } as never,
      ],
      openBot: openBotMock,
    })

    try {
      // 1. Visible bot chat: bell entry is added, OS notification is suppressed.
      notifyBotEvent('bot-alpha', {
        type: 'notification',
        notificationId: 'notif_1',
        botId: 'bot-alpha',
        botName: 'Release Helper',
        title: 'Build complete',
        message: 'All checks passed.',
        timestamp: Date.now(),
      })

      expect(useNotifications.getState().items).toHaveLength(1)
      expect(useNotifications.getState().items[0]).toMatchObject({
        kind: 'bot-notification',
        title: 'Build complete',
        body: 'All checks passed.',
        context: 'Release Helper',
        source: { kind: 'bot', botId: 'bot-alpha' },
        read: false,
      })
      expect(showNotificationMock).not.toHaveBeenCalled()

      // 2. Hidden bot chat (and outside quiet window): bell entry AND OS notification are emitted.
      useBots.setState({ paneOpen: false, activeBotId: null })
      notifyBotEvent('bot-alpha', {
        type: 'notification',
        notificationId: 'notif_2',
        botId: 'bot-alpha',
        botName: 'Release Helper',
        message: 'Action needed on PR #99.',
        timestamp: Date.now(),
      })

      expect(useNotifications.getState().items).toHaveLength(2)
      expect(useNotifications.getState().items[0]).toMatchObject({
        kind: 'bot-notification',
        title: 'Release Helper',
        body: 'Action needed on PR #99.',
        context: 'Bot notification',
        source: { kind: 'bot', botId: 'bot-alpha' },
      })
      expect(showNotificationMock).toHaveBeenCalledTimes(1)
      expect(showNotificationMock.mock.calls[0]?.[0]).toMatchObject({
        title: 'Release Helper',
        body: 'Bot notification: Action needed on PR #99.',
      })

      // 3. Respects quiet window after user interaction when away.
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
      expect(useNotifications.getState().items).toHaveLength(3)
      expect(showNotificationMock).not.toHaveBeenCalled()

      // 4. Respects systemNotifications === false.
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
      expect(useNotifications.getState().items).toHaveLength(4)
      expect(showNotificationMock).not.toHaveBeenCalled()

      // 5. Turn that ONLY calls notify_user (no assistant reply text) does not emit a duplicate settle notification.
      appStore.setState({ settings: { systemNotifications: true } })
      const beforeCount = useNotifications.getState().items.length
      notifyBotEvent('bot-alpha', { type: 'user', text: 'run check', origin: { kind: 'system', source: 'routine' } })
      notifyBotEvent('bot-alpha', {
        type: 'notification',
        notificationId: 'notif_5',
        botId: 'bot-alpha',
        botName: 'Release Helper',
        title: 'Routine done',
        message: 'Zero issues found.',
      })
      notifyBotEvent('bot-alpha', { type: 'settled', aborted: false })
      expect(useNotifications.getState().items).toHaveLength(beforeCount + 1)
      expect(showNotificationMock).toHaveBeenCalledTimes(1)

      // 6. Clicking / navigating opens that bot chat without auto-marking read; markRead works.
      const latest = useNotifications.getState().items[0]
      await navigateToNotification(latest)
      expect(openBotMock).toHaveBeenCalledWith('bot-alpha')
      expect(useNotifications.getState().items[0].read).toBe(false)

      openBotMock.mockClear()
      await navigateToNotificationById(latest.id)
      expect(openBotMock).toHaveBeenCalledWith('bot-alpha')

      useNotifications.getState().markRead(latest.id)
      expect(useNotifications.getState().items[0].read).toBe(true)
    } finally {
      useBots.setState({ openBot: prevOpenBot, paneOpen: false, activeBotId: null, bots: [] })
    }
  })
})
