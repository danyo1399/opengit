import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore, type StoreApi } from 'zustand'
import type { RepoState, TerminalTab } from '@renderer/state/repoStore'

const terminalOpenMock = vi.fn()
const terminalCloseMock = vi.fn()
const cliAgentsCloseMock = vi.fn<
  (cliAgentId: string) => Promise<{
    cliAgentId: string
    alreadyEnded: boolean
    closed: boolean
    status: 'ended'
    exitCode: number | null
    exitReason: string | null
    resumable: boolean
  }>
>(async () => ({
  cliAgentId: '',
  alreadyEnded: false,
  closed: true,
  status: 'ended',
  exitCode: null,
  exitReason: 'terminal_closed',
  resumable: true,
}))
const syncSavedAgentSessionsMock = vi.fn()
const dismissSavedAgentSessionsForClosedTabMock = vi.fn()
const repoStores: Record<string, StoreApi<RepoState>> = {}
const listeners = new Map<string, Set<(payload: unknown) => void>>()

vi.mock('@renderer/api/client', () => ({
  api: {
    terminal: {
      open: terminalOpenMock,
      close: terminalCloseMock,
    },
    cliAgents: {
      close: cliAgentsCloseMock,
    },
    ai: {
      agentSessionMeta: vi.fn(),
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

vi.mock('@renderer/state/appStore', () => ({
  syncSavedAgentSessions: syncSavedAgentSessionsMock,
  useApp: {
    getState: () => ({
      repoStores,
      tabs: [],
      activeTabId: null,
      openRepo: vi.fn(),
      dismissSavedAgentSessionsForClosedTab: dismissSavedAgentSessionsForClosedTabMock,
    }),
  },
}))

vi.mock('@renderer/state/notificationsStore', () => ({
  clearTerminalInteraction: vi.fn(),
  repoContextLabel: (repoPath: string) => repoPath,
  useNotifications: { getState: () => ({ add: vi.fn() }) },
}))

const toastMock = vi.fn()
const showLeftAgentsPanelMock = vi.fn()

vi.mock('@renderer/state/uiStore', () => ({
  showLeftAgentsPanel: showLeftAgentsPanelMock,
  toast: toastMock,
}))

const { activeWorktreeTerminal, isWorktreeTerminal, worktreeTerminals } = await import('@renderer/state/repoStore')
const { bufferTerminalOutput, releaseTerminal, takeBufferedTerminalOutput } = await import(
  '@renderer/components/terminal/keptTerminals'
)
const {
  addTerminal,
  adoptWorktreeTerminals,
  agentStatusHeard,
  closeTerminal,
  closeTerminals,
  moveTerminal,
  openTerminal,
  terminalExited,
  toggleTerminal,
} = await import('@renderer/state/actions/terminal')

function makeRepoStore(path: string, initial: Partial<RepoState> = {}): StoreApi<RepoState> {
  return createStore<RepoState>()(
    () =>
      ({
        path,
        info: null,
        loaded: true,
        loadError: null,
        terminals: [],
        activeTerminal: null,
        terminalOpen: false,
        terminalMaximized: false,
        ...initial,
      }) as RepoState,
  )
}

function makeTab(id: string, cwd?: string): TerminalTab {
  return {
    id,
    title: id,
    exitCode: null,
    ...(cwd !== undefined ? { cwd } : {}),
  }
}

describe('worktree terminal scoping', () => {
  beforeEach(() => {
    terminalOpenMock.mockReset()
    terminalCloseMock.mockReset()
    cliAgentsCloseMock.mockReset()
    cliAgentsCloseMock.mockResolvedValue({
      cliAgentId: '',
      alreadyEnded: false,
      closed: true,
      status: 'ended',
      exitCode: null,
      exitReason: 'terminal_closed',
      resumable: true,
    })
    syncSavedAgentSessionsMock.mockReset()
    dismissSavedAgentSessionsForClosedTabMock.mockReset()
    toastMock.mockReset()
    for (const key of Object.keys(repoStores)) delete repoStores[key]
    listeners.clear()
    vi.stubGlobal('window', {
      opengit: {
        on: (channel: string, cb: (payload: unknown) => void) => {
          let set = listeners.get(channel)
          if (!set) {
            set = new Set()
            listeners.set(channel, set)
          }
          set.add(cb)
          return () => set!.delete(cb)
        },
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('matches terminals attached to the current worktree (including subdirectories) and excludes foreign worktrees', () => {
    const repoPath = '/repos/app'
    expect(isWorktreeTerminal({ cwd: undefined }, repoPath)).toBe(true)
    expect(isWorktreeTerminal({ cwd: '/repos/app' }, repoPath)).toBe(true)
    expect(isWorktreeTerminal({ cwd: '/repos/app/' }, repoPath)).toBe(true)
    expect(isWorktreeTerminal({ cwd: '/repos/app/src/components' }, repoPath)).toBe(true)
    expect(isWorktreeTerminal({ cwd: 'C:\\repos\\app\\' }, 'C:/repos/app')).toBe(true)
    expect(isWorktreeTerminal({ cwd: 'C:\\repos\\app\\src\\nested' }, 'C:/repos/app')).toBe(true)
    expect(isWorktreeTerminal({ cwd: '/repos/app.worktrees/feat' }, repoPath)).toBe(false)
    expect(isWorktreeTerminal({ cwd: '/repos/app-other' }, repoPath)).toBe(false)

    // Nested linked worktree agent sessions stay excluded from the parent worktree,
    // while plain shells opened in any subfolder remain visible in the current panel.
    const nestedWorktrees = [{ path: '/repos/app' }, { path: '/repos/app/.worktrees/feat' }]
    expect(
      isWorktreeTerminal(
        { cwd: '/repos/app/.worktrees/feat', agent: { name: 'Claude Code', task: '' } },
        repoPath,
        nestedWorktrees,
      ),
    ).toBe(false)
    expect(isWorktreeTerminal({ cwd: '/repos/app/.worktrees/feat' }, repoPath, nestedWorktrees)).toBe(true)
    expect(isWorktreeTerminal({ cwd: '/repos/app/src' }, repoPath, nestedWorktrees)).toBe(true)

    const local1 = makeTab('local-1')
    const foreign = makeTab('foreign-1', '/repos/app.worktrees/feat')
    const local2 = makeTab('local-2', '/repos/app/')
    const sub = makeTab('local-sub', '/repos/app/src')
    const state = {
      path: repoPath,
      terminals: [foreign, local1, local2, sub],
      activeTerminal: 'foreign-1',
    }

    expect(worktreeTerminals(state).map((t) => t.id)).toEqual(['local-1', 'local-2', 'local-sub'])
    expect(activeWorktreeTerminal(state)).toBe('local-1')
    expect(activeWorktreeTerminal({ ...state, activeTerminal: 'local-2' })).toBe('local-2')
    expect(activeWorktreeTerminal({ ...state, activeTerminal: 'local-sub' })).toBe('local-sub')
    expect(activeWorktreeTerminal({ path: repoPath, terminals: [foreign], activeTerminal: 'foreign-1' })).toBeNull()
  })

  it('keeps foreign terminals out of the local panel, numbering, open/toggle, and close state', async () => {
    const repoPath = '/repos/app'
    const foreignPath = '/repos/app.worktrees/wt-b'
    const store = makeRepoStore(repoPath, {
      terminals: [makeTab('foreign-1', foreignPath)],
      activeTerminal: null,
      terminalOpen: false,
    })

    // Opening or toggling the terminal when only foreign terminals are hosted opens a new local shell.
    let seq = 0
    terminalOpenMock.mockImplementation(async () => ({ id: `term-${++seq}`, pid: 100 + seq, shell: 'zsh' }))

    await openTerminal(store)
    expect(terminalOpenMock).toHaveBeenCalledTimes(1)
    expect(terminalOpenMock).toHaveBeenCalledWith(repoPath, { cols: 80, rows: 24 }, undefined)
    expect(store.getState().terminalOpen).toBe(true)
    expect(store.getState().activeTerminal).toBe('term-1')
    // Local shell numbering starts at `zsh` (1 local), ignoring the foreign terminal.
    expect(store.getState().terminals.find((t) => t.id === 'term-1')?.title).toBe('zsh')

    // Adding a foreign terminal in the background does not steal activeTerminal or change local numbering.
    store.setState({ terminalOpen: false })
    await addTerminal(store, { name: 'Claude Code', task: '' }, foreignPath)
    expect(store.getState().activeTerminal).toBe('term-1')
    expect(store.getState().terminalOpen).toBe(false)

    // Toggling opens the existing local terminal without spawning another shell.
    await toggleTerminal(store)
    expect(terminalOpenMock).toHaveBeenCalledTimes(2)
    expect(store.getState().terminalOpen).toBe(true)
    expect(store.getState().activeTerminal).toBe('term-1')

    // Toggling again hides it.
    await toggleTerminal(store)
    expect(store.getState().terminalOpen).toBe(false)

    // Adding a second local terminal numbers it `zsh 2`.
    await addTerminal(store)
    expect(store.getState().terminals.find((t) => t.id === 'term-3')?.title).toBe('zsh 2')
    expect(store.getState().activeTerminal).toBe('term-3')
    expect(store.getState().terminalOpen).toBe(true)

    // Closing the last local terminals closes the panel even though foreign terminals are still hosted.
    closeTerminal(store, 'term-3')
    expect(store.getState().activeTerminal).toBe('term-1')
    expect(store.getState().terminalOpen).toBe(true)

    closeTerminal(store, 'term-1')
    expect(store.getState().activeTerminal).toBeNull()
    expect(store.getState().terminalOpen).toBe(false)
    expect(store.getState().terminals.map((t) => t.id)).toEqual(['foreign-1', 'term-2'])
  })

  it('preserves cwd and keeps foreign terminals hidden when moving between stores', () => {
    const wtA = makeRepoStore('/repos/app.worktrees/wt-a', {
      terminals: [
        { id: 't-a', title: 'Claude Code · wt-a', exitCode: null, cwd: '/repos/app.worktrees/wt-a', agent: { name: 'Claude Code', task: '' } },
        { id: 't-b', title: 'Claude Code · wt-b', exitCode: null, cwd: '/repos/app.worktrees/wt-b', agent: { name: 'Claude Code', task: '' } },
      ],
      activeTerminal: 't-a',
      terminalOpen: true,
    })
    const main = makeRepoStore('/repos/app')

    // Move foreign t-b into main store: must not set main's activeTerminal to t-b.
    expect(moveTerminal(wtA, main, 't-b')).toBe(true)
    expect(main.getState().terminals.map((t) => t.id)).toEqual(['t-b'])
    expect(main.getState().activeTerminal).toBeNull()
    expect(main.getState().terminalOpen).toBe(false)
    expect(wtA.getState().activeTerminal).toBe('t-a')

    // Move t-b into wt-b's own store: preserves cwd and activates it when none was active.
    const wtB = makeRepoStore('/repos/app.worktrees/wt-b')
    expect(moveTerminal(main, wtB, 't-b')).toBe(true)
    expect(wtB.getState().terminals[0]?.cwd).toBe('/repos/app.worktrees/wt-b')
    expect(wtB.getState().activeTerminal).toBe('t-b')
  })

  it('buffers pre-mount data and exit lines and cleans up on take or release', () => {
    const emit = (channel: string, payload: unknown) => {
      for (const cb of listeners.get(channel) ?? []) cb(payload)
    }

    bufferTerminalOutput('bg-1')
    emit('terminal:data', { id: 'bg-1', data: 'line 1\r\n' })
    emit('terminal:data', { id: 'other', data: 'ignored\r\n' })
    emit('terminal:data', { id: 'bg-1', data: 'line 2\r\n' })
    emit('terminal:exit', { id: 'bg-1', exitCode: 0 })

    expect(takeBufferedTerminalOutput('bg-1')).toEqual([
      'line 1\r\n',
      'line 2\r\n',
      '\x1b[90m[Process exited with code 0]\x1b[0m\r\n',
    ])
    // Second drain is empty and listeners were detached.
    expect(takeBufferedTerminalOutput('bg-1')).toEqual([])
    expect(listeners.get('terminal:data')?.size ?? 0).toBe(0)

    // Releasing before mount discards buffered chunks and detaches listeners.
    bufferTerminalOutput('bg-2')
    emit('terminal:data', { id: 'bg-2', data: 'never mounted' })
    releaseTerminal('bg-2')
    expect(takeBufferedTerminalOutput('bg-2')).toEqual([])
    expect(listeners.get('terminal:data')?.size ?? 0).toBe(0)
  })

  it('opens subdirectory terminals in the local panel, labels duplicates, handles toggle/exit/failure, and protects adoption', async () => {
    const repoPath = '/repos/app'
    const subDir = '/repos/app/src/components'
    const store = makeRepoStore(repoPath, { worktrees: [] })

    let seq = 0
    terminalOpenMock.mockImplementation(async () => ({ id: `sub-${++seq}`, pid: 200 + seq, shell: 'zsh' }))

    // Opening a subdirectory terminal when panel is closed spawns in that folder and opens/activates it.
    const firstId = await addTerminal(store, undefined, subDir)
    expect(firstId).toBe('sub-1')
    expect(terminalOpenMock).toHaveBeenCalledWith(subDir, { cols: 80, rows: 24 }, undefined)
    expect(store.getState().terminalOpen).toBe(true)
    expect(store.getState().activeTerminal).toBe('sub-1')
    expect(store.getState().terminals[0]).toMatchObject({
      id: 'sub-1',
      title: 'zsh · components',
      cwd: subDir,
    })

    // Opening a second terminal in the same subdirectory appends a numbered tab and keeps the first.
    const secondId = await addTerminal(store, undefined, subDir)
    expect(secondId).toBe('sub-2')
    expect(store.getState().activeTerminal).toBe('sub-2')
    expect(store.getState().terminals.map((t) => t.title)).toEqual(['zsh · components', 'zsh · components 2'])

    // Toggling hides and re-shows without spawning a new shell.
    await toggleTerminal(store)
    expect(store.getState().terminalOpen).toBe(false)
    await toggleTerminal(store)
    expect(store.getState().terminalOpen).toBe(true)
    expect(terminalOpenMock).toHaveBeenCalledTimes(2)

    // Another store must not steal local subdirectory terminals during adoption,
    // while a foreign terminal hosted in another store is adopted when its worktree opens.
    const linkedPath = '/repos/app.worktrees/wt-b'
    const linkedStore = makeRepoStore(linkedPath, {
      worktrees: [],
      terminals: [makeTab('evacuated-sub', '/repos/app/docs')],
    })
    repoStores[repoPath] = store
    repoStores[linkedPath] = linkedStore

    adoptWorktreeTerminals(linkedStore)
    expect(store.getState().terminals.map((t) => t.id)).toEqual(['sub-1', 'sub-2'])

    adoptWorktreeTerminals(store)
    expect(store.getState().terminals.map((t) => t.id)).toEqual(['sub-1', 'sub-2', 'evacuated-sub'])
    expect(linkedStore.getState().terminals).toEqual([])

    // Clean exit removes each local subdirectory tab and closes the panel after the last one.
    terminalExited(store, 'evacuated-sub', 0)
    terminalExited(store, 'sub-2', 0)
    expect(store.getState().activeTerminal).toBe('sub-1')
    expect(store.getState().terminalOpen).toBe(true)
    terminalExited(store, 'sub-1', 0)
    expect(store.getState().terminals).toEqual([])
    expect(store.getState().terminalOpen).toBe(false)

    // Failed subdirectory open shows an error toast and keeps an empty panel closed.
    terminalOpenMock.mockRejectedValueOnce(new Error('Cannot open a terminal: "/repos/app/missing" is not a folder.'))
    const failedId = await addTerminal(store, undefined, '/repos/app/missing')
    expect(failedId).toBeNull()
    expect(toastMock).toHaveBeenCalledWith(
      'error',
      'The terminal could not start',
      'Cannot open a terminal: "/repos/app/missing" is not a folder.',
    )
    expect(store.getState().terminalOpen).toBe(false)
  })

  it('routes Desktop closeTerminal for managed CLI tabs via api.cliAgents.close (with fallback), marks persistChanged on cliAgentId attach, and keeps repo-tab closeTerminals on api.terminal.close', async () => {
    const repoPath = '/repos/app'
    const managedTab: TerminalTab = {
      id: 'term-managed',
      title: 'Claude Code',
      exitCode: null,
      cwd: repoPath,
      agent: { id: 'claude', name: 'Claude Code', task: 'Build', cliAgentId: 'agent-123', sessionId: 'sess-1' },
    }
    const plainTab: TerminalTab = {
      id: 'term-plain',
      title: 'zsh',
      exitCode: null,
      cwd: repoPath,
    }
    const alreadyEndedTab: TerminalTab = {
      id: 'term-ended',
      title: 'Claude Code',
      exitCode: 0,
      cwd: repoPath,
      agent: { id: 'claude', name: 'Claude Code', task: 'Ended', cliAgentId: 'agent-ended', sessionId: 'sess-e' },
    }
    const store = makeRepoStore(repoPath, {
      terminals: [managedTab, plainTab, alreadyEndedTab],
      activeTerminal: 'term-managed',
      terminalOpen: true,
    })

    // 1. Managed live CLI agent tab -> calls api.cliAgents.close(cliAgentId) and dismisses cached live saved entry.
    closeTerminal(store, 'term-managed')
    expect(cliAgentsCloseMock).toHaveBeenCalledWith('agent-123')
    expect(terminalCloseMock).not.toHaveBeenCalled()
    expect(dismissSavedAgentSessionsForClosedTabMock).toHaveBeenCalledWith('term-managed', 'agent-123', {
      cwd: repoPath,
      agentId: 'claude',
      sessionId: 'sess-1',
    })

    // 2. Plain/unmanaged terminal tab -> calls api.terminal.close(id).
    closeTerminal(store, 'term-plain')
    expect(terminalCloseMock).toHaveBeenCalledWith('term-plain')

    // 3. Closing an already-exited agent tab (or one whose agent reported activity: 'ended' while shell is still open)
    //    calls api.cliAgents.close (idempotent no-op), closes the leftover shell PTY, and does NOT wipe its paused entry!
    dismissSavedAgentSessionsForClosedTabMock.mockReset()
    cliAgentsCloseMock.mockReset()
    terminalCloseMock.mockReset()
    cliAgentsCloseMock.mockResolvedValue({
      cliAgentId: 'agent-ended',
      alreadyEnded: true,
      closed: false,
      status: 'ended',
      exitCode: 0,
      exitReason: null,
      resumable: true,
    })
    closeTerminal(store, 'term-ended')
    await Promise.resolve()
    expect(cliAgentsCloseMock).toHaveBeenCalledWith('agent-ended')
    expect(terminalCloseMock).toHaveBeenCalledWith('term-ended')
    expect(dismissSavedAgentSessionsForClosedTabMock).not.toHaveBeenCalled()

    const endedInShellStore = makeRepoStore(repoPath, {
      terminals: [
        {
          id: 'term-ended-shell',
          title: 'Claude Code',
          exitCode: null,
          cwd: repoPath,
          agent: {
            id: 'claude',
            name: 'Claude Code',
            task: 'Ended in shell',
            cliAgentId: 'agent-ended-shell',
            sessionId: 'sess-es',
            status: { activity: 'ended', detail: 'Session ended', at: 1 },
          },
        },
      ],
    })
    dismissSavedAgentSessionsForClosedTabMock.mockReset()
    terminalCloseMock.mockReset()
    closeTerminal(endedInShellStore, 'term-ended-shell')
    await Promise.resolve()
    expect(cliAgentsCloseMock).toHaveBeenCalledWith('agent-ended-shell')
    expect(terminalCloseMock).toHaveBeenCalledWith('term-ended-shell')
    expect(dismissSavedAgentSessionsForClosedTabMock).not.toHaveBeenCalled()

    // 4. Fallback to api.terminal.close if api.cliAgents.close rejects.
    const fallbackStore = makeRepoStore(repoPath, {
      terminals: [{ ...managedTab, id: 'term-fallback' }],
      activeTerminal: 'term-fallback',
      terminalOpen: true,
    })
    terminalCloseMock.mockReset()
    cliAgentsCloseMock.mockRejectedValueOnce(new Error('not found'))
    closeTerminal(fallbackStore, 'term-fallback')
    await Promise.resolve()
    await Promise.resolve()
    expect(terminalCloseMock).toHaveBeenCalledWith('term-fallback')

    // 5. agentStatusHeard marks persistChanged = true and syncs when cliAgentId is newly attached to a live tab.
    syncSavedAgentSessionsMock.mockReset()
    const attachStore = makeRepoStore(repoPath, {
      terminals: [
        {
          id: 'term-attach',
          title: 'Claude Code',
          exitCode: null,
          cwd: repoPath,
          agent: { id: 'claude', name: 'Claude Code', task: 'Work', sessionId: 'sess-attach' },
        },
      ],
    })
    agentStatusHeard(attachStore, 'term-attach', undefined, undefined, undefined, undefined, 'agent-attached-1')
    expect(attachStore.getState().terminals[0].agent?.cliAgentId).toBe('agent-attached-1')
    expect(syncSavedAgentSessionsMock).toHaveBeenCalledTimes(1)

    // 6. Repo-tab teardown closeTerminals calls api.terminal.close directly (NOT api.cliAgents.close), preserving paused sessions!
    cliAgentsCloseMock.mockReset()
    terminalCloseMock.mockReset()
    const repoTeardownStore = makeRepoStore(repoPath, {
      terminals: [managedTab],
    })
    closeTerminals(repoTeardownStore)
    expect(terminalCloseMock).toHaveBeenCalledWith('term-managed')
    expect(cliAgentsCloseMock).not.toHaveBeenCalled()
  })
})
