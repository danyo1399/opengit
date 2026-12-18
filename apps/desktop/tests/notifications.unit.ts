import { describe, expect, test } from 'vitest'
import {
  ChatCompletionTracker,
  MAX_NOTIFICATIONS,
  NOTIFICATION_QUIET_WINDOW_MS,
  filterNotifications,
  firstNonEmptyLine,
  formatSystemNotificationBody,
  markAllNotificationsRead,
  markNotificationRead,
  prependNotification,
  shouldNotifyAgentExit,
  shouldNotifyAgentStatus,
  shouldSuppressSystemNotification,
  unreadNotificationCount,
  type AppNotification,
} from '../src/shared/notifications'

function makeNotification(overrides: Partial<AppNotification> = {}): AppNotification {
  return {
    id: 'n-1',
    kind: 'agent-complete',
    title: 'Claude Code completed',
    body: 'Finished task',
    context: 'demo-repo',
    source: {
      kind: 'agent-terminal',
      repoPath: '/repos/demo',
      terminalId: 'term-1',
      cwd: '/repos/demo',
      agentName: 'Claude Code',
    },
    createdAt: 1000,
    read: false,
    ...overrides,
  }
}

describe('notifications helpers', () => {
  test('filterNotifications hides read items by default and shows all when showAll is true', () => {
    const unread = makeNotification({ id: 'u1', read: false })
    const read = makeNotification({ id: 'r1', read: true })
    const items = [unread, read]

    expect(filterNotifications(items, false)).toEqual([unread])
    expect(filterNotifications(items, true)).toEqual([unread, read])
    expect(unreadNotificationCount(items)).toBe(1)
  })

  test('markNotificationRead and markAllNotificationsRead only update targeted read flags', () => {
    const first = makeNotification({ id: 'n1', read: false })
    const second = makeNotification({ id: 'n2', read: false })
    const afterOne = markNotificationRead([first, second], 'n1')

    expect(afterOne.map((n) => [n.id, n.read])).toEqual([
      ['n1', true],
      ['n2', false],
    ])
    expect(unreadNotificationCount(afterOne)).toBe(1)

    const afterAll = markAllNotificationsRead(afterOne)
    expect(afterAll.every((n) => n.read)).toBe(true)
    expect(unreadNotificationCount(afterAll)).toBe(0)
  })

  test('prependNotification prepends newest first and caps length', () => {
    let list: AppNotification[] = []
    for (let i = 0; i < MAX_NOTIFICATIONS + 5; i++) {
      list = prependNotification(list, makeNotification({ id: `n-${i}` }))
    }
    expect(list).toHaveLength(MAX_NOTIFICATIONS)
    expect(list[0].id).toBe(`n-${MAX_NOTIFICATIONS + 4}`)
  })

  test('firstNonEmptyLine trims, skips blank lines, and truncates long lines', () => {
    expect(firstNonEmptyLine('\n\n   First useful line  \nSecond line')).toBe('First useful line')
    expect(firstNonEmptyLine('   \n  ')).toBe('')
    const truncated = firstNonEmptyLine('a'.repeat(50), 10)
    expect(truncated).toBe('aaaaaaaaa…')
    expect(truncated.length).toBe(10)
  })

  test('formatSystemNotificationBody combines context and body cleanly', () => {
    expect(formatSystemNotificationBody({ context: 'repo · main-1', body: 'Tests passed' })).toBe('repo · main-1: Tests passed')
    expect(formatSystemNotificationBody({ context: undefined, body: 'Tests passed' })).toBe('Tests passed')
    expect(formatSystemNotificationBody({ context: 'repo', body: '' })).toBe('repo')
  })

  test('shouldNotifyAgentStatus fires only on transitions to done or failed', () => {
    const done = { activity: 'done' as const, detail: 'Done', at: 1 }
    const failed = { activity: 'failed' as const, detail: 'Error', at: 2 }

    expect(shouldNotifyAgentStatus(undefined, done)).toBe(true)
    expect(shouldNotifyAgentStatus('working', done)).toBe(true)
    expect(shouldNotifyAgentStatus('waiting', failed)).toBe(true)

    // Deduplicate repeated terminal state reports
    expect(shouldNotifyAgentStatus('done', done)).toBe(false)
    expect(shouldNotifyAgentStatus('failed', failed)).toBe(false)

    // Re-notify after starting another turn
    expect(shouldNotifyAgentStatus('working', done)).toBe(true)

    // Non-completion states do not notify
    expect(shouldNotifyAgentStatus(undefined, { activity: 'ready', detail: 'Ready', at: 1 })).toBe(false)
    expect(shouldNotifyAgentStatus('ready', { activity: 'working', detail: 'Working', at: 2 })).toBe(false)
    expect(shouldNotifyAgentStatus('working', { activity: 'waiting', detail: 'Waiting', at: 3 })).toBe(false)
    expect(shouldNotifyAgentStatus('done', { activity: 'ended', detail: 'Ended', at: 4 })).toBe(false)
  })

  test('shouldNotifyAgentExit covers unhooked and mid-task exits without duplicating hooked completions', () => {
    expect(shouldNotifyAgentExit(false, undefined)).toBe(false)
    expect(shouldNotifyAgentExit(true, undefined)).toBe(true)
    expect(shouldNotifyAgentExit(true, 'working')).toBe(true)
    expect(shouldNotifyAgentExit(true, 'waiting')).toBe(true)
    expect(shouldNotifyAgentExit(true, 'done')).toBe(false)
    expect(shouldNotifyAgentExit(true, 'failed')).toBe(false)
    expect(shouldNotifyAgentExit(true, 'ended')).toBe(false)
    expect(shouldNotifyAgentExit(true, 'ready')).toBe(false)
  })

  test('ChatCompletionTracker emits completion on settled, uses final message after tool calls, and suppresses aborted runs', () => {
    const tracker = new ChatCompletionTracker()
    const cwd = '/repos/demo'

    // Settled without a preceding user turn produces nothing
    expect(tracker.observe(cwd, { type: 'settled', aborted: false })).toBeNull()

    // Multi-message tool flow: intermediate message followed by final assistant text
    expect(tracker.observe(cwd, { type: 'user', text: 'Run checks' })).toBeNull()
    expect(tracker.observe(cwd, { type: 'text', delta: 'Let me check.' })).toBeNull()
    expect(tracker.observe(cwd, { type: 'message_end' })).toBeNull()
    expect(tracker.observe(cwd, { type: 'tool_start', id: 't1', name: 'bash', summary: 'pnpm test' })).toBeNull()
    expect(tracker.observe(cwd, { type: 'tool_end', id: 't1', isError: false, output: 'ok' })).toBeNull()
    expect(tracker.observe(cwd, { type: 'text', delta: 'All 12 tests passed.\nMore details here.' })).toBeNull()
    expect(tracker.observe(cwd, { type: 'message_end' })).toBeNull()
    expect(tracker.observe(cwd, { type: 'settled', aborted: false })).toEqual({
      title: 'Agent chat completed',
      body: 'All 12 tests passed.',
      failed: false,
    })

    // Failure with no text uses error message
    expect(tracker.observe(cwd, { type: 'user', text: 'Fail please' })).toBeNull()
    expect(tracker.observe(cwd, { type: 'message_end', error: 'API key rejected' })).toBeNull()
    expect(tracker.observe(cwd, { type: 'settled', aborted: false })).toEqual({
      title: 'Agent chat failed',
      body: 'API key rejected',
      failed: true,
    })

    // Aborted run is suppressed
    expect(tracker.observe(cwd, { type: 'user', text: 'Stop me' })).toBeNull()
    expect(tracker.observe(cwd, { type: 'text', delta: 'Partial' })).toBeNull()
    expect(tracker.observe(cwd, { type: 'settled', aborted: true })).toBeNull()
  })

  test('shouldSuppressSystemNotification suppresses recent interaction or visible source, notifies on lapse or failure', () => {
    expect(NOTIFICATION_QUIET_WINDOW_MS).toBe(60_000)

    const base = 100_000

    // No prior interaction and not visible -> notify
    expect(shouldSuppressSystemNotification({ now: base, visible: false, failed: false })).toBe(false)

    // Recent interaction within quiet window -> suppress (strictly less than 60s)
    expect(
      shouldSuppressSystemNotification({
        lastInteractionAt: base,
        now: base + NOTIFICATION_QUIET_WINDOW_MS - 1,
        visible: false,
        failed: false,
      }),
    ).toBe(true)

    // Exactly at or past the quiet window -> notify on the very next settle
    expect(
      shouldSuppressSystemNotification({
        lastInteractionAt: base,
        now: base + NOTIFICATION_QUIET_WINDOW_MS,
        visible: false,
        failed: false,
      }),
    ).toBe(false)
    expect(
      shouldSuppressSystemNotification({
        lastInteractionAt: base,
        now: base + NOTIFICATION_QUIET_WINDOW_MS + 5_000,
        visible: false,
        failed: false,
      }),
    ).toBe(false)

    // Currently visible -> suppress even when last interaction is absent or long ago
    expect(shouldSuppressSystemNotification({ now: base, visible: true, failed: false })).toBe(true)
    expect(
      shouldSuppressSystemNotification({
        lastInteractionAt: base,
        now: base + NOTIFICATION_QUIET_WINDOW_MS * 10,
        visible: true,
        failed: false,
      }),
    ).toBe(true)

    // Failures always notify, even when visible and recently interacted with
    expect(
      shouldSuppressSystemNotification({
        lastInteractionAt: base,
        now: base + 100,
        visible: true,
        failed: true,
      }),
    ).toBe(false)
    expect(
      shouldSuppressSystemNotification({
        lastInteractionAt: base,
        now: base + 100,
        visible: false,
        failed: true,
      }),
    ).toBe(false)
  })
})
