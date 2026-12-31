import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { openBotsDb } from '../src/main/botsDb'
import type { BotRoutine } from '../src/shared/routines'
import { AI_KEY, configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface RecordedChatRequest {
  system: string
  messages: Array<{ role: string; text: string; toolCallId?: string }>
  lastUser: string
  lastToolResult: string | null
  tools: string[]
}

type FakeAiTurnReply =
  | string
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'string'
          ? part
          : typeof (part as { text?: unknown })?.text === 'string'
            ? (part as { text: string }).text
            : '',
      )
      .join('')
  }
  return ''
}

async function startMultiTurnAi(reply: (req: RecordedChatRequest) => FakeAiTurnReply) {
  const requests: RecordedChatRequest[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      if (req.method === 'GET' && req.url?.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'stand-in', object: 'model' }] }))
        return
      }
      const parsed = JSON.parse(raw) as {
        messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }>
        tools?: Array<{ function?: { name?: string }; name?: string }>
        stream?: boolean
      }
      const msgs = (parsed.messages ?? []).map((m) => ({
        role: m.role ?? '',
        text: extractText(m.content),
        ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
      }))
      const system = msgs
        .filter((m) => m.role === 'system' || m.role === 'developer')
        .map((m) => m.text)
        .join('\n')
      const userMsgs = msgs.filter((m) => m.role === 'user')
      const lastMsg = msgs.at(-1)
      const lastToolResult = lastMsg?.role === 'tool' ? lastMsg.text : null
      const tools = (parsed.tools ?? [])
        .map((t) => t.function?.name ?? t.name ?? '')
        .filter((name): name is string => Boolean(name))
      const record: RecordedChatRequest = {
        system,
        messages: msgs,
        lastUser: userMsgs.at(-1)?.text ?? '',
        lastToolResult,
        tools,
      }
      requests.push(record)
      const rawReply = reply(record)
      const answer: Exclude<FakeAiTurnReply, string> =
        typeof rawReply === 'string' ? { type: 'text', text: rawReply } : rawReply

      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (answer.type === 'tool_call') {
          res.end(
            [
              `data: ${JSON.stringify({
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: answer.id,
                          type: 'function',
                          function: { name: answer.name, arguments: JSON.stringify(answer.args) },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }
        res.end(
          [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: answer.text }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'stand-in',
          choices: [
            { message: { role: 'assistant', content: answer.type === 'text' ? answer.text : '' }, finish_reason: 'stop' },
          ],
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function extractRoutineAndRunIds(promptText: string): { routineId: string; runId: string } | null {
  const rMatch = /Routine: .+ \(id: (rtn-[^)]+)\)/.exec(promptText)
  const runMatch = /Run: (run-[^\s]+) \(attempt (\d+) of (\d+)\)/.exec(promptText)
  if (!rMatch || !runMatch) return null
  return { routineId: rMatch[1]!, runId: runMatch[1]! }
}

function futureIsoSeconds(offsetSec: number): string {
  return new Date(Date.now() + offsetSec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

async function createAndOpenBot(
  launched: LaunchedApp,
  name: string,
): Promise<{ botId: string; botsPage: LaunchedApp['page'] }> {
  const { page } = launched
  const created = await page.evaluate(async (botName) => {
    const res = (await window.opengit.invoke('bots.create', [{ name: botName, about: 'Routines test bot' }])) as {
      ok: boolean
      value?: { id: string }
      error?: { message: string }
    }
    if (!res.ok || !res.value) throw new Error(res.error?.message ?? 'Failed to create bot')
    return res.value.id
  }, name)

  const botsPage = await openBotsWindow(launched)
  await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${created}"]`).click()
  await botsPage.getByTestId('bot-chat-title').waitFor()
  return { botId: created, botsPage }
}

describe('Bots scheduled routines E2E (issue #139)', () => {
  test('creates one-off & cron routines via tools, hides trigger in simplified view, reveals collapsed block, toggles/runs/reschedules/deletes, updates on timezone change, and cascades on bot delete', async () => {
    let callSeq = 0
    let dynamicRescheduled = false
    let followUpCreated = false
    let dailyInspectedActive = false
    let dynamicTriggerPrompt = ''
    let dailyTriggerPrompt = ''
    let dailyActiveGetRoutineText = ''

    const ai = await startMultiTurnAi((req) => {
      // User asks bot to create both a cron routine and a one-off routine
      if (req.lastUser.includes('Create both routines')) {
        if (!req.lastToolResult) {
          return {
            type: 'tool_call',
            id: `tc-${++callSeq}`,
            name: 'create_routine',
            args: {
              name: 'Daily standup',
              instructions: 'Summarize open PRs every morning.',
              schedule: { kind: 'cron', expression: '0 9 * * *' },
            },
          }
        }
        if (req.lastToolResult.includes('Created routine "Daily standup"')) {
          return {
            type: 'tool_call',
            id: `tc-${++callSeq}`,
            name: 'create_routine',
            args: {
              name: 'Dynamic follow-up',
              instructions: 'Check deploy and reschedule self + create follow-up.',
              schedule: { kind: 'once', at: futureIsoSeconds(2) },
            },
          }
        }
        return 'Created both Daily standup and Dynamic follow-up routines.'
      }

      // Routine execution turn
      const ids = extractRoutineAndRunIds(req.lastUser)
      if (ids) {
        if (req.lastUser.includes('Dynamic follow-up')) {
          if (!dynamicTriggerPrompt) dynamicTriggerPrompt = req.lastUser
          if (!dynamicRescheduled) {
            dynamicRescheduled = true
            return {
              type: 'tool_call',
              id: `tc-${++callSeq}`,
              name: 'update_routine',
              args: {
                routineId: ids.routineId,
                schedule: { kind: 'once', at: futureIsoSeconds(3600) },
              },
            }
          }
          if (!followUpCreated && req.lastToolResult?.includes('Updated routine')) {
            followUpCreated = true
            return {
              type: 'tool_call',
              id: `tc-${++callSeq}`,
              name: 'create_routine',
              args: {
                name: 'Follow-up check',
                instructions: 'Verify rollout metrics.',
                schedule: { kind: 'once', at: futureIsoSeconds(7200) },
              },
            }
          }
          if (!req.lastToolResult?.includes('Recorded "success"')) {
            return {
              type: 'tool_call',
              id: `tc-${++callSeq}`,
              name: 'complete_routine',
              args: {
                routineId: ids.routineId,
                runId: ids.runId,
                outcome: 'success',
                summary: 'Rescheduled self and created follow-up routine.',
              },
            }
          }
          return 'Dynamic follow-up ran, rescheduled itself, and created Follow-up check.'
        }

        // Daily standup manual run: inspect active get_routine first, then complete_routine
        if (!dailyTriggerPrompt) dailyTriggerPrompt = req.lastUser
        if (!dailyInspectedActive) {
          dailyInspectedActive = true
          return {
            type: 'tool_call',
            id: `tc-${++callSeq}`,
            name: 'get_routine',
            args: { routineId: ids.routineId },
          }
        }
        if (req.lastToolResult?.includes('Routine: Daily standup') && !dailyActiveGetRoutineText) {
          dailyActiveGetRoutineText = req.lastToolResult
        }
        if (!req.lastToolResult?.includes('Recorded "success"')) {
          return {
            type: 'tool_call',
            id: `tc-${++callSeq}`,
            name: 'complete_routine',
            args: {
              routineId: ids.routineId,
              runId: ids.runId,
              outcome: 'success',
              summary: 'Standup summary ready.',
            },
          }
        }
        return 'Daily standup summary: 2 PRs ready for review.'
      }

      return 'Acknowledged.'
    })
    cleanups.push(() => ai.close())

    const launched = (app = await launchApp())
    const { page } = launched
    await configureAi(page, ai.url, 'stand-in', 'openai', AI_KEY)
    // Set explicit UTC profile timezone
    await page.evaluate(async () => {
      await window.opengit.invoke('app.updateSettings', [{ userContext: { timezone: 'UTC' } }])
    })

    const { botId, botsPage } = await createAndOpenBot(launched, 'Scheduler Bot')

    // Send prompt asking model to create both routines
    await botsPage.getByTestId('bot-input').fill('Create both routines please.')
    await botsPage.getByTestId('bot-send').click()

    // Wait for Dynamic follow-up to fire (~2s) and deliver its assistant reply
    await expect
      .poll(async () => (await botsPage.getByTestId('bot-message-assistant').allInnerTexts()).join('\n'), {
        timeout: 15_000,
      })
      .toContain('Dynamic follow-up ran, rescheduled itself, and created Follow-up check.')

    // Simplified view (default): routine trigger is HIDDEN while bot response is visible
    expect(await botsPage.getByTestId('bot-routine-trigger').count()).toBe(0)

    // Toggle "Show thinking & tool calls" -> collapsed expandable routine trigger block appears!
    await botsPage.getByTestId('bot-toggle-traces').click()
    await expect.poll(() => botsPage.getByTestId('bot-routine-trigger').count()).toBeGreaterThanOrEqual(1)
    const triggerDetails = botsPage.getByTestId('bot-routine-trigger').first().locator('details')
    expect(await triggerDetails.getAttribute('open')).toBeNull()
    await triggerDetails.locator('summary').click()
    await expect.poll(() => triggerDetails.getAttribute('open')).toBe('')
    const expandedText = await triggerDetails.innerText()
    expect(expandedText).toContain('Routine ID')
    expect(expandedText).toContain('UTC')
    expect(await triggerDetails.getByTestId('bot-routine-trigger-current-time').innerText()).toContain('(UTC)')
    expect(await triggerDetails.getByTestId('bot-routine-trigger-next-run').innerText()).toBe('None (one-off)')
    expect(await triggerDetails.getByTestId('bot-routine-trigger-cron').count()).toBe(0)
    expect(dynamicTriggerPrompt).toContain('Current time:')
    expect(dynamicTriggerPrompt).toContain('Next scheduled run: none (one-off)')
    expect(dynamicTriggerPrompt).not.toContain('\nCron:')

    // Open Routines sub-view
    await botsPage.getByTestId('bot-routines-toggle').click()
    await botsPage.getByTestId('bot-routines-view').waitFor()
    await expect.poll(() => botsPage.getByTestId('bot-routines-timezone').innerText()).toBe('UTC')

    // All 3 routines should be present: Daily standup (cron), Dynamic follow-up (re-armed!), Follow-up check
    await expect.poll(() => botsPage.getByTestId('bot-routine-row').count()).toBe(3)
    const dailyRow = botsPage.locator('[data-testid="bot-routine-row"]', { hasText: 'Daily standup' })
    await expect.poll(() => dailyRow.getByTestId('bot-routine-schedule').innerText()).toContain('Every day at 09:00 (UTC)')
    const dynamicRow = botsPage.locator('[data-testid="bot-routine-row"]', { hasText: 'Dynamic follow-up' })
    await expect.poll(() => dynamicRow.getByTestId('bot-routine-status').innerText()).toBe('Active')

    // Toggle Daily standup off -> paused; toggle back on -> active
    const dailySwitch = dailyRow.getByTestId('bot-routine-toggle')
    expect(await dailySwitch.getAttribute('aria-checked')).toBe('true')
    await dailySwitch.click()
    await expect.poll(() => dailySwitch.getAttribute('aria-checked')).toBe('false')
    await expect.poll(() => dailyRow.getByTestId('bot-routine-status').innerText()).toBe('Paused')

    await dailySwitch.click()
    await expect.poll(() => dailySwitch.getAttribute('aria-checked')).toBe('true')
    await expect.poll(() => dailyRow.getByTestId('bot-routine-status').innerText()).toBe('Active')

    // Run now on Daily standup -> executes immediately without shifting regular schedule
    const nextRunBefore = await dailyRow.getByTestId('bot-routine-next-run').innerText()
    await dailyRow.getByTestId('bot-routine-run-now').click()
    await expect.poll(() => dailyRow.getByTestId('bot-routine-last-summary').innerText()).toContain('Standup summary ready.')
    expect(await dailyRow.getByTestId('bot-routine-next-run').innerText()).toBe(nextRunBefore)
    expect(dailyTriggerPrompt).toContain('Current time:')
    expect(dailyTriggerPrompt).toContain('Cron: 0 9 * * *')
    expect(dailyTriggerPrompt).toContain('Next scheduled run:')
    expect(dailyTriggerPrompt).toContain('(provisional)')
    expect(dailyTriggerPrompt).toContain('Note: Next scheduled run is provisional')
    expect(dailyActiveGetRoutineText).toContain('Cron: 0 9 * * *')
    expect(dailyActiveGetRoutineText).toContain('(provisional)')
    expect(dailyActiveGetRoutineText).toContain('Active run:')

    // Switch back to chat briefly and verify the cron routine trigger card renders Current time, Cron, and provisional Next scheduled run
    await botsPage.getByTestId('bot-routines-toggle').click()
    await expect.poll(() => botsPage.getByTestId('bot-routine-trigger').count()).toBeGreaterThanOrEqual(2)
    const cronTriggerDetails = botsPage
      .locator('[data-testid="bot-routine-trigger"]', { hasText: 'Daily standup' })
      .first()
      .locator('details')
    await cronTriggerDetails.locator('summary').click()
    await expect.poll(() => cronTriggerDetails.getAttribute('open')).toBe('')
    expect(await cronTriggerDetails.getByTestId('bot-routine-trigger-current-time').innerText()).toContain('(UTC)')
    expect(await cronTriggerDetails.getByTestId('bot-routine-trigger-cron').innerText()).toBe('0 9 * * *')
    expect(await cronTriggerDetails.getByTestId('bot-routine-trigger-next-run').innerText()).toContain('(provisional)')
    await botsPage.getByTestId('bot-routines-toggle').click()
    await botsPage.getByTestId('bot-routines-view').waitFor()

    // Profile timezone change -> updates UI timezone label & reschedules cron routine!
    await page.evaluate(async () => {
      await window.opengit.invoke('app.updateSettings', [{ userContext: { timezone: 'Europe/London' } }])
    })
    await expect.poll(() => botsPage.getByTestId('bot-routines-timezone').innerText()).toBe('Europe/London')
    await expect
      .poll(() => dailyRow.getByTestId('bot-routine-schedule').innerText())
      .toContain('Every day at 09:00 (Europe/London)')

    // Delete Follow-up check with confirmation
    const followUpRow = botsPage.locator('[data-testid="bot-routine-row"]', { hasText: 'Follow-up check' })
    await followUpRow.getByTestId('bot-routine-delete').click()
    await followUpRow.getByTestId('bot-routine-delete-confirm').click()
    await expect.poll(() => botsPage.getByTestId('bot-routine-row').count()).toBe(2)

    // Delete bot -> cascades routines & cancels pending routine.fire jobs
    await page.evaluate(async (id) => {
      await window.opengit.invoke('bots.delete', [id])
    }, botId)
    await expect
      .poll(async () => {
        const res = (await page.evaluate(async () =>
          window.opengit.invoke('jobs.list', [{ states: ['queued', 'running'], kinds: ['routine.fire'] }]),
        )) as { ok: boolean; value?: unknown[] }
        return res.value?.length ?? -1
      })
      .toBe(0)
  })

  test('retries failures with attempt/error context and notifies user on retry exhaustion', async () => {
    let callSeq = 0
    const attemptsByRoutine = new Map<string, number>()

    const ai = await startMultiTurnAi((req) => {
      const ids = extractRoutineAndRunIds(req.lastUser)
      if (!ids) return 'Ready.'

      const seen = (attemptsByRoutine.get(ids.runId) ?? 0) + 1
      attemptsByRoutine.set(ids.runId, seen)

      if (req.lastUser.includes('Recoverable task')) {
        if (req.lastUser.includes('attempt 1 of 3')) {
          if (!req.lastToolResult?.includes('Recorded "failed"')) {
            return {
              type: 'tool_call',
              id: `tc-${++callSeq}`,
              name: 'complete_routine',
              args: {
                routineId: ids.routineId,
                runId: ids.runId,
                outcome: 'failed',
                error: 'Transient network blip',
                summary: 'Connected to API before timeout',
              },
            }
          }
          return 'Attempt 1 failed temporarily.'
        }
        // Attempt 2 must include retry context (previous error & summary) and succeeds!
        if (req.lastUser.includes('attempt 2 of 3')) {
          expect(req.lastUser).toContain('Transient network blip')
          expect(req.lastUser).toContain('Connected to API before timeout')
          if (!req.lastToolResult?.includes('Recorded "success"')) {
            return {
              type: 'tool_call',
              id: `tc-${++callSeq}`,
              name: 'complete_routine',
              args: {
                routineId: ids.routineId,
                runId: ids.runId,
                outcome: 'success',
                summary: 'Recovered on attempt 2.',
              },
            }
          }
          return 'Recovered cleanly on attempt 2.'
        }
      }

      if (req.lastUser.includes('Doomed task')) {
        if (!req.lastToolResult?.includes('Recorded "failed"')) {
          return {
            type: 'tool_call',
            id: `tc-${++callSeq}`,
            name: 'complete_routine',
            args: {
              routineId: ids.routineId,
              runId: ids.runId,
              outcome: 'failed',
              error: 'Persistent upstream outage',
            },
          }
        }
        return 'Still failing.'
      }

      return 'Done.'
    })
    cleanups.push(() => ai.close())

    const launched = (app = await launchApp({
      env: {
        OPENGIT_TEST_ROUTINE_RETRY_BACKOFF_MS: '300,400',
      },
    }))
    const { page } = launched
    await configureAi(page, ai.url, 'stand-in', 'openai', AI_KEY)

    const { botId, botsPage } = await createAndOpenBot(launched, 'Retry Bot')

    // Create recoverable & doomed one-off routines firing shortly
    await page.evaluate(
      async ({ id, at1, at2 }) => {
        await window.opengit.invoke('bots.createRoutine', [
          id,
          { name: 'Recoverable task', instructions: 'Sync data.', schedule: { kind: 'once', at: at1 } },
        ])
        await window.opengit.invoke('bots.createRoutine', [
          id,
          { name: 'Doomed task', instructions: 'Always fails.', schedule: { kind: 'once', at: at2 } },
        ])
      },
      { id: botId, at1: futureIsoSeconds(2), at2: futureIsoSeconds(2) },
    )

    await botsPage.getByTestId('bot-routines-toggle').click()
    await botsPage.getByTestId('bot-routines-view').waitFor()

    const recoverableRow = botsPage.locator('[data-testid="bot-routine-row"]', { hasText: 'Recoverable task' })
    const doomedRow = botsPage.locator('[data-testid="bot-routine-row"]', { hasText: 'Doomed task' })

    // Recoverable task succeeds on retry attempt 2 -> Completed
    await expect
      .poll(() => recoverableRow.getByTestId('bot-routine-status').innerText(), { timeout: 20_000 })
      .toBe('Completed')
    expect(await recoverableRow.getByTestId('bot-routine-last-summary').innerText()).toContain('Recovered on attempt 2.')

    // Doomed task exhausts all 3 attempts -> Failed with error displayed & notification recorded
    await expect
      .poll(() => doomedRow.getByTestId('bot-routine-status').innerText(), { timeout: 20_000 })
      .toBe('Failed')
    expect(await doomedRow.getByTestId('bot-routine-last-error').innerText()).toContain('Persistent upstream outage')

    // Notification bell receives the final retry-exhaustion failure notification
    await expect
      .poll(async () => {
        const text = await page.getByTestId('notification-bell').getAttribute('aria-label')
        return text ?? ''
      })
      .toMatch(/unread/i)
    await page.getByTestId('notification-bell').click()
    await expect.poll(() => page.getByTestId('notification-popover').innerText()).toContain('Routine: Doomed task')
    expect(await page.getByTestId('notification-popover').innerText()).toContain('Persistent upstream outage')
  })

  test('catches up an overdue routine once on app restart', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-routine-restart-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let callSeq = 0
    let caughtUpPrompt = ''
    const ai = await startMultiTurnAi((req) => {
      const ids = extractRoutineAndRunIds(req.lastUser)
      if (ids) {
        caughtUpPrompt = req.lastUser
        if (!req.lastToolResult?.includes('Recorded "success"')) {
          return {
            type: 'tool_call',
            id: `tc-${++callSeq}`,
            name: 'complete_routine',
            args: {
              routineId: ids.routineId,
              runId: ids.runId,
              outcome: 'success',
              summary: 'Caught up after restart.',
            },
          }
        }
        return 'Overdue routine caught up cleanly.'
      }
      return 'OK'
    })
    cleanups.push(() => ai.close())

    // Boot #1: configure AI and create a bot
    app = await launchApp({ userDataDir })
    await configureAi(app.page, ai.url, 'stand-in', 'openai', AI_KEY)
    const { botId } = await createAndOpenBot(app, 'Restart Bot')
    await app.close()
    app = null

    // Seed an overdue one-off routine directly in bots.sqlite while app is closed
    const botsDbPath = path.join(userDataDir, 'bots.sqlite')
    const db = openBotsDb(botsDbPath)
    const overdueAt = Date.now() - 10 * 60_000
    db.createRoutine({
      id: 'rtn-restart-overdue',
      botId,
      name: 'Missed while closed',
      instructions: 'Catch up once after reopen.',
      scheduleKind: 'once',
      runAt: overdueAt,
      cronExpression: null,
      enabled: true,
      nextRunAt: overdueAt,
      createdAt: overdueAt - 60_000,
      updatedAt: overdueAt - 60_000,
    })
    db.close()

    // Boot #2: startup reconciliation catches up the overdue routine once!
    app = await launchApp({ userDataDir })
    await expect
      .poll(async () => {
        const res = (await app!.page.evaluate(async (id) =>
          window.opengit.invoke('bots.listRoutines', [id]),
        botId)) as { ok: boolean; value?: BotRoutine[] }
        return res.value?.find((r) => r.id === 'rtn-restart-overdue')?.status ?? ''
      }, { timeout: 20_000 })
      .toBe('completed')

    expect(caughtUpPrompt).toContain('catch-up')
    expect(caughtUpPrompt).toContain('rtn-restart-overdue')
    expect(caughtUpPrompt).toContain('Current time:')
    expect(caughtUpPrompt).toContain('Next scheduled run: none (one-off)')
  })

  test('creates a manual (on-demand) routine, hides toggle and next run in Desktop UI, runs repeatedly on demand without retry, and rejects enable/pause', async () => {
    let callSeq = 0
    let manualRunCount = 0
    const manualPrompts: string[] = []
    let failCompleteResult = ''

    const ai = await startMultiTurnAi((req) => {
      if (req.lastUser.includes('Create a manual routine')) {
        if (!req.lastToolResult) {
          return {
            type: 'tool_call',
            id: `tc-${++callSeq}`,
            name: 'create_routine',
            args: {
              name: 'Release checklist',
              instructions: 'Run pre-release verification steps.\nEnsure build artifacts and changelog are ready.',
              schedule: { kind: 'manual' },
            },
          }
        }
        return 'Created manual routine Release checklist.'
      }

      const ids = extractRoutineAndRunIds(req.lastUser)
      if (ids && req.lastUser.includes('Release checklist')) {
        if (!req.lastToolResult) {
          manualRunCount += 1
          manualPrompts.push(req.lastUser)
          if (manualRunCount === 1) {
            return {
              type: 'tool_call',
              id: `tc-${++callSeq}`,
              name: 'complete_routine',
              args: {
                routineId: ids.routineId,
                runId: ids.runId,
                outcome: 'failed',
                error: 'Staging check failed',
                summary: 'First manual attempt hit staging timeout.',
                retryable: true,
              },
            }
          }
          return {
            type: 'tool_call',
            id: `tc-${++callSeq}`,
            name: 'complete_routine',
            args: {
              routineId: ids.routineId,
              runId: ids.runId,
              outcome: 'success',
              summary: 'Release checklist passed.',
            },
          }
        }
        if (manualRunCount === 1 && !failCompleteResult) {
          failCompleteResult = req.lastToolResult
        }
        return manualRunCount === 1 ? 'First run failed.' : 'Second run succeeded.'
      }
      return 'OK'
    })
    cleanups.push(() => ai.close())

    app = await launchApp()
    await configureAi(app.page, ai.url, 'stand-in', 'openai', AI_KEY)
    const { botId, botsPage } = await createAndOpenBot(app, 'Manual Ops Bot')

    // Create a manual routine via the bot tool
    await botsPage.getByTestId('bot-input').fill('Create a manual routine')
    await botsPage.getByTestId('bot-send').click()
    await expect
      .poll(async () => (await botsPage.getByTestId('bot-message-assistant').allInnerTexts()).join('\n'), {
        timeout: 20_000,
      })
      .toContain('Created manual routine Release checklist.')

    // Open Routines sub-view
    await botsPage.getByTestId('bot-routines-toggle').click()
    await botsPage.getByTestId('bot-routines-view').waitFor()

    const manualRow = botsPage.locator('[data-testid="bot-routine-row"]', { hasText: 'Release checklist' })
    await manualRow.waitFor()
    expect(await manualRow.getByTestId('bot-routine-status').innerText()).toBe('Active')
    expect(await manualRow.getByTestId('bot-routine-schedule').innerText()).toContain('Manual (run on demand)')
    // Toggle switch and Next run are omitted for manual routines
    expect(await manualRow.getByTestId('bot-routine-toggle').count()).toBe(0)
    expect(await manualRow.getByTestId('bot-routine-next-run').count()).toBe(0)
    // Run now, instructions expand, and Delete remain visible
    expect(await manualRow.getByTestId('bot-routine-run-now').isVisible()).toBe(true)
    expect(await manualRow.getByTestId('bot-routine-expand').isVisible()).toBe(true)
    expect(await manualRow.getByTestId('bot-routine-delete').isVisible()).toBe(true)

    const routineId = (await manualRow.getAttribute('data-routine-id')) ?? ''
    expect(routineId).toMatch(/^rtn-/)

    // setRoutineEnabled rejects manual routines without mutating state
    const toggleErr = await app.page.evaluate(
      async ({ bId, rId }) => {
        const res = (await window.opengit.invoke('bots.setRoutineEnabled', [bId, rId, false])) as {
          ok: boolean
          error?: { message: string }
        }
        return res
      },
      { bId: botId, rId: routineId },
    )
    expect(toggleErr.ok).toBe(false)
    expect(toggleErr.error?.message).toMatch(/manual/i)

    // Run now #1 -> fails with retryable: true, stays Active, records error/summary, no retry
    await manualRow.getByTestId('bot-routine-run-now').click()
    await expect
      .poll(() => manualRow.getByTestId('bot-routine-last-error').innerText(), { timeout: 20_000 })
      .toContain('Staging check failed')
    expect(await manualRow.getByTestId('bot-routine-status').innerText()).toBe('Active')
    expect(await manualRow.getByTestId('bot-routine-last-summary').innerText()).toContain(
      'First manual attempt hit staging timeout.',
    )
    expect(failCompleteResult).not.toMatch(/Retries follow fixed backoff/i)
    expect(manualPrompts[0]).toContain('Schedule: Manual (run on demand)')
    expect(manualPrompts[0]).toContain('Next scheduled run: none (manual)')
    expect(manualPrompts[0]).toContain('(attempt 1 of 1)')
    expect(manualPrompts[0]).not.toContain('Note:')

    // Run now #2 -> succeeds, stays Active
    await manualRow.getByTestId('bot-routine-run-now').click()
    await expect
      .poll(() => manualRow.getByTestId('bot-routine-last-summary').innerText(), { timeout: 20_000 })
      .toContain('Release checklist passed.')
    expect(await manualRow.getByTestId('bot-routine-status').innerText()).toBe('Active')

    // Reveal routine trigger card in chat and verify None (manual) metadata
    await botsPage.getByTestId('bot-routines-back').click()
    await botsPage.getByTestId('bot-toggle-traces').click()
    const triggerCard = botsPage.locator(`[data-testid="bot-routine-trigger"][data-routine-id="${routineId}"]`).first()
    await triggerCard.waitFor()
    const triggerDetails = triggerCard.locator('details')
    await triggerDetails.locator('summary').click()
    expect(await triggerDetails.getByTestId('bot-routine-trigger-next-run').innerText()).toBe('None (manual)')
    expect(await triggerDetails.getByTestId('bot-routine-trigger-cron').count()).toBe(0)
  })
})
