import { describe, expect, test } from 'vitest'
import {
  BotCompletionTracker,
  ChatCompletionTracker,
  DEFAULT_NOTIFICATION_CATEGORY_SETTINGS,
  MAX_NOTIFICATIONS,
  NOTIFICATION_QUIET_WINDOW_MS,
  classifyAgentChatCategory,
  classifyAgentTerminalCategory,
  classifyBotCompletionCategory,
  defaultNotificationCategoryForKind,
  filterNotifications,
  firstNonEmptyLine,
  formatSystemNotificationBody,
  isNotificationCategoryEnabled,
  markAllNotificationsRead,
  markNotificationRead,
  normalizeNotificationCategorySettings,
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

  test('classifies bot, CLI terminal, and Agent Chat notifications strictly from provenance metadata', () => {
    // Bot completions: user & legacy undefined -> user-initiated
    expect(classifyBotCompletionCategory(undefined, false)).toBe('user-initiated')
    expect(classifyBotCompletionCategory({ kind: 'user' }, false)).toBe('user-initiated')

    // Manual routine run -> user-initiated on success, system-warning-error on failure
    expect(
      classifyBotCompletionCategory(
        { kind: 'system', source: 'routine', routineId: 'r1', triggerKind: 'manual' },
        false,
      ),
    ).toBe('user-initiated')
    expect(
      classifyBotCompletionCategory(
        { kind: 'system', source: 'routine', routineId: 'r1', triggerKind: 'manual' },
        true,
      ),
    ).toBe('system-warning-error')

    // Scheduled, retry, catch-up, and omitted triggerKind routines -> routine-success on success
    expect(
      classifyBotCompletionCategory(
        { kind: 'system', source: 'routine', routineId: 'r1', triggerKind: 'scheduled' },
        false,
      ),
    ).toBe('routine-success')
    expect(
      classifyBotCompletionCategory(
        { kind: 'system', source: 'routine', routineId: 'r1', triggerKind: 'retry' },
        false,
      ),
    ).toBe('routine-success')
    expect(
      classifyBotCompletionCategory(
        { kind: 'system', source: 'routine', routineId: 'r1', triggerKind: 'catch-up' },
        false,
      ),
    ).toBe('routine-success')
    expect(
      classifyBotCompletionCategory({ kind: 'system', source: 'routine', routineId: 'r1' }, false),
    ).toBe('routine-success')
    expect(
      classifyBotCompletionCategory(
        { kind: 'system', source: 'routine', routineId: 'r1', triggerKind: 'scheduled' },
        true,
      ),
    ).toBe('system-warning-error')

    // Direct bot-to-bot (request & reply) and channel-origin (including #215 replies) -> automated-completion
    expect(
      classifyBotCompletionCategory({ kind: 'bot', botId: 'bot-a', directKind: 'request' }, false),
    ).toBe('automated-completion')
    expect(
      classifyBotCompletionCategory({ kind: 'bot', botId: 'bot-a', directKind: 'reply' }, false),
    ).toBe('automated-completion')
    expect(
      classifyBotCompletionCategory(
        { kind: 'bot', botId: 'bot-a', teamId: 'tm-1', teamSeq: 4, replyToSeq: 2 },
        false,
      ),
    ).toBe('automated-completion')
    expect(classifyBotCompletionCategory({ kind: 'bot', botId: 'bot-a' }, true)).toBe('system-warning-error')

    // Non-routine system wakes -> automated-completion on success, system-warning-error on failure
    for (const source of ['team-settle', 'channel-settle', 'background-job', 'cli-agent-watch', 'unknown-wake', undefined]) {
      expect(classifyBotCompletionCategory({ kind: 'system', ...(source ? { source } : {}) }, false)).toBe(
        'automated-completion',
      )
      expect(classifyBotCompletionCategory({ kind: 'system', ...(source ? { source } : {}) }, true)).toBe(
        'system-warning-error',
      )
    }

    // CLI agent terminal completions
    expect(classifyAgentTerminalCategory(undefined, false)).toBe('user-initiated')
    expect(classifyAgentTerminalCategory('user', false)).toBe('user-initiated')
    expect(classifyAgentTerminalCategory('bot', false)).toBe('automated-completion')
    expect(classifyAgentTerminalCategory('user', true)).toBe('system-warning-error')
    expect(classifyAgentTerminalCategory('bot', true)).toBe('system-warning-error')

    // Built-in Agent Chat completions
    expect(classifyAgentChatCategory(false)).toBe('user-initiated')
    expect(classifyAgentChatCategory(true)).toBe('system-warning-error')

    // Defensive fallback by NotificationKind
    expect(defaultNotificationCategoryForKind('database', false)).toBe('system-warning-error')
    expect(defaultNotificationCategoryForKind('database', true)).toBe('system-warning-error')
    expect(defaultNotificationCategoryForKind('bot-notification', false)).toBe('bot-notification')
    expect(defaultNotificationCategoryForKind('agent-complete', false)).toBe('user-initiated')
    expect(defaultNotificationCategoryForKind('agent-complete', true)).toBe('system-warning-error')
  })

  test('normalizes notificationCategorySettings field-by-field and always enables system-warning-error', () => {
    expect(DEFAULT_NOTIFICATION_CATEGORY_SETTINGS).toEqual({
      userInitiated: true,
      botNotifications: true,
      cardReminders: true,
      routineSuccess: false,
      automatedCompletions: false,
    })

    expect(normalizeNotificationCategorySettings(undefined)).toEqual(DEFAULT_NOTIFICATION_CATEGORY_SETTINGS)
    expect(normalizeNotificationCategorySettings(null)).toEqual(DEFAULT_NOTIFICATION_CATEGORY_SETTINGS)
    expect(normalizeNotificationCategorySettings(['bad'])).toEqual(DEFAULT_NOTIFICATION_CATEGORY_SETTINGS)
    expect(
      normalizeNotificationCategorySettings({
        userInitiated: false,
        botNotifications: 'yes',
        routineSuccess: true,
        automatedCompletions: 1,
      }),
    ).toEqual({
      userInitiated: false,
      botNotifications: true,
      cardReminders: true,
      routineSuccess: true,
      automatedCompletions: false,
    })

    // Default eligibility
    expect(isNotificationCategoryEnabled('user-initiated')).toBe(true)
    expect(isNotificationCategoryEnabled('bot-notification')).toBe(true)
    expect(isNotificationCategoryEnabled('team-card-reminder')).toBe(true)
    expect(isNotificationCategoryEnabled('system-warning-error')).toBe(true)
    expect(isNotificationCategoryEnabled('routine-success')).toBe(false)
    expect(isNotificationCategoryEnabled('automated-completion')).toBe(false)

    // System warnings/errors stay enabled even when every toggle is false.
    const allOff = {
      userInitiated: false,
      botNotifications: false,
      cardReminders: false,
      routineSuccess: false,
      automatedCompletions: false,
    }
    expect(isNotificationCategoryEnabled('system-warning-error', allOff)).toBe(true)
    expect(isNotificationCategoryEnabled('user-initiated', allOff)).toBe(false)
    expect(isNotificationCategoryEnabled('bot-notification', allOff)).toBe(false)
    expect(isNotificationCategoryEnabled('team-card-reminder', allOff)).toBe(false)
    expect(isNotificationCategoryEnabled('routine-success', allOff)).toBe(false)
    expect(isNotificationCategoryEnabled('automated-completion', allOff)).toBe(false)
  })

  test('BotCompletionTracker suppresses redundant Response ready settle after notify_user with no assistant text', () => {
    const tracker = new BotCompletionTracker()
    expect(tracker.observe('bot-1', { type: 'user', text: 'Check deploys', origin: { kind: 'user' } })).toBeNull()
    expect(
      tracker.observe('bot-1', {
        type: 'notification',
        notificationId: 'notif-1',
        botId: 'bot-1',
        message: 'All green',
      }),
    ).toBeNull()
    expect(tracker.observe('bot-1', { type: 'settled', aborted: false })).toBeNull()
  })
})
