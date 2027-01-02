import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand'
import type { CliAgentLaunchEvent, CliAgentLaunchResult } from '../src/shared/cliAgents'
import type { SavedAgentSession } from '../src/shared/types'
import { isTerminalAgentRunning } from '../src/shared/runningAgents'

const mocks = vi.hoisted(() => ({
  resume: vi.fn(),
  adopt: vi.fn(),
  toast: vi.fn(),
  appState: {
    repoStores: {} as Record<string, any>,
    adoptedTerminals: [] as any[],
    openRepo: vi.fn(),
    dismissSavedAgentSession: vi.fn(),
  },
}))

vi.mock('@renderer/api/client', () => ({
  api: { cliAgents: { resume: mocks.resume } },
  errorMessage: (error: Error) => error.message,
}))
vi.mock('@renderer/state/appStore', () => ({
  syncSavedAgentSessions: vi.fn(),
  useApp: {
    getState: () => mocks.appState,
    setState: (update: any) => {
      const patch = typeof update === 'function' ? update(mocks.appState) : update
      Object.assign(mocks.appState, patch)
    },
  },
}))
vi.mock('@renderer/state/uiStore', () => ({
  toast: mocks.toast,
  useUi: vi.fn(),
  showLeftAgentsPanel: vi.fn(),
}))
vi.mock('@renderer/state/notificationsStore', () => ({
  clearTerminalInteraction: vi.fn(),
  repoContextLabel: vi.fn(() => ''),
  useNotifications: { getState: () => ({ add: vi.fn() }) },
}))
vi.mock('../src/renderer/src/state/actions/terminal', () => ({
  adoptCliAgentSession: mocks.adopt,
  setAgentSessionName: vi.fn(),
}))
vi.mock('../src/renderer/src/state/actions/branch', () => ({ checkout: vi.fn() }))
vi.mock('@renderer/panels/StartAgentSessionBody', () => ({ StartAgentSessionBody: () => null }))
vi.mock('@renderer/state/forge', () => ({ forgeInfoOf: vi.fn() }))
vi.mock('@renderer/ui/prompt', () => ({ prompt: vi.fn() }))

import { resumeAgentSession } from '../src/renderer/src/state/actions/agents'

const saved: SavedAgentSession = {
  id: 'saved-1',
  repoPath: '/repo',
  cwd: '/repo',
  agentId: 'claude',
  agentName: 'Claude Code',
  sessionId: 'session-1',
  task: 'Resume me',
  savedAt: 1,
}

function launchEvent(overrides: Partial<CliAgentLaunchEvent> = {}): CliAgentLaunchEvent {
  return {
    terminalId: 'terminal-1',
    cliAgentId: 'agent-1',
    shell: 'zsh',
    cwd: '/repo',
    repoPath: '/repo',
    worktreePath: null,
    branch: 'main',
    harnessId: 'claude',
    agentName: 'Claude Code',
    task: 'Resume me',
    origin: 'user',
    launchedByBotId: null,
    resumed: false,
    startupState: 'booting',
    pendingTurn: false,
    ...overrides,
  }
}

function workingTab(at: number) {
  return {
    id: 'terminal-1',
    title: 'Agent',
    exitCode: null,
    cwd: '/repo',
    agent: {
      id: 'claude',
      name: 'Claude Code',
      task: 'Resume me',
      cliAgentId: 'agent-1',
      sessionId: 'session-1',
      origin: 'user' as const,
      startupState: 'ready' as const,
      pendingTurn: true,
      status: { activity: 'working' as const, detail: 'Working', at },
    },
  }
}

async function withActualTerminalActions(
  run: (actions: typeof import('../src/renderer/src/state/actions/terminal')) => void | Promise<void>,
): Promise<void> {
  const previousWindow = (globalThis as Record<string, unknown>).window
  ;(globalThis as Record<string, unknown>).window = {
    opengit: {
      invoke: vi.fn(async () => undefined),
      on: vi.fn(() => () => undefined),
    },
  }
  try {
    const actions = await vi.importActual<typeof import('../src/renderer/src/state/actions/terminal')>(
      '../src/renderer/src/state/actions/terminal',
    )
    await run(actions)
  } finally {
    if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window
    else (globalThis as Record<string, unknown>).window = previousWindow
  }
}

function launchResult(startupState: 'booting' | 'unverified'): CliAgentLaunchResult {
  return {
    cliAgentId: 'agent-1',
    terminalId: 'terminal-1',
    shell: 'zsh',
    harnessId: 'claude',
    agentName: 'Claude Code',
    repoPath: '/repo',
    worktreePath: null,
    cwd: '/repo',
    branch: 'main',
    task: 'Resume me',
    sessionName: null,
    harnessSessionId: 'session-1',
    status: 'idle',
    activity: 'Starting agent…',
    origin: 'user',
    launchedByBotId: null,
    resumed: true,
    startupState,
    pendingTurn: false,
    config: null,
  }
}

describe('renderer launch adoption readiness', () => {
  beforeEach(() => {
    mocks.resume.mockReset()
    mocks.adopt.mockReset()
    mocks.toast.mockReset()
    mocks.appState.repoStores = {}
    mocks.appState.adoptedTerminals = []
    mocks.appState.openRepo = vi.fn()
    mocks.appState.dismissSavedAgentSession = vi.fn()
  })

  it.each(['booting', 'unverified'] as const)('preserves resumed %s state without synthesizing ready', async (startupState) => {
    mocks.resume.mockResolvedValue(launchResult(startupState))
    const store = { getState: () => ({ path: '/repo' }) } as never

    await resumeAgentSession(store, saved)

    expect(mocks.adopt).toHaveBeenCalledTimes(1)
    const adopted = mocks.adopt.mock.calls[0]?.[0]
    expect(adopted).toMatchObject({ startupState, pendingTurn: false })
    expect(adopted.status).toBeUndefined()
  })

  it('keeps live ready state when a late booting result is adopted', async () => {
    const previousWindow = (globalThis as Record<string, unknown>).window
    ;(globalThis as Record<string, unknown>).window = {
      opengit: {
        invoke: vi.fn(async () => undefined),
        on: vi.fn(() => () => undefined),
      },
    }
    try {
      const terminalActions = await vi.importActual<typeof import('../src/renderer/src/state/actions/terminal')>(
        '../src/renderer/src/state/actions/terminal',
      )
      const store = createStore<any>()(() => ({
        path: '/repo',
        info: { path: '/repo', mainWorktreePath: '/repo', isLinkedWorktree: false },
        worktrees: [],
        terminals: [],
        activeTerminal: null,
        terminalOpen: false,
      }))
      mocks.appState.repoStores = { '/repo': store }
      const launched: CliAgentLaunchEvent = {
        terminalId: 'terminal-1',
        cliAgentId: 'agent-1',
        shell: 'zsh',
        cwd: '/repo',
        repoPath: '/repo',
        worktreePath: null,
        branch: 'main',
        harnessId: 'claude',
        agentName: 'Claude Code',
        task: 'Resume me',
        origin: 'user',
        launchedByBotId: null,
        resumed: false,
        startupState: 'booting',
        pendingTurn: false,
      }
      terminalActions.adoptCliAgentSession(launched, { preferredStore: store })
      expect(store.getState().terminals[0].agent?.startupState).toBe('booting')

      mocks.resume.mockResolvedValue({
        ...launchResult('booting'),
        cwd: '/worktree',
        repoPath: '/repo',
        worktreePath: '/worktree',
        pendingTurn: true,
      } satisfies CliAgentLaunchResult)
      let releaseOpen = () => {}
      let notifyOpen = () => {}
      const openGate = new Promise<void>((resolve) => {
        releaseOpen = resolve
      })
      const openStarted = new Promise<void>((resolve) => {
        notifyOpen = resolve
      })
      mocks.appState.openRepo = vi.fn(async () => {
        notifyOpen()
        await openGate
        return { kind: 'repo', repoPath: '/repo' }
      })
      mocks.adopt.mockImplementation(terminalActions.adoptCliAgentSession)
      const resumePromise = resumeAgentSession(store as never, saved)
      await openStarted

      // Live status wins while openRepo() is still awaiting the late result.
      terminalActions.agentStatusHeard(
        store,
        'terminal-1',
        { activity: 'ready', detail: 'Live ready', at: Date.now() },
        'Claude Code',
        'session-1',
        undefined,
        'agent-1',
        'ready',
        false,
      )
      expect(store.getState().terminals[0].agent?.startupState).toBe('ready')
      releaseOpen()
      await resumePromise

      const tab = store.getState().terminals[0]
      expect(tab.agent?.startupState).toBe('ready')
      expect(tab.agent?.status?.activity).toBe('ready')
      expect(tab.agent?.pendingTurn).toBe(false)
    } finally {
      if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = previousWindow
    }
  })

  it('does not synthesize ready status for a pending resumed result', async () => {
    mocks.resume.mockResolvedValue({
      ...launchResult('booting'),
      startupState: 'ready',
      pendingTurn: true,
    } satisfies CliAgentLaunchResult)
    const store = { getState: () => ({ path: '/repo' }) } as never

    await resumeAgentSession(store, saved)

    const adopted = mocks.adopt.mock.calls[0]?.[0]
    expect(adopted).toMatchObject({ startupState: 'ready', pendingTurn: true })
    expect(adopted.status).toBeUndefined()
  })

  it('preserves live metadata for duplicate orphan adoption', async () => {
    const previousWindow = (globalThis as Record<string, unknown>).window
    ;(globalThis as Record<string, unknown>).window = {
      opengit: {
        invoke: vi.fn(async () => undefined),
        on: vi.fn(() => () => undefined),
      },
    }
    try {
      const terminalActions = await vi.importActual<typeof import('../src/renderer/src/state/actions/terminal')>(
        '../src/renderer/src/state/actions/terminal',
      )
      mocks.appState.repoStores = {}
      mocks.appState.adoptedTerminals = [
        {
          repoPath: '/repo',
          tab: {
            id: 'terminal-1',
            title: 'Agent',
            exitCode: null,
            cwd: '/repo',
            agent: {
              id: 'claude',
              name: 'Claude Code',
              task: 'Resume me',
              cliAgentId: 'agent-1',
              sessionId: 'session-1',
              origin: 'user',
              startupState: 'ready',
              pendingTurn: false,
              status: { activity: 'ready', detail: 'Live ready', at: Date.now() },
            },
          },
        },
      ]
      const launched: CliAgentLaunchEvent = {
        terminalId: 'terminal-1',
        cliAgentId: 'agent-1',
        shell: 'zsh',
        cwd: '/repo',
        repoPath: '/repo',
        worktreePath: null,
        branch: 'main',
        harnessId: 'claude',
        agentName: 'Claude Code',
        task: 'Resume me',
        origin: 'user',
        launchedByBotId: null,
        resumed: true,
        startupState: 'booting',
        pendingTurn: true,
        status: { activity: 'working', detail: 'Stale snapshot', at: Date.now() },
      }

      terminalActions.adoptCliAgentSession(launched)

      expect(mocks.appState.adoptedTerminals[0].tab.agent).toMatchObject({
        startupState: 'ready',
        pendingTurn: false,
        status: { activity: 'ready', detail: 'Live ready' },
      })
    } finally {
      if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = previousWindow
    }
  })
})

describe('duplicate adoption completion freshness', () => {
  beforeEach(() => {
    mocks.resume.mockReset()
    mocks.adopt.mockReset()
    mocks.toast.mockReset()
    mocks.appState.repoStores = {}
    mocks.appState.adoptedTerminals = []
    mocks.appState.openRepo = vi.fn()
    mocks.appState.dismissSavedAgentSession = vi.fn()
  })

  it.each(['done', 'failed'] as const)(
    'applies only newer committed %s snapshots in a repository store',
    async (activity) => {
      await withActualTerminalActions(async (terminalActions) => {
        const store = createStore<any>()(() => ({
          path: '/repo',
          info: { path: '/repo', mainWorktreePath: '/repo', isLinkedWorktree: false },
          worktrees: [],
          terminals: [workingTab(200)],
          activeTerminal: 'terminal-1',
          terminalOpen: true,
        }))
        mocks.appState.repoStores = { '/repo': store }

        terminalActions.adoptCliAgentSession(
          launchEvent({
            startupState: 'ready',
            pendingTurn: false,
            status: { activity, detail: `Stale ${activity}`, at: 100 },
          }),
          { preferredStore: store },
        )
        expect(store.getState().terminals[0].agent).toMatchObject({
          pendingTurn: true,
          status: { activity: 'working', at: 200 },
        })
        expect(isTerminalAgentRunning(store.getState().terminals[0])).toBe(true)

        terminalActions.adoptCliAgentSession(
          launchEvent({
            startupState: 'ready',
            pendingTurn: false,
            status: { activity, detail: `Committed ${activity}`, at: 300 },
          }),
          { preferredStore: store },
        )
        expect(store.getState().terminals[0].agent).toMatchObject({
          startupState: 'ready',
          pendingTurn: false,
          status: { activity, detail: `Committed ${activity}`, at: 300 },
        })
        expect(isTerminalAgentRunning(store.getState().terminals[0])).toBe(false)
      })
    },
  )

  it.each(['done', 'failed'] as const)(
    'applies only newer committed %s snapshots in orphan adoption',
    async (activity) => {
      await withActualTerminalActions(async (terminalActions) => {
        mocks.appState.adoptedTerminals = [{ repoPath: '/repo', tab: workingTab(200) }]

        terminalActions.adoptCliAgentSession(
          launchEvent({
            startupState: 'ready',
            pendingTurn: false,
            status: { activity, detail: `Stale ${activity}`, at: 100 },
          }),
        )
        expect(mocks.appState.adoptedTerminals[0].tab.agent).toMatchObject({
          pendingTurn: true,
          status: { activity: 'working', at: 200 },
        })
        expect(isTerminalAgentRunning(mocks.appState.adoptedTerminals[0].tab)).toBe(true)

        terminalActions.adoptCliAgentSession(
          launchEvent({
            startupState: 'ready',
            pendingTurn: false,
            status: { activity, detail: `Committed ${activity}`, at: 300 },
          }),
        )
        expect(mocks.appState.adoptedTerminals[0].tab.agent).toMatchObject({
          startupState: 'ready',
          pendingTurn: false,
          status: { activity, detail: `Committed ${activity}`, at: 300 },
        })
        expect(isTerminalAgentRunning(mocks.appState.adoptedTerminals[0].tab)).toBe(false)
      })
    },
  )

  it('passes starting activeTabId to openRepo on resumeAgentSession so navigating to another tab does not get stolen back', async () => {
    const store = createStore(() => ({ path: '/repo', terminals: [] }) as any)
    ;(mocks.appState as Record<string, unknown>).activeTabId = 'repo:/repo'
    mocks.resume.mockResolvedValue({
      ...launchResult('booting'),
      startupState: 'ready',
      cwd: '/repo.worktrees/feat-1',
      worktreePath: '/repo.worktrees/feat-1',
    })
    mocks.appState.openRepo = vi.fn(async () => ({ kind: 'repo', repoPath: '/repo.worktrees/feat-1' }))

    await resumeAgentSession(store, { ...saved, cliAgentId: 'agent-1', cwd: '/repo.worktrees/feat-1' })

    expect(mocks.appState.openRepo).toHaveBeenCalledWith('/repo.worktrees/feat-1', {
      onlyActivateIfTabId: 'repo:/repo',
    })
    delete (mocks.appState as Record<string, unknown>).activeTabId
  })
})
