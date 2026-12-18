import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createStore, type StoreApi } from 'zustand'
import { NOTIFICATION_QUIET_WINDOW_MS } from '@shared/notifications'
import type { RepoState } from '@renderer/state/repoStore'
import type { Tab } from '@renderer/state/appStore'

const showNotificationMock = vi.fn(async (_input: unknown) => undefined)
const appStore = createStore<{
  settings: { systemNotifications: boolean }
  tabs: Tab[]
  activeTabId: string | null
  repoStores: Record<string, StoreApi<RepoState>>
}>()(() => ({
  settings: { systemNotifications: true },
  tabs: [],
  activeTabId: null,
  repoStores: {},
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
  toast: vi.fn(),
}))

const {
  isNotificationSourceVisible,
  notifyAgentChatEvent,
  recordChatInteraction,
  startNotificationEngagementTracking,
  useNotifications,
} = await import('@renderer/state/notificationsStore')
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
})
