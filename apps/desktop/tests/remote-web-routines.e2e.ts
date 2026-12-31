import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { createEventBus } from '../src/main/events'
import { createRemoteWebServer, type CreateRemoteWebServerOptions } from '../src/main/remoteWebServer'
import type { AgentModelInfo, AgentTranscript } from '../src/shared/agentChat'
import type { BotDetail, BotSummary } from '../src/shared/bots'
import type { BotRoutine } from '../src/shared/routines'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const buildDir = path.resolve(__dirname, '../out')

const cleanups: Array<() => Promise<void>> = []
let browser: Browser | null = null

afterEach(async () => {
  await browser?.close()
  browser = null
  for (const cleanup of cleanups.splice(0)) {
    await cleanup()
  }
})

const MODEL: AgentModelInfo = {
  provider: 'openai',
  id: 'gpt-4o',
  name: 'GPT-4o',
  reasoning: false,
  images: false,
}

describe('Remote Web scheduled routines E2E (issue #139)', () => {
  test('lists routines with timezone/schedule, toggles & persists, receives live SSE updates, hides/reveals routine trigger block, and produces zero CSP violations', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-routines-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

    const eventBus = createEventBus()
    let timezone = 'Europe/London'
    let showThinkingAndTools = false

    const routines: BotRoutine[] = [
      {
        id: 'rtn-daily',
        botId: 'ops',
        name: 'Morning brief',
        instructions: 'Review overnight alerts and summarize open PRs.',
        scheduleKind: 'cron',
        runAt: null,
        cronExpression: '0 9 * * *',
        enabled: true,
        nextRunAt: Date.UTC(2026, 11, 27, 9, 0, 0),
        completedAt: null,
        failedAt: null,
        lastRunAt: Date.UTC(2026, 11, 26, 9, 0, 0),
        lastRunStatus: 'succeeded',
        lastRunError: null,
        lastRunSummary: 'All systems nominal.',
        scheduleRevision: 0,
        createdAt: Date.UTC(2026, 11, 20, 9, 0, 0),
        updatedAt: Date.UTC(2026, 11, 26, 9, 0, 0),
        status: 'active',
        humanSchedule: 'Every day at 09:00 (Europe/London)',
        timezone,
        activeRun: null,
        pendingRetryAttempt: null,
        maxAttempts: 3,
      },
      {
        id: 'rtn-manual',
        botId: 'ops',
        name: 'Release preflight',
        instructions: 'Run pre-release checks on demand.\nVerify changelog and build outputs.',
        scheduleKind: 'manual',
        runAt: null,
        cronExpression: null,
        enabled: true,
        nextRunAt: null,
        completedAt: null,
        failedAt: null,
        lastRunAt: Date.UTC(2026, 11, 26, 11, 0, 0),
        lastRunStatus: 'failed',
        lastRunError: 'Smoke check timed out',
        lastRunSummary: 'Changelog verified before timeout.',
        scheduleRevision: 0,
        createdAt: Date.UTC(2026, 11, 22, 9, 0, 0),
        updatedAt: Date.UTC(2026, 11, 26, 11, 0, 0),
        status: 'active',
        humanSchedule: 'Manual (run on demand)',
        timezone,
        activeRun: null,
        pendingRetryAttempt: null,
        maxAttempts: 1,
      },
    ]

    const makeBotSummary = (): BotSummary => ({
      id: 'ops',
      name: 'Ops Bot',
      parentBotId: null,
      groupId: null,
      about: 'Handles scheduled checks',
      model: { provider: MODEL.provider, id: MODEL.id },
      resolvedModel: MODEL,
      reasoningEffort: 'medium',
      settings: { showThinkingAndTools },
      mcpServers: [],
      homeDir: path.join(dataDir, 'bots', 'ops'),
      piSessionFile: 'chat-history.jsonl',
      greeted: true,
      lastMessage: 'Morning brief complete: 0 incidents.',
      lastMessageAt: Date.UTC(2026, 11, 26, 9, 0, 5),
      unread: 0,
      pinned: false,
      busy: false,
      compacting: false,
      waitingApproval: false,
      createdAt: Date.UTC(2026, 11, 20, 9, 0, 0),
      updatedAt: Date.UTC(2026, 11, 26, 9, 0, 5),
      avatarKind: 'emoji',
      avatarColor: 'blue',
      avatarEmoji: '🤖',
      avatarImageVersion: null,
    })

    const transcript: AgentTranscript = {
      busy: false,
      items: [
        {
          kind: 'user',
          id: '9',
          text: 'Routine: Legacy check (id: rtn-legacy)\nRun: run-0 (attempt 1 of 3)\nInstructions:\nLegacy routine.',
          origin: {
            kind: 'system',
            source: 'routine',
            label: 'Routine: Legacy check',
            routineId: 'rtn-legacy',
            routineName: 'Legacy check',
            runId: 'run-0',
            attempt: 1,
            maxAttempts: 3,
            scheduleLabel: 'Every day at 08:00 (Europe/London)',
            scheduledFor: Date.UTC(2026, 11, 25, 8, 0, 0),
            timezone: 'Europe/London',
            triggerKind: 'scheduled',
          },
          at: Date.UTC(2026, 11, 25, 8, 0, 0),
        },
        {
          kind: 'user',
          id: '10',
          text: 'Routine: Morning brief (id: rtn-daily)\nRun: run-1 (attempt 1 of 3)\nCurrent time: 26 Dec 2026, 09:00:10 (Europe/London)\nSchedule: Every day at 09:00 (Europe/London)\nCron: 0 9 * * *\nScheduled for: 26 Dec 2026, 09:00 (Europe/London)\nNext scheduled run: 27 Dec 2026, 09:00 (Europe/London) (provisional)\n\nInstructions:\nReview overnight alerts.',
          origin: {
            kind: 'system',
            source: 'routine',
            label: 'Routine: Morning brief',
            routineId: 'rtn-daily',
            routineName: 'Morning brief',
            runId: 'run-1',
            attempt: 1,
            maxAttempts: 3,
            scheduleLabel: 'Every day at 09:00 (Europe/London)',
            scheduledFor: Date.UTC(2026, 11, 26, 9, 0, 0),
            triggeredAt: Date.UTC(2026, 11, 26, 9, 0, 10),
            nextScheduledFor: Date.UTC(2026, 11, 27, 9, 0, 0),
            cronExpression: '0 9 * * *',
            timezone: 'Europe/London',
            triggerKind: 'scheduled',
          },
          at: Date.UTC(2026, 11, 26, 9, 0, 10),
        },
        {
          kind: 'user',
          id: '10b',
          text: 'Routine: Release preflight (id: rtn-manual)\nRun: run-m1 (attempt 1 of 1)\nCurrent time: 26 Dec 2026, 11:00 (Europe/London)\nSchedule: Manual (run on demand)\nScheduled for: 26 Dec 2026, 11:00 (Europe/London) [manual run]\nNext scheduled run: none (manual)\nTrigger: manual run requested (on-demand routine; single attempt, no automatic retry).\n\nInstructions:\nRun pre-release checks on demand.',
          origin: {
            kind: 'system',
            source: 'routine',
            label: 'Routine: Release preflight',
            routineId: 'rtn-manual',
            routineName: 'Release preflight',
            runId: 'run-m1',
            attempt: 1,
            maxAttempts: 1,
            scheduleLabel: 'Manual (run on demand)',
            scheduledFor: Date.UTC(2026, 11, 26, 11, 0, 0),
            triggeredAt: Date.UTC(2026, 11, 26, 11, 0, 0),
            nextScheduledFor: null,
            timezone: 'Europe/London',
            triggerKind: 'manual',
          },
          at: Date.UTC(2026, 11, 26, 11, 0, 0),
        },
        {
          kind: 'assistant',
          id: '11',
          thinking: '',
          text: 'Morning brief complete: 0 incidents.',
          streaming: false,
          at: Date.UTC(2026, 11, 26, 9, 0, 15),
        },
      ],
    }

    const makeDetail = (): BotDetail => ({
      bot: makeBotSummary(),
      transcript,
      model: MODEL,
      reasoningEffort: 'medium',
      models: [MODEL],
      attachments: [],
      knowledge: [],
      rules: [],
      pins: [],
      routines: [...routines],
    })

    const stubBots: CreateRemoteWebServerOptions['bots'] = {
      list: async () => ({
        bots: [makeBotSummary()],
        groups: [],
        builtinGroupCollapsed: { pinned: false, ungrouped: false },
        models: [MODEL],
        defaultModel: MODEL,
        defaultReasoningEffort: 'medium',
      }),
      create: async () => makeBotSummary(),
      update: async (_id, patch) => {
        if (patch.settings?.showThinkingAndTools !== undefined) {
          showThinkingAndTools = patch.settings.showThinkingAndTools
        }
        return makeBotSummary()
      },
      setAvatarImage: async () => makeBotSummary(),
      removeAvatarImage: async () => makeBotSummary(),
      setPinned: async () => makeBotSummary(),
      createGroup: async () => {
        throw new Error('not used')
      },
      renameGroup: async () => {
        throw new Error('not used')
      },
      deleteGroup: async () => undefined,
      reorderGroups: async () => [],
      setGroupCollapsed: async () => undefined,
      setBotGroup: async () => makeBotSummary(),
      delete: async () => undefined,
      open: async () => makeDetail(),
      listMessagesPage: async () => ({
        items: makeDetail().transcript.items,
        page: { hasMore: false, hasNewer: false, oldestMessageId: null, newestMessageId: null, loadedCount: 0 },
      }),
      getMessagesAround: async () => null,
      prompt: async () => undefined,
      steerQueued: async () => undefined,
      removeQueued: async () => undefined,
      abort: async () => undefined,
      compact: async () => ({ summary: '', tokensBefore: 0 }),
      attachCliTerminal: async () => {
        throw new Error('not used')
      },
      detachCliTerminal: async () => undefined,
      writeCliTerminal: async () => undefined,
      resizeCliTerminal: async () => undefined,
      newConversation: async (botId: string) => ({ botId, clearedAt: Date.now(), deletedMessages: 0, deletedPins: 0, deletedAttachments: 0, purgedQueued: 0, previousPiSessionFile: null, previousCliSessionId: null }),
      setModel: async () => makeDetail(),
      setReasoningEffort: async () => makeDetail(),
      answer: async () => undefined,
      markRead: async () => undefined,
      listAttachments: async () => ({ attachments: [], totalSizeBytes: 0 }),
      getAttachment: async () => null,
      deleteAttachment: async () => false,
      getAttachmentThumbnail: async () => null,
      saveAttachmentThumbnail: async () => null,
      getAttachmentMediaUrl: async () => null,
      listKnowledge: async () => [],
      saveSkill: async () => {
        throw new Error('not used')
      },
      deleteKnowledge: async () => false,
      listRules: async () => [],
      deleteRule: async () => false,
      listPinnedMessages: async () => [],
      setMessagePinned: async () => [],
      searchMessages: async () => [],
      getTeam: async (teamId) => ({
        teamId,
        leaderBotId: teamId,
        participants: [],
        events: [],
        hasMore: false,
        oldestSeq: null,
        newestSeq: null,
        latestSeq: 0,
        totalEvents: 0,
      }),
      getToolOutput: async () => null,
      getAiExchange: async () => null,
      listAiExchanges: async () => [],
      listRoutines: async () => [...routines],
      createRoutine: async () => {
        throw new Error('not used')
      },
      updateRoutine: async () => {
        throw new Error('not used')
      },
      setRoutineEnabled: async (_botId, routineId, enabled) => {
        const idx = routines.findIndex((r) => r.id === routineId)
        if (idx < 0) throw new Error('Routine not found')
        const updated: BotRoutine = {
          ...routines[idx]!,
          enabled,
          status: enabled ? 'active' : 'paused',
          nextRunAt: enabled ? Date.UTC(2026, 11, 27, 9, 0, 0) : null,
          updatedAt: Date.now(),
        }
        routines[idx] = updated
        eventBus.publish('bot.routines', { botId: 'ops', routines: [...routines], timezone })
        return updated
      },
      deleteRoutine: async (_botId, routineId) => {
        const idx = routines.findIndex((r) => r.id === routineId)
        if (idx < 0) return false
        routines.splice(idx, 1)
        eventBus.publish('bot.routines', { botId: 'ops', routines: [...routines], timezone })
        return true
      },
      runRoutineNow: async (_botId, routineId) => {
        const target = routines.find((r) => r.id === routineId)!
        return {
          routine: target,
          run: {
            id: 'run-manual',
            routineId,
            scheduledFor: Date.now(),
            attempt: 1,
            maxAttempts: 1,
            status: 'running',
            triggerKind: 'manual',
            retryable: null,
            summary: null,
            error: null,
            startedAt: Date.now(),
            finishedAt: null,
          },
        }
      },
      getMetricsDashboard: async () => {
        throw new Error('not used')
      },
      listMetricsTraces: async () => {
        throw new Error('not used')
      },
      getMetricsTraceDetail: async () => null,
      getExchangeCacheDiagnosis: async () => null,
      getToolsMetricsDashboard: async () => {
        throw new Error('not used')
      },
      getSkillsMetricsDashboard: async () => {
        throw new Error('not used')
      },
    }

    const server = createRemoteWebServer({
      dataDir: () => dataDir,
      bots: stubBots,
      getTimezone: () => timezone,
      eventBus,
      webDistDir: path.join(buildDir, 'remote-web'),
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    cleanups.push(async () => {
      await server.close()
      eventBus.dispose()
    })

    const status = await server.start()
    const { apiKey } = await server.api.generateApiKey()

    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const page = await context.newPage()

    const cspErrors: string[] = []
    const pageErrors: string[] = []
    page.on('console', (msg) => {
      if (/Content Security Policy|CSP/i.test(msg.text())) {
        cspErrors.push(msg.text())
      }
      if (msg.type() === 'error') {
        pageErrors.push(msg.text())
      }
    })
    page.on('pageerror', (err) => {
      if (/Content Security Policy|CSP/i.test(err.message)) {
        cspErrors.push(err.message)
      }
      pageErrors.push(err.message)
    })

    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()
    await expect.poll(() => page.getByTestId('bot-row').count()).toBe(1)

    await page.locator('[data-testid="bot-row"][data-bot-id="ops"] .rw-bot-row__btn').click()
    await page.getByTestId('remote-bot-chat-view').waitFor()

    // 1. Simplified view: routine trigger block is HIDDEN, assistant reply is VISIBLE
    await expect.poll(() => page.getByTestId('bot-message-assistant').innerText()).toContain(
      'Morning brief complete: 0 incidents.',
    )
    expect(await page.getByTestId('bot-routine-trigger').count()).toBe(0)

    // 2. Overflow menu shows hiddenCount (3) and toggling reveals collapsed expandable <details> blocks
    await page.getByTestId('bot-menu').click()
    await expect.poll(() => page.getByTestId('bot-toggle-traces').innerText()).toContain(
      'Show thinking & tool calls (3)',
    )
    await page.getByTestId('bot-toggle-traces').click()
    await expect
      .poll(() => page.getByTestId('bot-transcript-list').getAttribute('data-total-count'))
      .toBe('4')
    await page.locator('.rw-transcript').evaluate((el) => {
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll'))
    })
    await expect.poll(() => page.getByTestId('bot-routine-trigger').count()).toBe(3)

    // Legacy routine trigger without new metadata renders cleanly without the new rows
    const legacyDetails = page.locator('[data-testid="bot-routine-trigger"][data-routine-id="rtn-legacy"] details')
    expect(await legacyDetails.getAttribute('open')).toBeNull()
    await legacyDetails.locator('summary').click()
    await expect.poll(() => legacyDetails.getAttribute('open')).toBe('')
    expect(await legacyDetails.getByTestId('bot-routine-trigger-current-time').count()).toBe(0)
    expect(await legacyDetails.getByTestId('bot-routine-trigger-cron').count()).toBe(0)
    expect(await legacyDetails.getByTestId('bot-routine-trigger-next-run').count()).toBe(0)

    // Manual routine trigger renders Manual (run on demand) and None (manual) without Cron
    const manualDetails = page.locator('[data-testid="bot-routine-trigger"][data-routine-id="rtn-manual"] details')
    expect(await manualDetails.getAttribute('open')).toBeNull()
    await manualDetails.locator('summary').click()
    await expect.poll(() => manualDetails.getAttribute('open')).toBe('')
    expect(await manualDetails.getByTestId('bot-routine-trigger-cron').count()).toBe(0)
    expect(await manualDetails.getByTestId('bot-routine-trigger-next-run').innerText()).toBe('None (manual)')

    // New cron routine trigger renders Current time, Cron, and provisional Next scheduled run in routine timezone
    const details = page.locator('[data-testid="bot-routine-trigger"][data-routine-id="rtn-daily"] details')
    expect(await details.getAttribute('open')).toBeNull()
    await details.locator('summary').click()
    await expect.poll(() => details.getAttribute('open')).toBe('')
    const detailsText = await details.innerText()
    expect(detailsText).toContain('rtn-daily')
    expect(detailsText).toContain('Europe/London')
    expect(await details.getByTestId('bot-routine-trigger-current-time').innerText()).toBe(
      '26 Dec 2026, 09:00:10 (Europe/London)',
    )
    expect(await details.getByTestId('bot-routine-trigger-cron').innerText()).toBe('0 9 * * *')
    expect(await details.getByTestId('bot-routine-trigger-next-run').innerText()).toBe(
      '27 Dec 2026, 09:00 (Europe/London) (provisional)',
    )

    // 3. Open Routines sub-view via mobile overflow sheet (inline sub-view icons collapsed on 390px mobile)
    await page.getByTestId('bot-menu').click()
    await expect.poll(() => page.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
    await page.getByTestId('bot-menu-routines').click()
    await page.getByTestId('bot-routines-view').waitFor()
    await expect.poll(() => page.getByTestId('bot-routines-timezone').innerText()).toBe('Europe/London')
    const row = page.locator('[data-testid="bot-routine-row"]', { hasText: 'Morning brief' })
    await expect.poll(() => row.getByTestId('bot-routine-name').innerText()).toBe('Morning brief')
    await expect.poll(() => row.getByTestId('bot-routine-schedule').innerText()).toContain(
      'Every day at 09:00 (Europe/London)',
    )

    // Manual routine row: active despite last failed run, shows Manual (run on demand), omits toggle and Next run, keeps Run now / expand / Delete
    const manualRow = page.locator('[data-testid="bot-routine-row"]', { hasText: 'Release preflight' })
    await expect.poll(() => manualRow.getByTestId('bot-routine-status').innerText()).toBe('Active')
    expect(await manualRow.getByTestId('bot-routine-schedule').innerText()).toContain('Manual (run on demand)')
    expect(await manualRow.getByTestId('bot-routine-toggle').count()).toBe(0)
    expect(await manualRow.getByTestId('bot-routine-next-run').count()).toBe(0)
    expect(await manualRow.getByTestId('bot-routine-last-error').innerText()).toContain('Smoke check timed out')
    expect(await manualRow.getByTestId('bot-routine-run-now').isVisible()).toBe(true)
    expect(await manualRow.getByTestId('bot-routine-delete').isVisible()).toBe(true)

    // Ordering before pause: dated active cron first, then manual active routine
    expect(await page.getByTestId('bot-routine-name').allInnerTexts()).toEqual(['Morning brief', 'Release preflight'])

    // 4. Toggle switch disables cron routine -> manual active routine now sorts ahead of paused cron routine!
    const toggle = row.getByTestId('bot-routine-toggle')
    expect(await toggle.getAttribute('aria-checked')).toBe('true')
    await toggle.click()
    await expect.poll(() => toggle.getAttribute('aria-checked')).toBe('false')
    await expect.poll(() => row.getByTestId('bot-routine-status').innerText()).toBe('Paused')
    await expect.poll(() => page.getByTestId('bot-routine-name').allInnerTexts()).toEqual([
      'Release preflight',
      'Morning brief',
    ])

    const sseReady = page.waitForResponse((res) => res.url().includes('/api/events') && res.status() === 200)
    await page.reload()
    await sseReady
    await page.getByTestId('remote-bot-chat-view').waitFor()
    await page.getByTestId('bot-menu').click()
    await expect.poll(() => page.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
    await page.getByTestId('bot-menu-routines').click()
    await expect
      .poll(() =>
        page
          .locator('[data-testid="bot-routine-row"]', { hasText: 'Morning brief' })
          .getByTestId('bot-routine-toggle')
          .getAttribute('aria-checked'),
      )
      .toBe('false')
    // Ensure EventSource onopen has settled before emitting SSE event
    await page.waitForTimeout(100)

    // 5. Live SSE update pushes an active running cron routine (effective future provisional nextRunAt) & timezone change without reload
    timezone = 'America/New_York'
    const pushedRoutine: BotRoutine = {
      ...routines[0]!,
      id: 'rtn-sse',
      name: 'Live SSE routine',
      enabled: true,
      status: 'running',
      nextRunAt: Date.UTC(2026, 11, 28, 14, 0, 0),
      activeRun: {
        id: 'run-live-1',
        routineId: 'rtn-sse',
        scheduledFor: Date.UTC(2026, 11, 27, 14, 0, 0),
        attempt: 1,
        maxAttempts: 3,
        status: 'running',
        triggerKind: 'scheduled',
        retryable: null,
        summary: null,
        error: null,
        startedAt: Date.UTC(2026, 11, 27, 14, 0, 0),
        finishedAt: null,
      },
      timezone,
      humanSchedule: 'Every day at 09:00 (America/New_York)',
    }
    const pushedActiveOnce: BotRoutine = {
      ...routines[0]!,
      id: 'rtn-sse-once',
      name: 'Active one-off',
      scheduleKind: 'once',
      runAt: Date.UTC(2026, 11, 27, 14, 0, 0),
      cronExpression: null,
      enabled: true,
      status: 'running',
      nextRunAt: null,
      activeRun: {
        id: 'run-live-once',
        routineId: 'rtn-sse-once',
        scheduledFor: Date.UTC(2026, 11, 27, 14, 0, 0),
        attempt: 1,
        maxAttempts: 3,
        status: 'running',
        triggerKind: 'scheduled',
        retryable: null,
        summary: null,
        error: null,
        startedAt: Date.UTC(2026, 11, 27, 14, 0, 0),
        finishedAt: null,
      },
      timezone,
      humanSchedule: 'Once on 27 Dec 2026, 09:00 (America/New_York)',
    }
    routines.push(pushedRoutine, pushedActiveOnce)
    eventBus.publish('bot.routines', { botId: 'ops', routines: [...routines], timezone })

    await expect.poll(() => page.getByTestId('bot-routine-row').count()).toBe(4)
    await expect.poll(() => page.getByTestId('bot-routines-timezone').innerText()).toBe('America/New_York')
    const sseCronRow = page.locator('[data-testid="bot-routine-row"]', { hasText: 'Live SSE routine' })
    await expect.poll(() => sseCronRow.isVisible()).toBe(true)
    await expect.poll(() => sseCronRow.getByTestId('bot-routine-status').innerText()).toBe('Running')
    await expect.poll(() => sseCronRow.getByTestId('bot-routine-next-run').innerText()).toContain(
      '28 Dec 2026, 09:00 (America/New_York) (provisional)',
    )
    const sseOnceRow = page.locator('[data-testid="bot-routine-row"]', { hasText: 'Active one-off' })
    await expect.poll(() => sseOnceRow.getByTestId('bot-routine-status').innerText()).toBe('Running')
    await expect.poll(() => sseOnceRow.getByTestId('bot-routine-next-run').innerText()).toContain('Not scheduled')

    // Zero CSP violations or page errors!
    expect(cspErrors).toEqual([])
    expect(pageErrors).toEqual([])
  })
})
