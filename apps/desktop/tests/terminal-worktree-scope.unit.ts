import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore, type StoreApi } from 'zustand'
import type { RepoState, TerminalTab } from '@renderer/state/repoStore'

const terminalOpenMock = vi.fn()
const terminalCloseMock = vi.fn()
const repoStores: Record<string, StoreApi<RepoState>> = {}
const listeners = new Map<string, Set<(payload: unknown) => void>>()

vi.mock('@renderer/api/client', () => ({
  api: {
    terminal: {
      open: terminalOpenMock,
      close: terminalCloseMock,
    },
    ai: {
      agentSessionMeta: vi.fn(),
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

vi.mock('@renderer/state/appStore', () => ({
  syncSavedAgentSessions: vi.fn(),
  useApp: {
    getState: () => ({
      repoStores,
      tabs: [],
      activeTabId: null,
      openRepo: vi.fn(),
    }),
  },
}))

vi.mock('@renderer/state/notificationsStore', () => ({
  clearTerminalInteraction: vi.fn(),
  repoContextLabel: (repoPath: string) => repoPath,
  useNotifications: { getState: () => ({ add: vi.fn() }) },
}))

vi.mock('@renderer/state/uiStore', () => ({
  toast: vi.fn(),
}))

const { activeWorktreeTerminal, isWorktreeTerminal, worktreeTerminals } = await import('@renderer/state/repoStore')
const { bufferTerminalOutput, releaseTerminal, takeBufferedTerminalOutput } = await import(
  '@renderer/components/terminal/keptTerminals'
)
const { addTerminal, closeTerminal, moveTerminal, openTerminal, toggleTerminal } = await import(
  '@renderer/state/actions/terminal'
)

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

  it('matches terminals attached to the current worktree and excludes foreign worktrees', () => {
    const repoPath = '/repos/app'
    expect(isWorktreeTerminal({ cwd: undefined }, repoPath)).toBe(true)
    expect(isWorktreeTerminal({ cwd: '/repos/app' }, repoPath)).toBe(true)
    expect(isWorktreeTerminal({ cwd: '/repos/app/' }, repoPath)).toBe(true)
    expect(isWorktreeTerminal({ cwd: 'C:\\repos\\app\\' }, 'C:/repos/app')).toBe(true)
    expect(isWorktreeTerminal({ cwd: '/repos/app.worktrees/feat' }, repoPath)).toBe(false)

    const local1 = makeTab('local-1')
    const foreign = makeTab('foreign-1', '/repos/app.worktrees/feat')
    const local2 = makeTab('local-2', '/repos/app/')
    const state = {
      path: repoPath,
      terminals: [foreign, local1, local2],
      activeTerminal: 'foreign-1',
    }

    expect(worktreeTerminals(state).map((t) => t.id)).toEqual(['local-1', 'local-2'])
    expect(activeWorktreeTerminal(state)).toBe('local-1')
    expect(activeWorktreeTerminal({ ...state, activeTerminal: 'local-2' })).toBe('local-2')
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
})
