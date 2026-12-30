import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyAgentChatEvent,
  EMPTY_TRANSCRIPT,
  toolInput,
  toolSummary,
  visibleBotTranscriptItems,
  type AgentChatEvent,
  type AgentModelInfo,
  type AgentTranscriptItem,
} from '../src/shared/agentChat'
import {
  BOT_NOTIFICATION_MESSAGE_MAX_CHARS,
  BOT_NOTIFICATION_TITLE_MAX_CHARS,
  formatBotNotificationPreview,
  parseBotNotificationMeta,
  validateBotUserNotificationInput,
} from '../src/shared/bots'
import {
  REMOTE_WEB_CSRF_HEADER,
  sanitizeChatEventForWeb,
  sanitizeTranscriptForWeb,
  sanitizeTranscriptPageForWeb,
} from '../src/shared/remoteWeb'
import { projectBotTranscriptIncremental } from '../src/shared/transcriptProjection'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend, CreateChatSessionOptions } from '../src/main/aiBackend'
import { formatPushOutcomeSummary, registerCommunicationBotTools } from '../src/main/botCommunication'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { BotToolRegistry, defaultBotProfileIdentity, type BotToolAuditInput } from '../src/main/botToolRegistry'
import { createEventBus } from '../src/main/events'
import { createRemoteWebServer } from '../src/main/remoteWebServer'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined)
  }
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'test',
  id: 'fake-1',
  name: 'Fake 1',
  images: false,
}

function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix)).then((dir) => {
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
    return dir
  })
}

function createFakeAiBackend(
  onPrompt: (ctx: {
    text: string
    sessionFile: string
    customTools: Map<string, NonNullable<CreateChatSessionOptions['customTools']>[number]>
    emit: (event: AgentChatSessionEvent) => void
    appendJsonl: (entry: Record<string, unknown>) => Promise<void>
  }) => Promise<void>,
): AiBackend {
  return {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [TEST_MODEL]
    },
    async listChatModels() {
      return [TEST_MODEL]
    },
    async resolveModel() {
      return TEST_MODEL
    },
    async complete() {
      return { text: '', model: TEST_MODEL }
    },
    async runReadOnlyTask() {
      return { text: '', model: TEST_MODEL }
    },
    async syncSettings() {},
    shutdown() {},
    async createChatSession(opts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      let listener: ((event: AgentChatSessionEvent) => void) | null = null
      let model: AgentModelInfo | null = TEST_MODEL
      let streaming = false
      const sessionFile = opts.sessionFile ?? path.join(opts.cwd, 'chat-history.jsonl')
      const customTools = new Map((opts.customTools ?? []).map((t) => [t.name, t]))

      const appendJsonl = async (entry: Record<string, unknown>) => {
        await fs.mkdir(path.dirname(sessionFile), { recursive: true })
        await fs.appendFile(sessionFile, `${JSON.stringify(entry)}\n`, 'utf8')
      }

      return {
        get model() {
          return model
        },
        reasoningEffort: 'off',
        get isStreaming() {
          return streaming
        },
        sessionFile,
        subscribe(fn) {
          listener = fn
          return () => {
            if (listener === fn) listener = null
          }
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        async prompt(text) {
          streaming = true
          try {
            await onPrompt({
              text,
              sessionFile,
              customTools,
              emit: (event) => listener?.(event),
              appendJsonl,
            })
          } finally {
            streaming = false
          }
        },
        async steer() {},
        async abort() {},
        async compact() {
          return { summary: '', tokensBefore: 0 }
        },
        async setModel() {
          return TEST_MODEL
        },
        async syncModel() {},
        dispose() {},
      }
    },
  }
}

describe('notify_user validation, formatting, and transcript helpers', () => {
  it('validates title and message bounds, trims whitespace, and rejects control anomalies', () => {
    const ok = validateBotUserNotificationInput({
      title: '  Deploy\nReady \t ',
      message: '  Line 1\r\nLine 2\tindented  ',
    })
    expect(ok).toEqual({
      ok: true,
      title: 'Deploy Ready',
      message: 'Line 1\nLine 2\tindented',
      push: true,
    })

    const noTitle = validateBotUserNotificationInput({ title: '   ', message: 'Hello user' })
    expect(noTitle).toEqual({ ok: true, message: 'Hello user', push: true })

    const quiet = validateBotUserNotificationInput({ message: 'Quiet update', push: false })
    expect(quiet).toEqual({ ok: true, message: 'Quiet update', push: false })

    const invalidPush = validateBotUserNotificationInput({ message: 'Hello', push: 'yes' })
    expect(invalidPush.ok).toBe(false)

    expect(validateBotUserNotificationInput({ message: '   ' })).toMatchObject({ ok: false })
    expect(validateBotUserNotificationInput({ message: 123 })).toMatchObject({ ok: false })
    expect(validateBotUserNotificationInput({ title: 42, message: 'ok' })).toMatchObject({ ok: false })

    // Exact bounds succeed; +1 fails with actionable message.
    const maxTitle = 'T'.repeat(BOT_NOTIFICATION_TITLE_MAX_CHARS)
    const maxMessage = 'M'.repeat(BOT_NOTIFICATION_MESSAGE_MAX_CHARS)
    expect(validateBotUserNotificationInput({ title: maxTitle, message: maxMessage })).toEqual({
      ok: true,
      title: maxTitle,
      message: maxMessage,
      push: true,
    })
    expect(validateBotUserNotificationInput({ title: `${maxTitle}x`, message: 'ok' })).toEqual({
      ok: false,
      error: expect.stringContaining(`${BOT_NOTIFICATION_TITLE_MAX_CHARS}`),
    })
    expect(validateBotUserNotificationInput({ message: `${maxMessage}x` })).toEqual({
      ok: false,
      error: expect.stringContaining(`${BOT_NOTIFICATION_MESSAGE_MAX_CHARS}`),
    })

    // Control characters and bidi overrides are rejected.
    for (const bad of ['bad\u0000nul', 'bell\u0007char', 'esc\u001b[31m', 'del\u007f', 'rtl\u202eoverride', 'iso\u2066x']) {
      expect(validateBotUserNotificationInput({ message: bad })).toMatchObject({ ok: false })
      expect(validateBotUserNotificationInput({ title: bad, message: 'ok' })).toMatchObject({ ok: false })
    }
  })

  it('formats previews, tool summaries, reducer updates, and simplified-view projections cleanly', () => {
    expect(formatBotNotificationPreview('Build Done', 'All 42 tests passed.')).toBe('Build Done: All 42 tests passed.')
    expect(formatBotNotificationPreview(undefined, 'Heads up!')).toBe('Heads up!')
    expect(toolSummary('notify_user', { title: 'Alert', message: 'Check logs' })).toBe('Alert: Check logs')
    expect(toolInput('notify_user', { title: 'Alert', message: 'Line 1\nLine 2' }, 'Alert: Line 1 Line 2')).toBe(
      'Alert\n\nLine 1\nLine 2',
    )

    // Reducer appends notification without changing busy or queued state.
    const next = applyAgentChatEvent(EMPTY_TRANSCRIPT, {
      type: 'notification',
      notificationId: 'notif_abc',
      botId: 'bot-1',
      botName: 'Watcher',
      title: 'Alert',
      message: 'Disk 90% full',
      messageId: '7',
      meta: { source: 'notify_user' },
      timestamp: 1_700_000_000_000,
    })
    expect(next.busy).toBe(false)
    expect(next.queued).toBeUndefined()
    expect(next.items).toEqual([
      {
        kind: 'notification',
        notificationId: 'notif_abc',
        id: '7',
        botId: 'bot-1',
        botName: 'Watcher',
        title: 'Alert',
        message: 'Disk 90% full',
        at: 1_700_000_000_000,
        meta: { source: 'notify_user' },
      },
    ])

    // Always visible in simplified view (`showThinkingAndTools === false`) and never counted as hidden.
    const items: AgentTranscriptItem[] = [
      { kind: 'tool', id: 'tc-1', name: 'notify_user', summary: 'Alert', status: 'done', output: 'ok' },
      next.items[0],
    ]
    const simple = visibleBotTranscriptItems(items, false)
    expect(simple.entries.map((e) => e.item.kind)).toEqual(['notification'])
    expect(simple.hiddenCount).toBe(1) // Only the tool chip is hidden, not the notification card.

    const incremental = projectBotTranscriptIncremental(null, items, false)
    expect(incremental.entries.map((e) => e.item.kind)).toEqual(['notification'])
    expect(incremental.hiddenCount).toBe(1)
    expect(incremental.visibleIndexByMessageId.get('7')).toBe(0)
    expect(incremental.itemById.get('7')?.kind).toBe('notification')
  })
})

describe('notify_user tool registration, policy, and audit logging', () => {
  it('registers with required metadata, exempts bot-to-bot limits, blocks workflows, and audits redacted previews', async () => {
    const registry = new BotToolRegistry()
    const notifyUser = vi.fn(async (input: { botId: string; title?: string; message: string }) => ({
      ok: true as const,
      notificationId: 'notif_1234abcd',
      botId: input.botId,
      botName: 'Release Bot',
      messageId: '42',
      at: 1_700_000_000_000,
    }))
    registerCommunicationBotTools(registry, {
      dispatchMessage: async () => ({ ok: false, code: 'not_found', reason: 'not found' }),
      notifyUser,
    })

    const entry = registry.get('notify_user')
    expect(entry).toBeDefined()
    expect(entry?.kind).toBe('custom')
    if (entry?.kind === 'custom') {
      expect(entry.category).toBe('communication')
      expect(entry.scope).toBe('bot')
      expect(entry.approval).toBe('none')
      expect(entry.readOnlySafe).toBe(false)
      expect(entry.mutating).toBe(true)
      expect(entry.botEligible).toBe(true)
      expect(entry.workflowEligible).toBe(false)
      expect(entry.tool.promptSnippet).toMatch(/user/i)
      expect(entry.tool.promptSnippet).toMatch(/not.*bot/i)
      expect(entry.tool.description).toMatch(/message_bot/)
    }

    // Policy allows notify_user without prompting even when bot-to-bot depth/budget limits are exhausted.
    expect(
      registry.evaluatePolicy('notify_user', { message: 'Done' }, {
        botId: 'bot-a',
        communicationLimits: { depth: 5, maxDepth: 5, budgetRemaining: 0 },
      }),
    ).toMatchObject({ decision: 'allow', category: 'communication', mutating: true })
    expect(
      registry.evaluatePolicy('message_bot', { botId: 'bot-b', text: 'hi' }, {
        botId: 'bot-a',
        communicationLimits: { depth: 5, maxDepth: 5, budgetRemaining: 0 },
      }),
    ).toMatchObject({ decision: 'block', category: 'communication' })

    // Workflows cannot execute notify_user.
    const wfResult = await registry.executeCatalogTool(
      'notify_user',
      { message: 'from workflow' },
      {
        actor: {
          kind: 'workflow',
          workflowId: 'wf-1',
          runId: 'run-1',
          authorKind: 'user',
        },
        botId: 'bot-a',
        profileIdentity: defaultBotProfileIdentity(),
      },
    )
    expect(wfResult.isError).toBe(true)
    expect(wfResult.text).toMatch(/not available in workflows/i)

    // Execution audits with bot attribution, notificationId, and secret redaction.
    const audits: BotToolAuditInput[] = []
    const res = await registry.executeTool(
      'notify_user',
      { title: 'Token check', message: 'Used ghp_0123456789abcdef0123456789abcdef012345 in deploy' },
      {
        botId: 'bot-rel',
        botName: 'Release Bot',
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
      { recordAudit: (entry) => audits.push(entry) },
    )
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('notif_1234abcd')
    expect(res.text).toContain('#42')
    expect(res.details).toMatchObject({
      notified: true,
      notificationId: 'notif_1234abcd',
      messageId: '42',
      botId: 'bot-rel',
      botName: 'Release Bot',
      chatRef: { botId: 'bot-rel', messageId: '42' },
    })
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      botId: 'bot-rel',
      botName: 'Release Bot',
      toolName: 'notify_user',
      category: 'communication',
      ok: true,
    })
    expect(audits[0].detail).toContain('notif_1234abcd')
    expect(audits[0].detail).not.toContain('ghp_0123456789')

    // Validation failures are audited as ok: false and never call notifyUser.
    notifyUser.mockClear()
    const badRes = await registry.executeTool(
      'notify_user',
      { message: '   ' },
      {
        botId: 'bot-rel',
        botName: 'Release Bot',
        profileIdentity: defaultBotProfileIdentity(),
        emit: () => undefined,
      },
      { recordAudit: (entry) => audits.push(entry) },
    )
    expect(badRes.isError).toBe(true)
    expect(notifyUser).not.toHaveBeenCalled()
    expect(audits).toHaveLength(2)
    expect(audits[1].ok).toBe(false)
  })
})

describe('bots.sqlite persistence, search, pagination, and Pi session isolation', () => {
  it('persists, hydrates, paginates, searches, reads, and blocks pinning of notification rows', async () => {
    const dir = await makeTempDir('opengit-notify-db-')
    const dbPath = path.join(dir, 'bots.sqlite')
    let db = openBotsDb(dbPath)
    const now = 1_700_000_000_000
    db.insertBot({
      id: 'bot-1',
      name: 'Ops Bot',
      createdAt: now,
      updatedAt: now,
      about: 'Monitors deploys',
      model: null,
      reasoningEffort: null,
      settings: { showThinkingAndTools: false },
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    const msgId = db.insertMessage(
      'bot-1',
      {
        kind: 'notification',
        notificationId: 'notif_persisted_1',
        botId: 'bot-1',
        botName: 'Ops Bot',
        title: 'Release v2.1 live',
        message: 'Production rollout **succeeded** with zero errors.',
        at: now + 10,
        meta: { source: 'notify_user' },
      },
      now + 10,
    )
    expect(msgId).toBeGreaterThan(0)

    // Reopen database from disk to verify persistence across restarts.
    db.close()
    db = openBotsDb(dbPath)
    cleanups.push(async () => db.close())

    const hydrated = db.hydrateTranscriptPage('bot-1')
    expect(hydrated.transcript.items).toEqual([
      {
        kind: 'notification',
        notificationId: 'notif_persisted_1',
        id: String(msgId),
        botId: 'bot-1',
        botName: 'Ops Bot',
        title: 'Release v2.1 live',
        message: 'Production rollout **succeeded** with zero errors.',
        at: now + 10,
        meta: { source: 'notify_user' },
      },
    ])

    // FTS5 search + kind/kinds filter + around hydration + readMessage all work cleanly.
    const hits = db.searchMessages('bot-1', { query: 'rollout', kinds: ['text', 'notification'] })
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ id: msgId, role: 'assistant', kind: 'notification' })

    const filterOnly = db.searchMessages('bot-1', { kind: 'notification' })
    expect(filterOnly).toHaveLength(1)
    expect(filterOnly[0].excerpt).toContain('Release v2.1 live')

    const around = db.hydrateTranscriptAround('bot-1', msgId)
    expect(around?.transcript.items).toHaveLength(1)

    const readable = db.readMessage('bot-1', msgId)
    expect(readable).toMatchObject({
      id: msgId,
      role: 'assistant',
      kind: 'notification',
      notification: {
        notificationId: 'notif_persisted_1',
        title: 'Release v2.1 live',
        message: 'Production rollout **succeeded** with zero errors.',
      },
    })

    // Pinning a notification row fails cleanly without crashing.
    expect(() => db.pinMessage('bot-1', msgId, { kind: 'user' })).toThrow(/only user and assistant text messages/i)
  })

  it('delivers durable notifications during bot & sub-bot runs without appending to Pi session history', async () => {
    const dataDir = await makeTempDir('opengit-notify-manager-')
    const events: Array<{ botId: string; event: AgentChatEvent }> = []

    const fakeBackend = createFakeAiBackend(async ({ text, customTools, emit, appendJsonl }) => {
      await appendJsonl({ type: 'message', message: { role: 'user', content: text } })
      if (text.includes('CALL_NOTIFY')) {
        const notifyTool = customTools.get('notify_user')
        expect(notifyTool).toBeDefined()
        emit({
          type: 'tool_start',
          id: 'tc-notify-1',
          name: 'notify_user',
          summary: 'Deploy complete: Version 3.0 shipped',
        })
        const result = await notifyTool!.execute({
          title: 'Deploy complete',
          message: 'Version 3.0 shipped cleanly.',
        })
        await appendJsonl({
          type: 'message',
          message: { role: 'toolResult', toolName: 'notify_user', content: result.text },
        })
        emit({
          type: 'tool_end',
          id: 'tc-notify-1',
          isError: Boolean(result.isError),
          output: result.text,
        })
        emit({ type: 'settled', aborted: false })
        return
      }
      emit({ type: 'text', delta: 'Normal reply' })
      emit({ type: 'message_end' })
      emit({ type: 'settled', aborted: false })
    })

    const manager = createBotsApi({
      dataDir: () => dataDir,
      backend: fakeBackend,
      emitEvent: (event, payload) => {
        if (event === 'bots:event') events.push(payload as { botId: string; event: AgentChatEvent })
      },
    })
    cleanups.push(async () => manager.shutdown())
    await manager.ready

    const parentBot = await manager.api.create({ name: 'Deploy Bot', about: 'Handles deployments' })
    const childBot = await manager.api.create({
      name: 'Child Watcher',
      about: 'Sub-bot watcher',
      parentBotId: parentBot.id,
    })

    // Run parent bot turn invoking notify_user (no assistant reply text afterward).
    const parentSettled = new Promise<void>((resolve) => {
      const check = () => {
        if (events.some((e) => e.botId === parentBot.id && e.event.type === 'settled')) resolve()
        else setTimeout(check, 10)
      }
      check()
    })
    await manager.api.prompt(parentBot.id, 'CALL_NOTIFY')
    await parentSettled

    // Verify notification event emitted, unread incremented, and list preview reflects title + message.
    const notifEvents = events.filter((e) => e.botId === parentBot.id && e.event.type === 'notification')
    expect(notifEvents).toHaveLength(1)
    expect(notifEvents[0].event).toMatchObject({
      type: 'notification',
      botId: parentBot.id,
      botName: 'Deploy Bot',
      title: 'Deploy complete',
      message: 'Version 3.0 shipped cleanly.',
    })

    const listAfter = await manager.api.list()
    const parentSummary = listAfter.bots.find((b) => b.id === parentBot.id)
    expect(parentSummary?.lastMessage).toBe('Deploy complete: Version 3.0 shipped cleanly.')
    expect(parentSummary?.unread).toBeGreaterThanOrEqual(1)
    // Child bot was NOT woken or messaged.
    const childSummary = listAfter.bots.find((b) => b.id === childBot.id)
    expect(childSummary?.unread).toBe(0)
    expect(childSummary?.lastMessage).toBeNull()

    // Pi session file (`chat-history.jsonl`) contains ONLY user + toolResult entries, NO synthetic assistant message.
    const sessionFile = path.join(parentBot.homeDir, 'chat-history.jsonl')
    expect(existsSync(sessionFile)).toBe(true)
    const rawLines = (await fs.readFile(sessionFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
    expect(rawLines.some((entry) => entry.message?.role === 'assistant')).toBe(false)
    expect(rawLines.some((entry) => entry.message?.role === 'toolResult' && entry.message?.toolName === 'notify_user')).toBe(true)

    // Opening the bot clears unread and returns the durable notification item.
    const opened = await manager.api.open(parentBot.id)
    expect(opened.bot.unread).toBe(0)
    expect(opened.transcript.items.some((item) => item.kind === 'notification' && item.title === 'Deploy complete')).toBe(true)

    // Sub-bot can also invoke notify_user and sends under its own identity.
    const childSettled = new Promise<void>((resolve) => {
      const check = () => {
        if (events.some((e) => e.botId === childBot.id && e.event.type === 'settled')) resolve()
        else setTimeout(check, 10)
      }
      check()
    })
    await manager.api.prompt(childBot.id, 'CALL_NOTIFY')
    await childSettled
    const childNotif = events.find((e) => e.botId === childBot.id && e.event.type === 'notification')
    expect(childNotif?.event).toMatchObject({
      type: 'notification',
      botId: childBot.id,
      botName: 'Child Watcher',
      title: 'Deploy complete',
    })
  })

  it('suppresses notify_user Web Push with skippedReason category_disabled when botNotifications is disabled and restores live', async () => {
    const dataDir = await makeTempDir('opengit-notify-category-push-')
    const events: Array<{ botId: string; event: AgentChatEvent }> = []
    const toolResults: Array<{ text: string; details?: unknown }> = []
    const dispatchPushMock = vi.fn(async () => ({
      attempted: 1,
      delivered: 1,
      failed: 0,
      removed: 0,
    }))

    expect(
      parseBotNotificationMeta({
        source: 'notify_user',
        pushRequested: true,
        pushSummary: { attempted: 0, delivered: 0, failed: 0, removed: 0, skippedReason: 'category_disabled' },
      }),
    ).toEqual({
      source: 'notify_user',
      pushRequested: true,
      pushSummary: { attempted: 0, delivered: 0, failed: 0, removed: 0, skippedReason: 'category_disabled' },
    })
    expect(
      formatPushOutcomeSummary(
        { attempted: 0, delivered: 0, failed: 0, removed: 0, skippedReason: 'category_disabled' },
        true,
      ),
    ).toContain('explicit bot notifications disabled')

    const fakeBackend = createFakeAiBackend(async ({ text, customTools, emit }) => {
      const notifyTool = customTools.get('notify_user')!
      const push = !text.includes('PUSH_FALSE')
      emit({ type: 'tool_start', id: 'tc-push', name: 'notify_user', summary: 'Push check' })
      const res = await notifyTool.execute({ title: 'Push check', message: `Body for ${text}`, push })
      toolResults.push({ text: res.text, details: res.details })
      emit({ type: 'tool_end', id: 'tc-push', isError: Boolean(res.isError), output: res.text })
      emit({ type: 'settled', aborted: false })
    })

    const manager = createBotsApi({
      dataDir: () => dataDir,
      backend: fakeBackend,
      initialNotificationCategories: { botNotifications: false },
      dispatchPushNotification: dispatchPushMock,
      emitEvent: (event, payload) => {
        if (event === 'bots:event') events.push(payload as { botId: string; event: AgentChatEvent })
      },
    })
    cleanups.push(async () => manager.shutdown())
    await manager.ready

    const bot = await manager.api.create({ name: 'Push Watcher', about: 'Tests Web Push gating' })

    const waitSettled = (expectedCount: number) =>
      new Promise<void>((resolve) => {
        const check = () => {
          const settledCount = events.filter((e) => e.botId === bot.id && e.event.type === 'settled').length
          if (settledCount >= expectedCount) resolve()
          else setTimeout(check, 10)
        }
        check()
      })

    // 1. With botNotifications=false: durable card persists & unread increments, but Web Push is skipped as category_disabled.
    await manager.api.prompt(bot.id, 'RUN_1')
    await waitSettled(1)

    expect(dispatchPushMock).not.toHaveBeenCalled()
    expect(toolResults[0]?.details).toMatchObject({
      notified: true,
      pushRequested: true,
      pushSummary: { attempted: 0, delivered: 0, failed: 0, removed: 0, skippedReason: 'category_disabled' },
    })
    expect(toolResults[0]?.text).toContain('explicit bot notifications disabled')

    // Durable transcript card and bot unread/preview state remain intact.
    const listAfterDisabled = await manager.api.list()
    const summaryDisabled = listAfterDisabled.bots.find((b) => b.id === bot.id)
    expect(summaryDisabled?.unread).toBeGreaterThanOrEqual(1)
    expect(summaryDisabled?.lastMessage).toContain('Push check')
    const openedDisabled = await manager.api.open(bot.id)
    expect(openedDisabled.transcript.items.some((item) => item.kind === 'notification' && item.message.includes('RUN_1'))).toBe(true)

    // 2. Re-enabling botNotifications live immediately restores Web Push dispatch.
    manager.syncNotificationCategories({ botNotifications: true })
    await manager.api.prompt(bot.id, 'RUN_2')
    await waitSettled(2)

    expect(dispatchPushMock).toHaveBeenCalledTimes(1)
    expect(toolResults[1]?.details).toMatchObject({
      notified: true,
      pushRequested: true,
      pushSummary: { attempted: 1, delivered: 1, failed: 0, removed: 0 },
    })

    // 3. Explicit push=false still records opt_out even when botNotifications is enabled.
    await manager.api.prompt(bot.id, 'RUN_3_PUSH_FALSE')
    await waitSettled(3)
    expect(dispatchPushMock).toHaveBeenCalledTimes(1)
    expect(toolResults[2]?.details).toMatchObject({
      notified: true,
      pushRequested: false,
      pushSummary: { attempted: 0, delivered: 0, failed: 0, removed: 0, skippedReason: 'opt_out' },
    })
  })
})

describe('Remote Web sanitization, HTTP routes, and live SSE for notify_user', () => {
  it('sanitizes notification transcript items and SSE events without leaking extra fields', () => {
    const dirtyItem = {
      kind: 'notification' as const,
      notificationId: 'notif_rw_1',
      id: '9',
      botId: 'bot-1',
      botName: 'Alert Bot',
      title: 'Heads up',
      message: 'All checks green.',
      at: 1_700_000_000_000,
      meta: { source: 'notify_user' as const },
      rawToolPayload: { secretPath: '/Users/alice/private/key.pem' },
    } as unknown as AgentTranscriptItem

    const cleanTranscript = sanitizeTranscriptForWeb({ items: [dirtyItem], busy: false }, 'bot-1')
    expect(cleanTranscript.items[0]).toEqual({
      kind: 'notification',
      notificationId: 'notif_rw_1',
      id: '9',
      botId: 'bot-1',
      botName: 'Alert Bot',
      title: 'Heads up',
      message: 'All checks green.',
      at: 1_700_000_000_000,
      meta: { source: 'notify_user' },
    })
    expect('rawToolPayload' in (cleanTranscript.items[0] as unknown as Record<string, unknown>)).toBe(false)

    const cleanPage = sanitizeTranscriptPageForWeb(
      {
        items: [dirtyItem],
        page: { hasMore: false, hasNewer: false, oldestMessageId: 9, newestMessageId: 9, loadedCount: 1 },
      },
      'bot-1',
    )
    expect('rawToolPayload' in (cleanPage.items[0] as unknown as Record<string, unknown>)).toBe(false)

    const dirtyEvent = {
      type: 'notification' as const,
      notificationId: 'notif_rw_1',
      botId: 'bot-1',
      botName: 'Alert Bot',
      title: 'Heads up',
      message: 'All checks green.',
      messageId: '9',
      meta: { source: 'notify_user' as const },
      timestamp: 1_700_000_000_000,
      internalOnly: '/Users/alice/secret',
    } as unknown as AgentChatEvent
    const cleanEvent = sanitizeChatEventForWeb(dirtyEvent, 'bot-1')
    expect('internalOnly' in (cleanEvent as unknown as Record<string, unknown>)).toBe(false)
    expect(cleanEvent).toMatchObject({
      type: 'notification',
      notificationId: 'notif_rw_1',
      title: 'Heads up',
      message: 'All checks green.',
    })
  })

  it('serves persisted notifications over HTTP and streams live notification SSE updates', async () => {
    const dataDir = await makeTempDir('opengit-notify-rw-')
    const staticDir = await makeTempDir('opengit-notify-rw-static-')
    await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><html><body>ok</body></html>')

    const eventBus = createEventBus()
    const fakeBackend = createFakeAiBackend(async ({ customTools, emit }) => {
      const tool = customTools.get('notify_user')!
      emit({ type: 'tool_start', id: 't1', name: 'notify_user', summary: 'SSE Alert' })
      const res = await tool.execute({ title: 'SSE Alert', message: 'Live notification body' })
      emit({ type: 'tool_end', id: 't1', isError: Boolean(res.isError), output: res.text })
      emit({ type: 'settled', aborted: false })
    })

    const manager = createBotsApi({ dataDir: () => dataDir, backend: fakeBackend, eventBus })
    cleanups.push(async () => manager.shutdown())
    await manager.ready
    const bot = await manager.api.create({ name: 'Remote Notifier', about: 'Sends alerts' })

    const server = createRemoteWebServer({
      dataDir: () => dataDir,
      webDistDir: staticDir,
      allowEphemeralPort: true,
      bots: manager.api,
      eventBus,
      getProfileName: () => 'Test',
      getTheme: () => 'dark',
      getTimezone: () => 'UTC',
    })
    cleanups.push(async () => server.close())

    const { apiKey } = await server.api.generateApiKey()
    const status = await server.applySettings({ enabled: true, port: 0 })
    const baseUrl = status.url!

    // Login to get authenticated cookie.
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [REMOTE_WEB_CSRF_HEADER]: '1' },
      body: JSON.stringify({ apiKey }),
    })
    expect(loginRes.status).toBe(200)
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]

    // Open SSE stream and wait for live `bots:event` notification.
    const abortSse = new AbortController()
    cleanups.push(async () => abortSse.abort())
    const sseRes = await fetch(`${baseUrl}/api/events`, {
      headers: { cookie },
      signal: abortSse.signal,
    })
    expect(sseRes.status).toBe(200)
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()

    const ssePromise = (async () => {
      let buffer = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        if (buffer.includes('"type":"notification"') && buffer.includes('SSE Alert')) {
          return buffer
        }
      }
      return buffer
    })()

    // Trigger bot run that calls notify_user.
    await manager.api.prompt(bot.id, 'send alert')
    const sseText = await ssePromise
    expect(sseText).toContain('event: bots:event')
    expect(sseText).toContain('"type":"notification"')
    expect(sseText).toContain('SSE Alert')
    abortSse.abort()

    // Verify GET /api/bots/:id and GET /api/bots/:id/messages/search return the persisted notification.
    const detailRes = await fetch(`${baseUrl}/api/bots/${encodeURIComponent(bot.id)}`, { headers: { cookie } })
    expect(detailRes.status).toBe(200)
    const detail = (await detailRes.json()) as { transcript: { items: AgentTranscriptItem[] } }
    expect(detail.transcript.items.some((item) => item.kind === 'notification' && item.title === 'SSE Alert')).toBe(true)

    const searchRes = await fetch(`${baseUrl}/api/bots/${encodeURIComponent(bot.id)}/messages/search?q=Live`, {
      headers: { cookie },
    })
    expect(searchRes.status).toBe(200)
    const searchBody = (await searchRes.json()) as { hits: Array<{ kind: string; excerpt: string }> }
    expect(searchBody.hits.some((hit) => hit.kind === 'notification' && hit.excerpt.includes('Live notification body'))).toBe(true)
  })
})
