import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

const require = createRequire(import.meta.url)

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await cleanupFixtures()
})

interface RecordedChatRequest {
  system: string
  messages: Array<{ role: string; text: string; toolCallId?: string }>
  lastUser: string
  allText: string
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
      const tools = (parsed.tools ?? [])
        .map((t) => t.function?.name ?? t.name ?? '')
        .filter((name): name is string => Boolean(name))
      const record: RecordedChatRequest = {
        system,
        messages: msgs,
        lastUser: userMsgs.at(-1)?.text ?? '',
        allText: msgs.map((m) => `${m.role}:${m.text}`).join('\n'),
        tools,
      }
      requests.push(record)
      const rawReply = reply(record)
      const answer: Exclude<FakeAiTurnReply, string> =
        typeof rawReply === 'string' ? { type: 'text', text: rawReply } : rawReply

      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      if (answer.type === 'tool_call') {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${requests.length}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'stand-in',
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
        )
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${requests.length}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'stand-in',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          })}\n\n`,
        )
        res.end('data: [DONE]\n\n')
        return
      }

      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${requests.length}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'stand-in',
          choices: [{ index: 0, delta: { role: 'assistant', content: answer.text }, finish_reason: null }],
        })}\n\n`,
      )
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${requests.length}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'stand-in',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`,
      )
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Direct bot-to-bot messaging with required responses E2E (issue #169)', () => {
  test('supports direct parent <-> sub-bot task/question/answer/result exchange with reminder enforcement, quotedMessageId, and zero automatic settle messages', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# direct messaging responses e2e\n')
      f.commit('Initial', '2026-12-28T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-direct-msg-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let subId = ''
    let siblingId = ''
    let sawReminderOnSub = false
    let siblingRejectionText = ''
    let parentClosedFinalResult = false
    let taskInboundMsgId = 0
    let questionInboundMsgId = 0
    let answerInboundMsgId = 0
    let callSeq = 0

    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (req.system.includes('You are "Lead Coordinator"')) {
        if (last?.role === 'tool') {
          if (last.text.toLowerCase().includes('no response')) {
            parentClosedFinalResult = true
            return 'Release confirmed and closed cleanly.'
          }
          return 'Coordinator step finished.'
        }
        if (req.lastUser.includes('START_DIRECT_RELEASE')) {
          return {
            type: 'tool_call',
            id: `call-${++callSeq}`,
            name: 'message_bot',
            args: { botId: subId, text: 'DIRECT_TASK: prepare release v9' },
          }
        }
        if (req.lastUser.includes('CLARIFY_QUESTION: target staging or prod?')) {
          const m = /message #(\d+)/.exec(req.lastUser)
          if (m) questionInboundMsgId = Number(m[1])
          return {
            type: 'tool_call',
            id: `call-${++callSeq}`,
            name: 'respond_to_message',
            args: {
              text: 'CLARIFY_ANSWER: deploy to staging only.',
              ...(questionInboundMsgId ? { quotedMessageId: questionInboundMsgId } : {}),
            },
          }
        }
        if (req.lastUser.includes('FINAL_RESULT: v9 deployed to staging')) {
          return {
            type: 'tool_call',
            id: `call-${++callSeq}`,
            name: 'respond_to_message',
            args: { noResponse: true },
          }
        }
      }

      if (req.system.includes('You are "Release Worker"')) {
        if (last?.role === 'tool') {
          if (last.text.toLowerCase().includes('post_channel_message')) {
            siblingRejectionText = last.text
            return {
              type: 'tool_call',
              id: `call-${++callSeq}`,
              name: 'respond_to_message',
              args: {
                text: 'CLARIFY_QUESTION: target staging or prod?',
                ...(taskInboundMsgId ? { quotedMessageId: taskInboundMsgId } : {}),
              },
            }
          }
          return 'Release Worker turn complete.'
        }
        // Reminder fired by Pi SDK agent_before_settle when Release Worker returned plain text!
        if (req.lastUser.includes('Reminder (1/2)') && req.lastUser.includes('respond_to_message')) {
          sawReminderOnSub = true
          // First verify sub-bot cannot message_bot a sibling (rejected server-side), then answer parent via respond_to_message!
          return {
            type: 'tool_call',
            id: `call-${++callSeq}`,
            name: 'message_bot',
            args: { botId: siblingId, text: 'Forbidden sibling DM' },
          }
        }
        if (req.lastUser.includes('DIRECT_TASK: prepare release v9')) {
          const m = /message #(\d+)/.exec(req.lastUser)
          if (m) taskInboundMsgId = Number(m[1])
          // Deliberately return ONLY plain text first -> Pi SDK agent_before_settle MUST remind instead of settling!
          return 'Plain note in own transcript without calling respond_to_message.'
        }
        if (req.lastUser.includes('CLARIFY_ANSWER: deploy to staging only.')) {
          const m = /message #(\d+)/.exec(req.lastUser)
          if (m) answerInboundMsgId = Number(m[1])
          return {
            type: 'tool_call',
            id: `call-${++callSeq}`,
            name: 'respond_to_message',
            args: {
              text: 'FINAL_RESULT: v9 deployed to staging',
              ...(answerInboundMsgId ? { quotedMessageId: answerInboundMsgId } : {}),
            },
          }
        }
      }

      return 'Idle.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    const createdParent = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [{ name: 'Lead Coordinator', about: 'Coordinates releases.' }]),
    )) as { ok: boolean; value: { id: string } }
    const parentId = createdParent.value.id

    const createdSub = (await page.evaluate(
      (pid: string) =>
        window.opengit.invoke('bots.create', [{ name: 'Release Worker', about: 'Executes releases.', parentBotId: pid }]),
      parentId,
    )) as { ok: boolean; value: { id: string } }
    subId = createdSub.value.id

    const createdSibling = (await page.evaluate(
      (pid: string) =>
        window.opengit.invoke('bots.create', [{ name: 'Other Worker', about: 'Sibling worker.', parentBotId: pid }]),
      parentId,
    )) as { ok: boolean; value: { id: string } }
    siblingId = createdSibling.value.id

    // Start the full A -> B -> A -> B -> A exchange!
    await page.evaluate((pid: string) => window.opengit.invoke('bots.prompt', [pid, 'START_DIRECT_RELEASE']), parentId)

    await expect.poll(() => parentClosedFinalResult, { timeout: 25_000 }).toBe(true)
    expect(sawReminderOnSub).toBe(true)
    expect(siblingRejectionText).toMatch(/channel owner|post_channel_message/i)

    // Verify SQLite state: zero automatic settle messages, zero channel message.posted/bot.turn.settled, valid quotes, clean transcripts.
    const sqlite = require('node:sqlite') as {
      DatabaseSync: new (file: string) => {
        prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>> }
        close: () => void
      }
    }
    const db = new sqlite.DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
    try {
      const parentRows = db.prepare('SELECT id, role, kind, payload FROM bot_messages WHERE bot_id = ? ORDER BY id ASC').all(parentId)
      expect(parentRows.some((r) => r.role === 'system')).toBe(false)
      expect(parentRows.some((r) => String(r.payload).includes('sub-bot-settle'))).toBe(false)
      expect(parentRows.some((r) => String(r.payload).includes('channel-settle'))).toBe(false)
      expect(parentRows.some((r) => String(r.payload).includes('Plain note in own transcript'))).toBe(false)

      const finalResultRow = parentRows.find((r) => String(r.payload).includes('FINAL_RESULT: v9 deployed to staging'))
      expect(finalResultRow).toBeDefined()
      const finalPayload = JSON.parse(String(finalResultRow!.payload)) as {
        origin?: { kind: string; botId?: string; channelId?: string }
        chain?: { hops: number }
        quote?: { excerpt: string; sourceBotId?: string; authorBotId?: string }
      }
      expect(finalPayload.origin).toMatchObject({ kind: 'bot', botId: subId })
      expect(finalPayload.origin?.channelId).toBeUndefined()
      expect(finalPayload.chain?.hops).toBe(4)
      expect(finalPayload.quote?.excerpt).toContain('CLARIFY_ANSWER: deploy to staging only.')

      // Sub-bot transcript has ONLY the real inbound direct messages (internal reminder custom_message never polluted user rows).
      const subUserRows = db.prepare("SELECT payload FROM bot_messages WHERE bot_id = ? AND role = 'user'").all(subId)
      expect(subUserRows).toHaveLength(2)
      expect(subUserRows.some((r) => String(r.payload).includes('Reminder (1/2)'))).toBe(false)

      // Sibling bot was never woken.
      expect(db.prepare('SELECT id FROM bot_messages WHERE bot_id = ?').all(siblingId)).toHaveLength(0)

      // Zero channel message.posted or bot.turn.settled events!
      const chRows = db
        .prepare("SELECT type FROM bot_channel_events WHERE channel_id = ? AND type IN ('message.posted', 'bot.turn.settled')")
        .all(parentId)
      expect(chRows).toHaveLength(0)
    } finally {
      db.close()
    }

    // Verify Desktop UI shows direct replies with attribution and quotes, and ZERO system settle bubbles!
    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${parentId}"]`).click()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Release confirmed and closed cleanly.' }).waitFor()
    expect(await botsPage.getByTestId('bot-message-system').count()).toBe(0)
    const botOriginMessages = botsPage.locator('[data-testid="bot-message-user"][data-origin="bot"]')
    await expect.poll(() => botOriginMessages.count()).toBe(2)
    expect(await botOriginMessages.last().textContent()).toContain('FINAL_RESULT: v9 deployed to staging')
  })

  test('supports persistent monitoring sub-bot routine: silent settle when clean and explicit direct alert to parent on failure', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# monitoring sub-bot e2e\n')
      f.commit('Initial', '2026-12-28T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-monitor-sub-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let parentId = ''
    let monitorId = ''
    let simulateFailure = false
    let setupComplete = false
    let cleanRoutineCompleted = false
    let parentHandledAlert = false
    let callSeq = 0

    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (req.system.includes('You are "Ops Parent"')) {
        if (last?.role === 'tool') {
          if (last.text.toLowerCase().includes('no response')) {
            if (req.allText.includes('MONITOR_READY')) setupComplete = true
            if (req.allText.includes('ALERT_PR_169_FAILED')) parentHandledAlert = true
            return 'Ops Parent acknowledged.'
          }
          return 'Ops Parent delegated setup.'
        }
        if (req.lastUser.includes('SETUP_MONITOR')) {
          return {
            type: 'tool_call',
            id: `ops-${++callSeq}`,
            name: 'message_bot',
            args: { botId: monitorId, text: 'CONFIGURE_PR_MONITOR' },
          }
        }
        if (req.lastUser.includes('MONITOR_READY') || req.lastUser.includes('ALERT_PR_169_FAILED')) {
          return {
            type: 'tool_call',
            id: `ops-${++callSeq}`,
            name: 'respond_to_message',
            args: { noResponse: true },
          }
        }
      }

      if (req.system.includes('You are "PR Monitor"')) {
        if (last?.role === 'tool') {
          if (last.text.includes('Created routine') || last.text.includes('routineId')) {
            if (req.allText.includes('CONFIGURE_PR_MONITOR') && !req.allText.includes('MONITOR_READY')) {
              return {
                type: 'tool_call',
                id: `mon-${++callSeq}`,
                name: 'respond_to_message',
                args: { text: 'MONITOR_READY: PR routine created.' },
              }
            }
          }
          if (last.text.includes('delivered and woke the target bot')) {
            const routineMatch = /routineId[^a-zA-Z0-9_-]+([a-zA-Z0-9_-]+)/.exec(req.allText)
            const runMatch = /runId[^a-zA-Z0-9_-]+([a-zA-Z0-9_-]+)/.exec(req.allText)
            if (routineMatch && runMatch) {
              return {
                type: 'tool_call',
                id: `mon-${++callSeq}`,
                name: 'complete_routine',
                args: {
                  routineId: routineMatch[1],
                  runId: runMatch[1],
                  outcome: 'success',
                  summary: 'Alerted parent of PR failure.',
                },
              }
            }
          }
          if (last.text.includes('completed') || last.text.includes('success')) {
            if (!simulateFailure) cleanRoutineCompleted = true
            return 'Routine finished.'
          }
          return 'PR Monitor ready.'
        }

        if (req.lastUser.includes('CONFIGURE_PR_MONITOR')) {
          return {
            type: 'tool_call',
            id: `mon-${++callSeq}`,
            name: 'create_routine',
            args: {
              name: 'PR Pipeline Watch',
              instructions: 'RUN_PR_PIPELINE_CHECK',
              schedule: { kind: 'cron', expression: '0 9 * * *' },
            },
          }
        }

        if (req.lastUser.includes('RUN_PR_PIPELINE_CHECK')) {
          if (simulateFailure) {
            return {
              type: 'tool_call',
              id: `mon-${++callSeq}`,
              name: 'message_bot',
              args: { botId: parentId, text: 'ALERT_PR_169_FAILED: CI build failed on main.' },
            }
          }
          const routineMatch = /routineId[^a-zA-Z0-9_-]+([a-zA-Z0-9_-]+)/.exec(req.lastUser)
          const runMatch = /runId[^a-zA-Z0-9_-]+([a-zA-Z0-9_-]+)/.exec(req.lastUser)
          if (routineMatch && runMatch) {
            return {
              type: 'tool_call',
              id: `mon-${++callSeq}`,
              name: 'complete_routine',
              args: {
                routineId: routineMatch[1],
                runId: runMatch[1],
                outcome: 'success',
                summary: 'All PR pipelines green.',
              },
            }
          }
          cleanRoutineCompleted = true
          return 'All green, staying silent.'
        }
      }

      return 'Idle.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    const createdParent = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [{ name: 'Ops Parent', about: 'Oversees monitors.' }]),
    )) as { ok: boolean; value: { id: string } }
    parentId = createdParent.value.id

    const createdMonitor = (await page.evaluate(
      (pid: string) =>
        window.opengit.invoke('bots.create', [{ name: 'PR Monitor', about: 'Monitors PR pipelines.', parentBotId: pid }]),
      parentId,
    )) as { ok: boolean; value: { id: string } }
    monitorId = createdMonitor.value.id

    // 1. Parent sends direct setup task -> sub-bot creates routine and explicitly responds -> parent closes silently.
    await page.evaluate((pid: string) => window.opengit.invoke('bots.prompt', [pid, 'SETUP_MONITOR']), parentId)
    await expect.poll(() => setupComplete, { timeout: 20_000 }).toBe(true)

    const listedRoutines = (await page.evaluate(
      (bid: string) => window.opengit.invoke('bots.listRoutines', [bid]),
      monitorId,
    )) as { ok: boolean; value: Array<{ id: string; name: string }> }
    expect(listedRoutines.ok && listedRoutines.value.length === 1).toBe(true)
    const routineId = listedRoutines.value[0].id

    const sqlite = require('node:sqlite') as {
      DatabaseSync: new (file: string) => {
        prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>> }
        close: () => void
      }
    }
    const countParentMessages = () => {
      const db = new sqlite.DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
      try {
        return db.prepare('SELECT id, role, payload FROM bot_messages WHERE bot_id = ?').all(parentId)
      } finally {
        db.close()
      }
    }
    const parentCountAfterSetup = countParentMessages().length

    // 2. Run 1 (clean check): routine settles silently with ZERO reminders, ZERO parent messages, ZERO channel events!
    simulateFailure = false
    await page.evaluate(
      ([bid, rid]) => window.opengit.invoke('bots.runRoutineNow', [bid, rid]),
      [monitorId, routineId] as const,
    )
    await expect.poll(() => cleanRoutineCompleted, { timeout: 20_000 }).toBe(true)
    await new Promise((r) => setTimeout(r, 300))

    expect(countParentMessages().length).toBe(parentCountAfterSetup)
    expect(endpoint.requests.some((r) => r.lastUser.includes('Reminder ('))).toBe(false)

    // 3. Run 2 (failure detected): sub-bot explicitly calls message_bot to parent -> parent wakes & handles alert!
    simulateFailure = true
    await page.evaluate(
      ([bid, rid]) => window.opengit.invoke('bots.runRoutineNow', [bid, rid]),
      [monitorId, routineId] as const,
    )
    await expect.poll(() => parentHandledAlert, { timeout: 20_000 }).toBe(true)

    const verifyDb = new sqlite.DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
    try {
      const parentRows = verifyDb.prepare('SELECT role, payload FROM bot_messages WHERE bot_id = ?').all(parentId)
      expect(parentRows.some((r) => r.role === 'system')).toBe(false)
      expect(parentRows.some((r) => String(r.payload).includes('ALERT_PR_169_FAILED'))).toBe(true)
      const chRows = verifyDb
        .prepare("SELECT type FROM bot_channel_events WHERE channel_id = ? AND type IN ('message.posted', 'bot.turn.settled')")
        .all(parentId)
      expect(chRows).toHaveLength(0)
      // Persistent monitoring sub-bot is NOT auto-deleted!
      expect(verifyDb.prepare('SELECT id FROM bots WHERE id = ?').all(monitorId)).toHaveLength(1)
    } finally {
      verifyDb.close()
    }

    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${parentId}"]`).click()
    await botsPage.locator('[data-testid="bot-message-user"][data-origin="bot"]').filter({ hasText: 'ALERT_PR_169_FAILED' }).waitFor()
    expect(await botsPage.getByTestId('bot-message-system').count()).toBe(0)
  })

  test('direct reply settles silently on parent with zero acknowledgement loop, zero reciprocal wait task, and accurate Tasks view (issue #194)', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# direct reply semantics e2e\n')
      f.commit('Initial', '2026-12-29T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-direct-reply-194-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let subId = ''
    let subWakeCount = 0
    let parentHandledReply = false
    let parentSawDirectReplyPrompt = ''
    let parentSawDirectReplySystem = ''
    let callSeq = 0

    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (req.system.includes('You are "Main Coordinator"')) {
        if (last?.role === 'tool') {
          return 'Delegated task to specialist.'
        }
        if (req.lastUser.includes('START_NO_LOOP_TASK')) {
          return {
            type: 'tool_call',
            id: `c194-${++callSeq}`,
            name: 'message_bot',
            args: { botId: subId, text: 'CHECK_REPO_HEALTH' },
          }
        }
        if (req.lastUser.includes('HEALTH_REPORT_ALL_GREEN')) {
          parentHandledReply = true
          parentSawDirectReplyPrompt = req.lastUser
          parentSawDirectReplySystem = req.system
          // Plain assistant text ONLY — NO respond_to_message call!
          return 'All repository checks passed.'
        }
      }

      if (req.system.includes('You are "Health Sub"')) {
        if (last?.role === 'tool') {
          return 'Sent health report to Main Coordinator.'
        }
        if (req.lastUser.includes('CHECK_REPO_HEALTH')) {
          subWakeCount++
          return {
            type: 'tool_call',
            id: `c194-${++callSeq}`,
            name: 'respond_to_message',
            args: { text: 'HEALTH_REPORT_ALL_GREEN: 0 warnings, 0 errors.' },
          }
        }
      }

      return 'Idle.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    const createdParent = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [{ name: 'Main Coordinator', about: 'Coordinates specialists.' }]),
    )) as { ok: boolean; value: { id: string } }
    const parentId = createdParent.value.id

    const createdSub = (await page.evaluate(
      (pid: string) =>
        window.opengit.invoke('bots.create', [{ name: 'Health Sub', about: 'Checks repository health.', parentBotId: pid }]),
      parentId,
    )) as { ok: boolean; value: { id: string } }
    subId = createdSub.value.id

    await page.evaluate((pid: string) => window.opengit.invoke('bots.prompt', [pid, 'START_NO_LOOP_TASK']), parentId)
    await expect.poll(() => parentHandledReply, { timeout: 25_000 }).toBe(true)

    // Wait briefly to confirm no reminder continuation or second sub-bot wake occurs!
    await page.waitForTimeout(400)
    expect(subWakeCount).toBe(1)
    expect(endpoint.requests.some((r) => r.lastUser.includes('Reminder ('))).toBe(false)

    // Verify direct reply prompt wrapper & persona guidance
    expect(parentSawDirectReplyPrompt).toContain('[Direct reply from bot "Health Sub"')
    expect(parentSawDirectReplyPrompt).toMatch(/in reply to your message #\d+/)
    expect(parentSawDirectReplyPrompt).toContain('No acknowledgement required.')
    expect(parentSawDirectReplySystem).toContain('## Active turn: direct reply from a bot')
    expect(parentSawDirectReplySystem).toContain('No acknowledgement or `respond_to_message` call is required')

    // Verify Tasks API & SQLite: original wait task completed 'replied', ZERO reciprocal wait task on sub-bot, zero ack message!
    const parentTasks = (await page.evaluate(
      (bid: string) => window.opengit.invoke('bots.listTasks', [bid, { includeTerminal: true }]),
      parentId,
    )) as { ok: boolean; value: { activeCount: number; tasks: Array<{ kind: string; status: string; outcome: string | null }> } }
    expect(parentTasks.ok).toBe(true)
    expect(parentTasks.value.activeCount).toBe(0)
    expect(parentTasks.value.tasks).toHaveLength(1)
    expect(parentTasks.value.tasks[0]).toMatchObject({ kind: 'direct_wait', status: 'completed', outcome: 'replied' })

    const subTasks = (await page.evaluate(
      (bid: string) => window.opengit.invoke('bots.listTasks', [bid, { includeTerminal: true }]),
      subId,
    )) as { ok: boolean; value: { activeCount: number; tasks: unknown[] } }
    expect(subTasks.ok).toBe(true)
    expect(subTasks.value.activeCount).toBe(0)
    expect(subTasks.value.tasks).toHaveLength(0)

    const sqlite = require('node:sqlite') as {
      DatabaseSync: new (file: string) => {
        prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>> }
        close: () => void
      }
    }
    const db = new sqlite.DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
    try {
      const parentOutgoing = db
        .prepare("SELECT payload FROM bot_messages WHERE bot_id = ? AND json_extract(payload, '$.kind') = 'outgoing_bot_message'")
        .all(parentId)
      expect(parentOutgoing).toHaveLength(1)
      expect(JSON.parse(String(parentOutgoing[0].payload)).directKind).toBe('request')

      const waitRows = db.prepare('SELECT id, owner_bot_id, status, outcome FROM bot_wait_tasks').all()
      expect(waitRows).toHaveLength(1)
      expect(waitRows[0]).toMatchObject({ owner_bot_id: parentId, status: 'completed', outcome: 'replied' })
      // Internal waitTaskId never leaked into model-visible prompts!
      expect(parentSawDirectReplyPrompt).not.toContain(String(waitRows[0].id))
      expect(parentSawDirectReplySystem).not.toContain(String(waitRows[0].id))
    } finally {
      db.close()
    }

    // Verify Desktop UI: parent shows final assistant answer & only 1 outgoing bubble, and Tasks view shows completed task with no failed/waiting tasks.
    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${parentId}"]`).click()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'All repository checks passed.' }).waitFor()
    expect(await botsPage.getByTestId('bot-message-outgoing').count()).toBe(1)
  })
})
