import { describe, expect, test, vi } from 'vitest'
import { isSameOrSubpath } from '../src/renderer/src/util/paths'
import {
  chatRunningDetailFromEvent,
  isTerminalAgentRunning,
  runningAgentBadgeText,
  runningAgentCounts,
  runningAgentsSummaryLabel,
  sortRunningAgents,
  terminalAgentRunningDetail,
  terminalAgentRunningState,
  terminalAgentRunningTitle,
  type RunningAgentItem,
} from '../src/shared/runningAgents'

vi.mock('@renderer/api/client', () => ({ api: {}, errorMessage: (error: Error) => error.message }))
vi.mock('@renderer/state/appStore', () => ({ useApp: { getState: () => ({ repoStores: {}, tabs: [], workspaces: [] }) } }))
vi.mock('@renderer/state/actions/terminal', () => ({ focusAgentTerminal: vi.fn() }))
vi.mock('@renderer/state/notificationsStore', () => ({ repoContextLabel: (p: string) => p }))
vi.mock('@renderer/state/uiStore', () => ({ toast: vi.fn() }))

const { useRunningChats } = await import('../src/renderer/src/state/runningAgentsStore')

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
  })

  test('terminalAgentRunningState and terminalAgentRunningDetail format hookless, working, and waiting states', () => {
    expect(terminalAgentRunningState(undefined)).toBe('running')
    expect(terminalAgentRunningState({ activity: 'working', detail: 'Bash: pnpm test', at: 1 })).toBe('working')
    expect(terminalAgentRunningState({ activity: 'waiting', detail: 'Needs approval', at: 1 })).toBe('waiting')

    expect(terminalAgentRunningDetail(undefined, 'Fix login bug\nMore details')).toBe('Fix login bug')
    expect(terminalAgentRunningDetail(undefined, '')).toBe('Running')
    expect(terminalAgentRunningDetail({ activity: 'working', detail: '  Write foo.ts\nsecond line', at: 1 })).toBe('Write foo.ts')
    expect(terminalAgentRunningDetail({ activity: 'waiting', detail: '', at: 1 })).toBe('Waiting for input')
    expect(terminalAgentRunningDetail({ activity: 'working', detail: '', at: 1 })).toBe('Working')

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
    expect(chatRunningDetailFromEvent({ type: 'approval_done', requestId: 'r1', allowed: true })).toEqual({
      detail: 'Running tool…',
      waitingApproval: false,
    })
    expect(chatRunningDetailFromEvent({ type: 'text', delta: 'Hello' })).toEqual({ detail: 'Responding…', waitingApproval: false })
    expect(chatRunningDetailFromEvent({ type: 'message_end' })).toBeNull()
  })

  test('runningAgentCounts, runningAgentsSummaryLabel, and runningAgentBadgeText summarize global visibility', () => {
    expect(runningAgentCounts([])).toEqual({ total: 0, working: 0, waiting: 0, repos: 0 })
    expect(runningAgentsSummaryLabel([])).toBe('No agents running — safe to quit')
    expect(runningAgentBadgeText(0)).toBe('0')
    expect(runningAgentBadgeText(7)).toBe('7')
    expect(runningAgentBadgeText(120)).toBe('99+')

    const items = [
      makeItem({ id: 't1', repoPath: '/repos/alpha', state: 'working' }),
      makeItem({ id: 't2', repoPath: '/repos/alpha/', state: 'waiting' }),
      makeItem({ id: 'c1', repoPath: '/repos/beta', state: 'running' }),
    ]
    expect(runningAgentCounts(items)).toEqual({ total: 3, working: 2, waiting: 1, repos: 2 })
    expect(runningAgentsSummaryLabel(items)).toBe('3 agents running across 2 repositories')
    expect(runningAgentsSummaryLabel([items[0]])).toBe('1 agent running across 1 repository')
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
})
