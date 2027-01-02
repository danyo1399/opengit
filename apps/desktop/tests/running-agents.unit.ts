import { describe, expect, test, vi } from 'vitest'
import { isSameOrSubpath } from '../src/renderer/src/util/paths'
import {
  AGENT_ATTENTION_LABELS,
  agentAttentionReason,
  ATTENTION_PULSE_DELAY_MS,
  chatRunningDetailFromEvent,
  isTerminalAgentInspectable,
  isTerminalAgentRunning,
  nextAttentionPulseDelayMs,
  partitionGlobalAgents,
  runningAgentBadgeText,
  runningAgentCounts,
  runningAgentsSummaryLabel,
  sortRunningAgents,
  terminalAgentAttentionReason,
  terminalAgentRunningDetail,
  terminalAgentRunningState,
  terminalAgentRunningTitle,
  type RunningAgentItem,
} from '../src/shared/runningAgents'

const navigateToAgentTerminalMock = vi.fn(async () => undefined)
const openChatSessionMock = vi.fn()
const activateTabMock = vi.fn()
const appMockState = {
  repoStores: {} as Record<string, { getState: () => { openChatSession: typeof openChatSessionMock } }>,
  tabs: [] as Array<{ id: string; kind: 'repo'; repoPath: string }>,
  workspaces: [] as unknown[],
  activateTab: activateTabMock,
  openRepo: vi.fn(async () => null),
}

vi.mock('@renderer/api/client', () => ({ api: {}, errorMessage: (error: Error) => error.message }))
vi.mock('@renderer/state/appStore', () => ({ useApp: { getState: () => appMockState } }))
vi.mock('@renderer/state/actions/terminal', () => ({ navigateToAgentTerminal: navigateToAgentTerminalMock }))
vi.mock('@renderer/state/notificationsStore', () => ({ repoContextLabel: (p: string) => p }))
vi.mock('@renderer/state/uiStore', () => ({ toast: vi.fn() }))

const { navigateToRunningAgent, useRunningChats } = await import('../src/renderer/src/state/runningAgentsStore')

function makeItem(overrides: Partial<RunningAgentItem> = {}): RunningAgentItem {
  return {
    id: 'terminal:t1',
    source: {
      kind: 'agent-terminal',
      repoPath: '/repos/alpha',
      terminalId: 't1',
      cwd: '/repos/alpha',
      agentId: 'claude',
      agentName: 'Claude Code',
    },
    title: 'Claude Code',
    agentName: 'Claude Code',
    state: 'working',
    detail: 'Edit app.ts',
    cwd: '/repos/alpha',
    repoPath: '/repos/alpha',
    context: 'alpha',
    updatedAt: 1000,
    ...overrides,
  }
}

describe('runningAgents helpers', () => {
  test('isTerminalAgentRunning counts only open agent terminals that are working, waiting, or hookless', () => {
    expect(isTerminalAgentRunning({ exitCode: null })).toBe(false)
    expect(isTerminalAgentRunning({ exitCode: 0, agent: { status: { activity: 'working', detail: 'Edit', at: 1 } } })).toBe(false)
    expect(isTerminalAgentRunning({ exitCode: null, agent: {} })).toBe(true)
    expect(isTerminalAgentRunning({ exitCode: null, agent: { status: { activity: 'working', detail: 'Edit app.ts', at: 1 } } })).toBe(true)
    expect(isTerminalAgentRunning({ exitCode: null, agent: { status: { activity: 'waiting', detail: 'Needs permission', at: 1 } } })).toBe(true)
    expect(isTerminalAgentRunning({ exitCode: null, agent: { status: { activity: 'ready', detail: 'Waiting for a task', at: 1 } } })).toBe(false)
    expect(isTerminalAgentRunning({ exitCode: null, agent: { status: { activity: 'done', detail: 'Finished', at: 1 } } })).toBe(false)
    expect(isTerminalAgentRunning({ exitCode: null, agent: { status: { activity: 'failed', detail: 'Error', at: 1 } } })).toBe(false)
    expect(isTerminalAgentRunning({ exitCode: null, agent: { status: { activity: 'ended', detail: 'Ended', at: 1 } } })).toBe(false)
    expect(
      isTerminalAgentRunning({
        exitCode: null,
        agent: { startupState: 'unverified', status: { activity: 'ready', detail: 'stale', at: 1 } },
      }),
    ).toBe(true)
  })

  test('pending turns take precedence over raw done, failed, and ended activities', () => {
    for (const activity of ['done', 'failed', 'ended'] as const) {
      const tab = {
        exitCode: null,
        agent: {
          pendingTurn: true,
          startupState: 'unverified' as const,
          status: { activity, detail: 'raw hook activity', at: 1 },
        },
      }
      expect(isTerminalAgentRunning(tab)).toBe(true)
      expect(isTerminalAgentInspectable(tab)).toBe(false)
      expect(terminalAgentRunningState(tab.agent.status, tab.agent.startupState, true)).toBe('working')
      expect(terminalAgentRunningDetail(tab.agent.status, '', tab.agent.startupState, true)).toBe('Task in progress')
      expect(terminalAgentAttentionReason(tab, undefined)).toBeNull()
    }
    expect(
      terminalAgentRunningState({ activity: 'waiting', detail: 'Needs approval', at: 1 }, undefined, true),
    ).toBe('waiting')
    // Live working and waiting details remain visible during a pending turn.
    expect(
      terminalAgentRunningDetail({ activity: 'working', detail: 'Bash: pnpm test', at: 1 }, '', 'ready', true),
    ).toBe('Bash: pnpm test')
    expect(
      terminalAgentRunningDetail({ activity: 'waiting', detail: 'Needs your permission: bash', at: 1 }, '', 'booting', true),
    ).toBe('Needs your permission: bash')
    // Approval prompts surface as waiting even while startupState is booting/unverified.
    for (const startupState of ['booting', 'unverified'] as const) {
      const waitingTab = {
        exitCode: null,
        agent: {
          startupState,
          status: { activity: 'waiting' as const, detail: 'Needs your permission', at: 1 },
        },
      }
      expect(terminalAgentRunningState(waitingTab.agent.status, startupState, false)).toBe('waiting')
      expect(terminalAgentRunningDetail(waitingTab.agent.status, '', startupState, false)).toBe('Needs your permission')
      expect(terminalAgentAttentionReason(waitingTab, undefined)).toBe('waiting-approval')
    }
  })

  test('unverified startup remains running despite stale terminal activities', () => {
    for (const activity of ['done', 'failed', 'ended'] as const) {
      const tab = {
        exitCode: null,
        agent: {
          startupState: 'unverified' as const,
          status: { activity, detail: 'stale activity', at: 1 },
        },
      }
      expect(isTerminalAgentRunning(tab)).toBe(true)
      expect(isTerminalAgentInspectable(tab)).toBe(false)
      expect(terminalAgentRunningState(tab.agent.status, tab.agent.startupState, false)).toBe('running')
      expect(terminalAgentRunningDetail(tab.agent.status, '', tab.agent.startupState, false)).toBe(
        'Startup unverified — readiness not confirmed',
      )
      expect(terminalAgentAttentionReason(tab, undefined)).toBeNull()
    }
  })

  test('terminalAgentRunningState and terminalAgentRunningDetail format hookless, working, and waiting states', () => {
    expect(terminalAgentRunningState(undefined)).toBe('running')
    expect(terminalAgentRunningState({ activity: 'working', detail: 'Bash: pnpm test', at: 1 })).toBe('working')
    expect(terminalAgentRunningState({ activity: 'waiting', detail: 'Needs approval', at: 1 })).toBe('waiting')
    expect(terminalAgentRunningState({ activity: 'ready', detail: 'stale', at: 1 }, 'unverified')).toBe('running')
    expect(terminalAgentRunningDetail({ activity: 'ready', detail: 'stale', at: 1 }, '', 'unverified')).toBe(
      'Startup unverified — readiness not confirmed',
    )

    expect(terminalAgentRunningDetail(undefined, 'Fix login bug\nMore details')).toBe('Fix login bug')
    expect(terminalAgentRunningDetail(undefined, '')).toBe('Running')
    expect(terminalAgentRunningDetail({ activity: 'working', detail: '  Write foo.ts\nsecond line', at: 1 })).toBe('Write foo.ts')
    expect(terminalAgentRunningDetail({ activity: 'waiting', detail: '', at: 1 })).toBe('Waiting for input')
    expect(terminalAgentRunningDetail({ activity: 'working', detail: '', at: 1 })).toBe('Working')
    expect(terminalAgentRunningDetail({ activity: 'ready', detail: '', at: 1 })).toBe('Ready for input')
    expect(terminalAgentRunningDetail({ activity: 'done', detail: '', at: 1 })).toBe('Finished')
    expect(terminalAgentRunningDetail({ activity: 'failed', detail: '', at: 1 })).toBe('Failed')

    expect(terminalAgentRunningTitle('Claude Code', 'Fix login')).toBe('Fix login')
    expect(terminalAgentRunningTitle('Claude Code', '   ')).toBe('Claude Code')
    expect(terminalAgentRunningTitle('Claude Code')).toBe('Claude Code')
  })

  test('chatRunningDetailFromEvent extracts concise status and ignores token noise', () => {
    expect(chatRunningDetailFromEvent({ type: 'user', text: 'Refactor router\nAdd tests' })).toEqual({
      detail: 'On: Refactor router',
      waitingApproval: false,
    })
    expect(chatRunningDetailFromEvent({ type: 'thinking_start' })).toEqual({ detail: 'Thinking…', waitingApproval: false })
    expect(chatRunningDetailFromEvent({ type: 'thinking', delta: 'abc' })).toEqual({ detail: 'Thinking…', waitingApproval: false })
    expect(chatRunningDetailFromEvent({ type: 'toolcall_start' })).toEqual({ detail: 'Preparing tool call…', waitingApproval: false })
    expect(chatRunningDetailFromEvent({ type: 'tool_start', id: '1', name: 'bash', summary: 'pnpm test' })).toEqual({
      detail: 'bash: pnpm test',
      waitingApproval: false,
    })
    const longCommand = `echo ${'long-segment-'.repeat(35)}END_MARKER`
    expect(chatRunningDetailFromEvent({ type: 'tool_start', id: '2', name: 'bash', summary: longCommand })).toEqual({
      detail: `bash: ${longCommand.slice(0, 399)}…`,
      waitingApproval: false,
    })
    expect(chatRunningDetailFromEvent({ type: 'tool_end', id: '1', isError: false, output: 'ok' })).toEqual({
      detail: 'Thinking…',
      waitingApproval: false,
    })
    expect(
      chatRunningDetailFromEvent({ type: 'approval', requestId: 'r1', toolCallId: 't1', tool: 'write', summary: 'src/app.ts' }),
    ).toEqual({
      detail: 'Needs approval: write (src/app.ts)',
      waitingApproval: true,
    })
    expect(
      chatRunningDetailFromEvent({ type: 'approval', requestId: 'r2', toolCallId: 't2', tool: 'bash', summary: longCommand }),
    ).toEqual({
      detail: `Needs approval: bash (${longCommand.slice(0, 399)}…)`,
      waitingApproval: true,
    })
    expect(chatRunningDetailFromEvent({ type: 'approval_done', requestId: 'r1', allowed: true })).toEqual({
      detail: 'Running tool…',
      waitingApproval: false,
    })
    expect(chatRunningDetailFromEvent({ type: 'text', delta: 'Hello' })).toEqual({ detail: 'Responding…', waitingApproval: false })
    expect(chatRunningDetailFromEvent({ type: 'message_end' })).toBeNull()
  })

  test('runningAgentCounts, runningAgentsSummaryLabel, and runningAgentBadgeText summarize global visibility', () => {
    expect(runningAgentCounts([])).toEqual({ total: 0, working: 0, waiting: 0, attention: 0, safeToQuit: true, repos: 0 })
    expect(runningAgentsSummaryLabel([])).toBe('No agents running — safe to quit')
    expect(runningAgentBadgeText(0)).toBe('0')
    expect(runningAgentBadgeText(7)).toBe('7')
    expect(runningAgentBadgeText(120)).toBe('99+')

    const workingOnly = [
      makeItem({ id: 't1', repoPath: '/repos/alpha', state: 'working' }),
      makeItem({ id: 't2', repoPath: '/repos/alpha/', state: 'running' }),
      makeItem({ id: 'c1', repoPath: '/repos/beta', state: 'working' }),
    ]
    expect(runningAgentCounts([makeItem({ state: 'running', detail: 'Startup unverified' })]).safeToQuit).toBe(false)
    expect(runningAgentCounts(workingOnly)).toEqual({
      total: 3,
      working: 3,
      waiting: 0,
      attention: 0,
      safeToQuit: false,
      repos: 2,
    })
    expect(runningAgentsSummaryLabel(workingOnly)).toBe('3 agents running across 2 repositories')
    expect(runningAgentsSummaryLabel([workingOnly[0]])).toBe('1 agent running across 1 repository')

    const mixed = [
      makeItem({ id: 't1', repoPath: '/repos/alpha', state: 'working' }),
      makeItem({ id: 't2', repoPath: '/repos/alpha/', state: 'waiting' }),
      makeItem({ id: 'c1', repoPath: '/repos/beta', state: 'running' }),
    ]
    expect(runningAgentCounts(mixed)).toEqual({
      total: 3,
      working: 2,
      waiting: 1,
      attention: 1,
      safeToQuit: false,
      repos: 2,
    })
    expect(runningAgentsSummaryLabel(mixed)).toBe('1 agent needs attention, 2 working')

    const twoAttentionThreeWorking = [
      makeItem({ id: 'a1', state: 'waiting' }),
      makeItem({ id: 'a2', state: 'stopped', attentionReason: 'stopped-unmerged' }),
      makeItem({ id: 'w1', state: 'working' }),
      makeItem({ id: 'w2', state: 'working' }),
      makeItem({ id: 'w3', state: 'running' }),
    ]
    expect(runningAgentsSummaryLabel(twoAttentionThreeWorking)).toBe('2 agents need attention, 3 working')

    const stoppedOnly = [makeItem({ id: 's1', state: 'stopped', attentionReason: 'stopped-unmerged' })]
    expect(runningAgentCounts(stoppedOnly)).toEqual({
      total: 0,
      working: 0,
      waiting: 0,
      attention: 1,
      safeToQuit: true,
      repos: 1,
    })
    expect(runningAgentsSummaryLabel(stoppedOnly)).toBe('1 agent needs attention — safe to quit')
    expect(
      runningAgentsSummaryLabel([
        ...stoppedOnly,
        makeItem({ id: 'r1', state: 'ready', attentionReason: 'unpushed' }),
      ]),
    ).toBe('2 agents need attention — safe to quit')

    const waitingOnly = [makeItem({ id: 'wt1', state: 'waiting' })]
    expect(runningAgentCounts(waitingOnly).safeToQuit).toBe(false)
    expect(runningAgentsSummaryLabel(waitingOnly)).toBe('1 agent needs attention')
    expect(runningAgentsSummaryLabel([...waitingOnly, makeItem({ id: 'wt2', state: 'waiting' })])).toBe(
      '2 agents need attention',
    )
  })

  test('isTerminalAgentInspectable and terminalAgentAttentionReason classify waiting, ready, and stopped sessions', () => {
    expect(isTerminalAgentInspectable({ exitCode: null })).toBe(false)
    expect(isTerminalAgentInspectable({ exitCode: 0, agent: { status: { activity: 'done', detail: '', at: 1 } } })).toBe(false)
    expect(isTerminalAgentInspectable({ exitCode: null, agent: {} })).toBe(false)
    expect(isTerminalAgentInspectable({ exitCode: null, agent: { status: { activity: 'working', detail: '', at: 1 } } })).toBe(false)
    expect(isTerminalAgentInspectable({ exitCode: null, agent: { status: { activity: 'waiting', detail: '', at: 1 } } })).toBe(false)
    expect(isTerminalAgentInspectable({ exitCode: null, agent: { status: { activity: 'ended', detail: '', at: 1 } } })).toBe(false)
    expect(isTerminalAgentInspectable({ exitCode: null, agent: { status: { activity: 'ready', detail: '', at: 1 } } })).toBe(true)
    expect(isTerminalAgentInspectable({ exitCode: null, agent: { status: { activity: 'done', detail: '', at: 1 } } })).toBe(true)
    expect(isTerminalAgentInspectable({ exitCode: null, agent: { status: { activity: 'failed', detail: '', at: 1 } } })).toBe(true)
    expect(
      isTerminalAgentInspectable({
        exitCode: null,
        agent: { startupState: 'unverified', status: { activity: 'ready', detail: '', at: 1 } },
      }),
    ).toBe(false)

    const clean = { trackedChanged: 0, untrackedChanged: 0, unpushed: 0, mergedIntoDefault: true }
    const waitingTab = { exitCode: null, agent: { status: { activity: 'waiting' as const, detail: '', at: 1 } } }
    const readyTab = { exitCode: null, agent: { status: { activity: 'ready' as const, detail: '', at: 1 } } }
    const doneTab = { exitCode: null, agent: { status: { activity: 'done' as const, detail: '', at: 1 } } }
    const failedTab = { exitCode: null, agent: { status: { activity: 'failed' as const, detail: '', at: 1 } } }
    const exitedTab = { exitCode: 0, agent: { status: { activity: 'done' as const, detail: '', at: 1 } } }

    // Waiting always needs attention, even without checkout data or alongside another running agent.
    expect(terminalAgentAttentionReason(waitingTab, undefined)).toBe('waiting-approval')
    expect(terminalAgentAttentionReason(waitingTab, clean, { hasRunningAgent: true })).toBe('waiting-approval')

    // Exited/ended/working never trigger attention.
    expect(terminalAgentAttentionReason(exitedTab, { ...clean, trackedChanged: 2 })).toBeNull()
    expect(
      terminalAgentAttentionReason(
        { exitCode: null, agent: { status: { activity: 'ended', detail: '', at: 1 } } },
        { ...clean, trackedChanged: 2 },
      ),
    ).toBeNull()
    expect(
      terminalAgentAttentionReason(
        { exitCode: null, agent: { status: { activity: 'working', detail: '', at: 1 } } },
        { ...clean, trackedChanged: 2 },
      ),
    ).toBeNull()

    // Ready without checkout data or on clean merged checkout does not trigger attention.
    expect(terminalAgentAttentionReason(readyTab, undefined)).toBeNull()
    expect(terminalAgentAttentionReason(readyTab, clean)).toBeNull()
    expect(terminalAgentAttentionReason(readyTab, { ...clean, trackedChanged: 1 })).toBe('ready-unmerged')
    expect(terminalAgentAttentionReason(readyTab, { ...clean, untrackedChanged: 1 })).toBe('ready-unmerged')
    expect(terminalAgentAttentionReason(readyTab, { ...clean, unpushed: 1, mergedIntoDefault: false })).toBe('unpushed')
    expect(terminalAgentAttentionReason(readyTab, { ...clean, mergedIntoDefault: false })).toBe('ready-unmerged')

    // Stopped (`done` / `failed`) on clean merged checkout is settled; dirty/unpushed/unmerged needs attention.
    for (const tab of [doneTab, failedTab]) {
      expect(terminalAgentAttentionReason(tab, undefined)).toBeNull()
      expect(terminalAgentAttentionReason(tab, clean)).toBeNull()
      expect(terminalAgentAttentionReason(tab, { ...clean, trackedChanged: 1 })).toBe('stopped-unmerged')
      expect(terminalAgentAttentionReason(tab, { ...clean, untrackedChanged: 1 })).toBe('stopped-unmerged')
      expect(terminalAgentAttentionReason(tab, { ...clean, unpushed: 2, mergedIntoDefault: false })).toBe('unpushed')
      expect(terminalAgentAttentionReason(tab, { ...clean, mergedIntoDefault: false })).toBe('stopped-unmerged')
      // Suppressed when another agent is actively working in the same checkout.
      expect(terminalAgentAttentionReason(tab, { ...clean, trackedChanged: 1 }, { hasRunningAgent: true })).toBeNull()
      // Merged pull request settles a clean unmerged branch.
      expect(terminalAgentAttentionReason(tab, { ...clean, mergedIntoDefault: false }, { hasMergedPullRequest: true })).toBeNull()
    }

    expect(AGENT_ATTENTION_LABELS).toEqual({
      'waiting-approval': 'Waiting for approval',
      'ready-unmerged': 'Ready — unmerged changes',
      unpushed: 'Unpushed commits',
      'stopped-unmerged': 'Stopped with unmerged work',
    })
  })

  test('partitionGlobalAgents orders attention by urgency and running below, and nextAttentionPulseDelayMs tracks 60s escalation', () => {
    const items = [
      makeItem({ id: 'unpushed', state: 'stopped', attentionReason: 'unpushed', updatedAt: 9000 }),
      makeItem({ id: 'run', state: 'running', updatedAt: 3000 }),
      makeItem({ id: 'stopped', state: 'stopped', attentionReason: 'stopped-unmerged', updatedAt: 8000 }),
      makeItem({ id: 'work', state: 'working', updatedAt: 4000 }),
      makeItem({ id: 'ready', state: 'ready', attentionReason: 'ready-unmerged', updatedAt: 7000 }),
      makeItem({ id: 'wait-old', state: 'waiting', updatedAt: 1000 }),
      makeItem({ id: 'wait-new', state: 'waiting', updatedAt: 5000 }),
    ]
    const { attention, running } = partitionGlobalAgents(items)
    expect(attention.map((item) => item.id)).toEqual(['wait-new', 'wait-old', 'ready', 'stopped', 'unpushed'])
    expect(running.map((item) => item.id)).toEqual(['work', 'run'])
    expect(agentAttentionReason(makeItem({ state: 'waiting' }))).toBe('waiting-approval')
    expect(agentAttentionReason(makeItem({ state: 'working' }))).toBeNull()

    // Non-waiting attention items never trigger the 60s waiting pulse.
    expect(nextAttentionPulseDelayMs([makeItem({ state: 'stopped', attentionReason: 'stopped-unmerged', updatedAt: 100 })], 999_999)).toBeNull()
    // Waiting item without timestamp does not trigger.
    expect(nextAttentionPulseDelayMs([makeItem({ state: 'waiting', updatedAt: 0 })], 999_999)).toBeNull()
    // Earliest waiting timestamp drives delay.
    expect(
      nextAttentionPulseDelayMs(
        [makeItem({ id: 'w1', state: 'waiting', updatedAt: 10_000 }), makeItem({ id: 'w2', state: 'waiting', updatedAt: 25_000 })],
        30_000,
      ),
    ).toBe(ATTENTION_PULSE_DELAY_MS - 20_000)
    expect(
      nextAttentionPulseDelayMs([makeItem({ id: 'w1', state: 'waiting', updatedAt: 10_000 })], 10_000 + ATTENTION_PULSE_DELAY_MS),
    ).toBe(0)
    expect(
      nextAttentionPulseDelayMs([makeItem({ id: 'w1', state: 'waiting', updatedAt: 10_000 })], 90_000),
    ).toBe(0)
  })

  test('sortRunningAgents orders active/running items ahead of waiting items, newest first', () => {
    const sorted = sortRunningAgents([
      makeItem({ id: 'wait-new', state: 'waiting', updatedAt: 5000 }),
      makeItem({ id: 'run-mid', state: 'running', updatedAt: 3000 }),
      makeItem({ id: 'work-old', state: 'working', updatedAt: 1000 }),
      makeItem({ id: 'work-new', state: 'working', updatedAt: 4000 }),
    ])
    expect(sorted.map((item) => item.id)).toEqual(['work-new', 'work-old', 'run-mid', 'wait-new'])
  })

  test('isSameOrSubpath matches exact paths, trailing separators, and nested folders without matching sibling prefixes', () => {
    expect(isSameOrSubpath('/repos/wt-a', '/repos/wt-a')).toBe(true)
    expect(isSameOrSubpath('/repos/wt-a/', '/repos/wt-a')).toBe(true)
    expect(isSameOrSubpath('/repos/wt-a/packages/app', '/repos/wt-a')).toBe(true)
    expect(isSameOrSubpath('/repos/wt-a-2', '/repos/wt-a')).toBe(false)
    expect(isSameOrSubpath('C:\\repos\\wt-a\\sub', 'C:/repos/wt-a/')).toBe(true)
    expect(isSameOrSubpath('C:\\repos\\wt-ab', 'C:/repos/wt-a')).toBe(false)
  })

  test('useRunningChats.clearForCwd removes matching worktree and subpath entries while keeping sibling prefixes', () => {
    const store = useRunningChats.getState()
    store.clear()
    store.observeEvent('/repos/wt-a', 'c1', { type: 'user', text: 'Work in wt-a', at: 100 })
    store.observeEvent('/repos/wt-a/sub', 'c2', { type: 'user', text: 'Work in subpath', at: 200 })
    store.observeEvent('/repos/wt-a-2', 'c3', { type: 'user', text: 'Work in sibling', at: 300 })

    expect(Object.keys(useRunningChats.getState().sessions)).toEqual(['c1', 'c2', 'c3'])
    useRunningChats.getState().clearForCwd('/repos/wt-a/')
    expect(Object.keys(useRunningChats.getState().sessions)).toEqual(['c3'])
    useRunningChats.getState().clear()
  })

  test('navigateToRunningAgent routes CLI agent items through navigateToAgentTerminal and opens chat sessions directly', async () => {
    navigateToAgentTerminalMock.mockClear()
    openChatSessionMock.mockClear()
    activateTabMock.mockClear()

    const cliItem = makeItem({
      id: 'terminal:t-cli',
      state: 'stopped',
      attentionReason: 'stopped-unmerged',
      source: {
        kind: 'agent-terminal',
        repoPath: '/repos/alpha',
        terminalId: 't-cli',
        cwd: '/repos/alpha.worktrees/fix-nav',
        agentId: 'antigravity',
        agentName: 'Antigravity CLI',
      },
    })
    await navigateToRunningAgent(cliItem)
    expect(navigateToAgentTerminalMock).toHaveBeenCalledTimes(1)
    expect(navigateToAgentTerminalMock).toHaveBeenCalledWith(cliItem.source)

    navigateToAgentTerminalMock.mockClear()
    appMockState.tabs = [{ id: 'repo:/repos/alpha', kind: 'repo', repoPath: '/repos/alpha' }]
    appMockState.repoStores = {
      '/repos/alpha': { getState: () => ({ openChatSession: openChatSessionMock }) },
    }
    const chatItem = makeItem({
      id: 'chat:c-1',
      source: { kind: 'agent-chat', repoPath: '/repos/alpha', sessionId: 'c-1' },
    })
    await navigateToRunningAgent(chatItem)
    expect(navigateToAgentTerminalMock).not.toHaveBeenCalled()
    expect(activateTabMock).toHaveBeenCalledWith('repo:/repos/alpha')
    expect(openChatSessionMock).toHaveBeenCalledWith('c-1')
  })
})
