import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { parseBotAgentsMd } from '../src/shared/bots'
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
  tools: string[]
}

type FakeAiTurnReply =
  | string
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }
  | { type: 'hold'; onConnected?: () => void }

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : ''))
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
      const tools = (parsed.tools ?? [])
        .map((t) => t.function?.name ?? t.name ?? '')
        .filter((name): name is string => Boolean(name))
      const record: RecordedChatRequest = {
        system,
        messages: msgs,
        lastUser: userMsgs.at(-1)?.text ?? '',
        tools,
      }
      requests.push(record)
      const rawReply = reply(record)
      const answer: Exclude<FakeAiTurnReply, string> =
        typeof rawReply === 'string' ? { type: 'text', text: rawReply } : rawReply

      if (answer.type === 'hold') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(': connected\n\n')
        answer.onConnected?.()
        req.on('close', () => {
          if (!res.writableEnded) res.end()
        })
        return
      }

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
          choices: [{ message: { role: 'assistant', content: answer.type === 'text' ? answer.text : '' }, finish_reason: 'stop' }],
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

describe('Bots: sub-bots and monitoring', () => {
  test('create_bot executes without approval prompts, creating child row + home folder + AGENTS.md and listing it', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# sub-bots demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-subbots-create-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let toolCalls = 0
    const toolReplies: string[] = []
    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        toolReplies.push(last.text)
        return last.text.includes('Created child sub-bot')
          ? 'Child bot created.'
          : 'Creation was denied.'
      }
      if (req.lastUser.includes('Spawn helper')) {
        toolCalls++
        return {
          type: 'tool_call',
          id: `call-create-${toolCalls}`,
          name: 'create_bot',
          args: {
            template: 'Docs Worker Template',
            name: 'Docs Worker',
            about: 'Write concise release summaries.',
          },
        }
      }
      return 'Parent idle.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    const tplRes = (await page.evaluate(() =>
      window.opengit.invoke('botTemplates.create', [
        {
          name: 'Docs Worker Template',
          about: 'Pi worker template for release summaries.',
          backend: 'pi',
          model: { provider: 'standin', id: 'stand-in' },
          assignToAllBots: true,
        },
      ]),
    )) as { ok: boolean }
    expect(tplRes.ok).toBe(true)

    const botsPage = await openBotsWindow(app)
    await botsPage.getByTestId('bots-new').click()
    const dialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await dialog.getByLabel('Name').fill('Lead Bot')
    await dialog.getByLabel('About').fill('Coordinate sub-bots.')
    await dialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Lead Bot').waitFor()

    const botsDir = path.join(userDataDir, 'bots')
    const [parentId] = await fs.readdir(botsDir)

    // create_bot runs without prompting and creates child bot with DB row, home folder, AGENTS.md, and UI listing.
    await botsPage.getByTestId('bot-input').fill('Spawn helper')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Child bot created.' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)

    const folders = await fs.readdir(botsDir)
    const childId = folders.find((id) => id !== parentId)
    expect(childId).toMatch(/^[a-z]+-[a-z]+$/)
    expect(childId!.startsWith('bot-')).toBe(false)

    const agentsMd = await fs.readFile(path.join(botsDir, childId!, 'AGENTS.md'), 'utf8')
    expect(agentsMd).toContain('\n\n## About\n\nWrite concise release summaries.')
    expect(agentsMd).not.toContain('## Profile')
    expect(agentsMd).toContain('\n\n## Sub-bots and monitoring\n\n')
    expect(agentsMd).toContain(`You are a sub-bot of "Lead Bot" (id: ${parentId}).`)
    expect(parseBotAgentsMd(agentsMd)).toMatchObject({
      id: childId,
      name: 'Docs Worker',
      parentBotId: parentId,
      about: 'Write concise release summaries.',
    })

    const sqlite = require('node:sqlite') as { DatabaseSync: new (file: string) => { prepare: (sql: string) => { get: (...args: unknown[]) => Record<string, unknown> | undefined }; close: () => void } }
    const db = new sqlite.DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
    try {
      const row = db.prepare('SELECT id, name, parent_bot_id FROM bots WHERE id = ?').get(childId)
      expect(row).toMatchObject({ id: childId, name: 'Docs Worker', parent_bot_id: parentId })
    } finally {
      db.close()
    }

    // Sub-bot is hidden from main Bots list and visible inside Lead Bot's Channel sub-view.
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${parentId}"]`).waitFor()
    expect(await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${childId}"]`).count()).toBe(0)
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${parentId}"]`).hover()
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${parentId}"]`).getByTestId('bot-row-channel-btn').click()
    await botsPage.getByTestId('bot-channel-view').waitFor()
    const childParticipant = botsPage.locator(`[data-testid="bot-channel-participant"][data-bot-id="${childId}"]`)
    await childParticipant.waitFor()
    expect(await childParticipant.textContent()).toContain('Docs Worker')
  })

  test('settled child run appends bot.turn.settled and emits durable channel-settle wake instructing read_channel (no message_bot for sub-bot)', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# notify-on-settle demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-subbots-notify-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let childId = ''
    let parentNotified = false
    const runnerOfferedTools: string[][] = []
    const coordinatorOfferedTools: string[][] = []
    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (req.system.includes('You are "Coordinator"')) {
        coordinatorOfferedTools.push([...req.tools])
        if (last?.role === 'tool') {
          if (last.text.includes('noResponse')) {
            parentNotified = true
            return 'Received summary from Runner.'
          }
          return 'Task assigned to Runner.'
        }
        if (req.lastUser.includes('Call read_channel')) {
          return {
            type: 'tool_call',
            id: 'call-owner-read-settle',
            name: 'read_channel',
            args: {},
          }
        }
        if (req.lastUser.includes('Delegate audit')) {
          return {
            type: 'tool_call',
            id: 'call-msg-child',
            name: 'post_channel_message',
            args: { text: `@${childId} Run audit check.` },
          }
        }
      }
      if (req.system.includes('You are "Runner"') && req.lastUser.includes('Run audit check.')) {
        runnerOfferedTools.push([...req.tools])
        if (last?.role !== 'tool') {
          return {
            type: 'tool_call',
            id: 'call-runner-noresp',
            name: 'respond_to_channel_message',
            args: { noResponse: true },
          }
        }
        return 'SUBBOT_PRIVATE_NOTE_99: all suites green.'
      }
      return 'Idle.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    const createdParent = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [{ name: 'Coordinator', about: 'Delegate audits.' }]),
    )) as { ok: boolean; value: { id: string } }
    const parentId = createdParent.value.id

    const createdChild = (await page.evaluate(
      (pid: string) =>
        window.opengit.invoke('bots.create', [
          { name: 'Runner', about: 'Execute audits.', parentBotId: pid },
        ]),
      parentId,
    )) as { ok: boolean; value: { id: string } }
    childId = createdChild.value.id

    await page.evaluate((pid: string) => window.opengit.invoke('bots.prompt', [pid, 'Delegate audit']), parentId)
    await expect.poll(() => parentNotified, { timeout: 20_000 }).toBe(true)

    // Under #169, both sub-bot and owner have message_bot + respond_to_message + post_channel_message + read_channel;
    // channel-triggered sub-bot turns still append bot.turn.settled and wake the owner via channel-settle.
    expect(runnerOfferedTools.length).toBeGreaterThan(0)
    for (const offered of runnerOfferedTools) {
      expect(offered).toContain('message_bot')
      expect(offered).toContain('respond_to_message')
      expect(offered).toContain('post_channel_message')
      expect(offered).toContain('read_channel')
    }
    expect(coordinatorOfferedTools[0]).toContain('message_bot')
    expect(coordinatorOfferedTools[0]).toContain('respond_to_message')
    expect(coordinatorOfferedTools[0]).toContain('post_channel_message')

    const sqlite = require('node:sqlite') as { DatabaseSync: new (file: string) => { prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>> }; close: () => void } }
    const db = new sqlite.DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
    try {
      const rows = db.prepare('SELECT role, payload FROM bot_messages WHERE bot_id = ? ORDER BY id ASC').all(parentId)
      // No direct sub-bot-settle summary system message outside the channel stream!
      expect(rows.some((r) => String(r.payload).includes('sub-bot-settle'))).toBe(false)
      const sysMsg = rows.find((r) => r.role === 'system' && String(r.payload).includes('channel-settle'))
      expect(sysMsg).toBeDefined()
      expect(String(sysMsg!.payload)).not.toContain('SUBBOT_DONE_TOKEN_99')
      const payload = JSON.parse(String(sysMsg!.payload)) as {
        origin?: { kind: string; source?: string; label?: string; channelId?: string; channelSeq?: number }
      }
      expect(payload.origin).toMatchObject({
        kind: 'system',
        source: 'channel-settle',
        label: 'Channel · Runner',
        channelId: parentId,
      })
      expect(typeof payload.origin?.channelSeq).toBe('number')

      // Canonical bot.turn.settled event in channel stream holds lifecycle-only metadata (never private assistant text).
      const channelRows = db
        .prepare('SELECT seq, type, payload FROM bot_channel_events WHERE channel_id = ? ORDER BY seq ASC')
        .all(parentId)
      const settleRow = channelRows.find((r) => r.type === 'bot.turn.settled')
      expect(settleRow).toBeDefined()
      expect(String(settleRow!.payload)).toContain('noResponse')
      expect(String(settleRow!.payload)).not.toContain('SUBBOT_PRIVATE_NOTE_99')
      expect(settleRow!.seq).toBe(payload.origin?.channelSeq)
    } finally {
      db.close()
    }

    const botsPage = await openBotsWindow(app)
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${parentId}"]`).click()
    const systemBubble = botsPage.getByTestId('bot-message-system').first()
    await systemBubble.waitFor()
    expect(await systemBubble.getAttribute('data-origin')).toBe('system')
    expect(await systemBubble.getByTestId('bot-message-origin').textContent()).toContain('System · Channel · Runner')
    expect(await systemBubble.textContent()).toContain('read_channel')
    expect(await systemBubble.textContent()).not.toContain('SUBBOT_DONE_TOKEN_99')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Received summary from Runner.' }).waitFor()
  })

  test('list_bots and bot_status report live state and stop_bot aborts a live child without approval prompts', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# monitoring demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-subbots-monitor-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let childId = ''
    let childConnected = false
    const toolReplies: string[] = []
    let parentStep = 0

    const endpoint = await startMultiTurnAi((req) => {
      if (req.system.includes('You are "Long Runner"') && req.lastUser.includes('Run long task')) {
        return {
          type: 'hold',
          onConnected: () => {
            childConnected = true
          },
        }
      }
      if (req.system.includes('You are "Monitor Lead"')) {
        const last = req.messages.at(-1)
        if (last?.role === 'tool') {
          toolReplies.push(last.text)
          if (req.lastUser.includes('Check children')) {
            if (toolReplies.filter((t) => t.includes('Found')).length >= 1 && !toolReplies.some((t) => t.includes('State:'))) {
              return { type: 'tool_call', id: 'call-status-1', name: 'bot_status', args: { botId: childId } }
            }
            return 'Checked running state.'
          }
          if (req.lastUser.includes('Stop child')) {
            return 'Child stopped.'
          }
          if (req.lastUser.includes('Confirm idle')) {
            return 'Confirmed idle.'
          }
        }
        if (req.lastUser.includes('Check children')) {
          parentStep++
          return { type: 'tool_call', id: `call-list-${parentStep}`, name: 'list_bots', args: {} }
        }
        if (req.lastUser.includes('Stop child')) {
          return { type: 'tool_call', id: 'call-stop-1', name: 'stop_bot', args: { botId: childId } }
        }
        if (req.lastUser.includes('Confirm idle')) {
          return { type: 'tool_call', id: 'call-status-2', name: 'bot_status', args: { botId: childId } }
        }
      }
      return 'OK.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    const createdParent = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [{ name: 'Monitor Lead', about: 'Monitor sub-bots.' }]),
    )) as { ok: boolean; value: { id: string } }
    const parentId = createdParent.value.id

    const createdChild = (await page.evaluate(
      (pid: string) =>
        window.opengit.invoke('bots.create', [
          { name: 'Long Runner', about: 'Run long tasks.', parentBotId: pid },
        ]),
      parentId,
    )) as { ok: boolean; value: { id: string } }
    childId = createdChild.value.id

    // Start live child run and wait until streaming connection is held open.
    await page.evaluate((cid: string) => window.opengit.invoke('bots.prompt', [cid, 'Run long task']), childId)
    await expect.poll(() => childConnected, { timeout: 15_000 }).toBe(true)

    const botsPage = await openBotsWindow(app)
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${parentId}"]`).click()

    // list_bots + bot_status run without prompting and report running.
    await botsPage.getByTestId('bot-input').fill('Check children')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Checked running state.' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(toolReplies.some((t) => t.includes('Long Runner') && t.includes('running'))).toBe(true)
    expect(toolReplies.some((t) => t.includes('State: running'))).toBe(true)

    // stop_bot runs without prompting and aborts the live child run.
    await botsPage.getByTestId('bot-input').fill('Stop child')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Child stopped.' }).waitFor()
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(toolReplies.some((t) => t.includes('Stopped live run'))).toBe(true)

    // Follow-up bot_status confirms idle.
    await botsPage.getByTestId('bot-input').fill('Confirm idle')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Confirmed idle.' }).waitFor()
    expect(toolReplies.some((t) => t.includes('State: idle'))).toBe(true)
  })

  test('top-level bot discovers a Support peer via list_bots search/section filters and messages it via message_bot without leaking private config or foreign sub-bots', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# bot discovery demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-discovery-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let supportBotId = ''
    let listReplyText = ''
    let privateSearchReplyText = ''
    let callerStep = 0

    const endpoint = await startMultiTurnAi((req) => {
      if (req.system.includes('You are "Support Desk"')) {
        const last = req.messages.at(-1)
        if (last?.role === 'tool') {
          return 'Replied to Triage Lead.'
        }
        if (req.lastUser.includes('Seed secret rule')) {
          return {
            type: 'tool_call',
            id: 'call-seed-rule',
            name: 'add_rule',
            args: { content: 'E2E_PRIVATE_RULE_SENTINEL_777 internal policy' },
          }
        }
        if (req.lastUser.includes('Please triage refund #404')) {
          return {
            type: 'tool_call',
            id: 'call-support-reply',
            name: 'respond_to_message',
            args: { text: 'Refund #404 triaged by Support Desk.' },
          }
        }
      }

      if (req.system.includes('You are "Triage Lead"')) {
        const last = req.messages.at(-1)
        if (req.lastUser.includes('Refund #404 triaged by Support Desk.')) {
          return 'Support Desk confirmed refund #404 triage.'
        }
        if (last?.role === 'tool') {
          if (callerStep === 1) {
            listReplyText = last.text
            callerStep = 2
            return {
              type: 'tool_call',
              id: 'call-list-private',
              name: 'list_bots',
              args: { scope: 'all', search: 'E2E_PRIVATE_RULE_SENTINEL_777' },
            }
          }
          if (callerStep === 2) {
            privateSearchReplyText = last.text
            callerStep = 3
            return {
              type: 'tool_call',
              id: 'call-message-support',
              name: 'message_bot',
              args: { botId: supportBotId, text: 'Please triage refund #404' },
            }
          }
          return 'Dispatched refund #404 to Support Desk.'
        }
        if (req.lastUser.includes('Find Support billing bot')) {
          callerStep = 1
          return {
            type: 'tool_call',
            id: 'call-list-support',
            name: 'list_bots',
            args: { scope: 'peers', section: 'Support', search: 'billing refund' },
          }
        }
      }
      return 'OK.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    const supportGroup = (await page.evaluate(() =>
      window.opengit.invoke('bots.createGroup', ['Support']),
    )) as { ok: boolean; value: { id: string } }
    const supportGroupId = supportGroup.value.id

    const lead = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [{ name: 'Triage Lead', about: 'Top-level coordinator.' }]),
    )) as { ok: boolean; value: { id: string } }
    const leadId = lead.value.id

    const supportDesk = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [
        { name: 'Support Desk', about: 'Handles customer billing refund tickets and escalations.' },
      ]),
    )) as { ok: boolean; value: { id: string } }
    supportBotId = supportDesk.value.id

    // Foreign sub-bot under Support Desk with matching keywords — must never be exposed to Triage Lead.
    await page.evaluate(
      (pid: string) =>
        window.opengit.invoke('bots.create', [
          { name: 'Support Foreign Sub', about: 'Handles billing refund sub-tasks.', parentBotId: pid },
        ]),
      supportBotId,
    )

    // Assign Support Desk to the Support section.
    await page.evaluate(
      ([botId, groupId]: [string, string]) => window.opengit.invoke('bots.setBotGroup', [botId, groupId]),
      [supportBotId, supportGroupId] as [string, string],
    )

    // Seed a private rule on Support Desk.
    await page.evaluate((bid: string) => window.opengit.invoke('bots.prompt', [bid, 'Seed secret rule']), supportBotId)
    await expect
      .poll(async () => {
        const res = (await page.evaluate(
          (bid: string) => window.opengit.invoke('bots.listKnowledge', [bid, { kind: 'rule' }]),
          supportBotId,
        )) as { ok: boolean; value?: Array<{ content: string }> }
        return res.value?.some((r) => r.content.includes('E2E_PRIVATE_RULE_SENTINEL_777')) ?? false
      })
      .toBe(true)

    const botsPage = await openBotsWindow(app)
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${leadId}"]`).click()

    await botsPage.getByTestId('bot-input').fill('Find Support billing bot')
    await botsPage.getByTestId('bot-input').press('Enter')

    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Support Desk confirmed refund #404 triage.' })
      .waitFor({ timeout: 20_000 })

    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)
    expect(listReplyText).toContain(`Support Desk (@support-desk / @${supportBotId})`)
    expect(listReplyText).toContain('top-level, peer')
    expect(listReplyText).toContain('section: Support')
    expect(listReplyText).toContain('Handles customer billing refund tickets')
    expect(listReplyText).not.toContain('Support Foreign Sub')
    expect(listReplyText).not.toContain('E2E_PRIVATE_RULE_SENTINEL_777')
    expect(privateSearchReplyText).toContain('No bots matched (scope: "all", search: "E2E_PRIVATE_RULE_SENTINEL_777").')
  })

  test('top-level bot uses list_bots -> get_bot to fetch full >500-char about and live status without leaking private rules or foreign sub-bot existence', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# get_bot demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-get-bot-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let supportBotId = ''
    let foreignSubId = ''
    let listReplyText = ''
    let getSupportReplyText = ''
    let getForeignReplyText = ''
    let getMissingReplyText = ''
    let callerStep = 0

    const endpoint = await startMultiTurnAi((req) => {
      if (req.system.includes('You are "Support Desk"')) {
        const last = req.messages.at(-1)
        if (last?.role === 'tool') return 'Done.'
        if (req.lastUser.includes('Seed secret rule')) {
          return {
            type: 'tool_call',
            id: 'call-seed-secret',
            name: 'add_rule',
            args: { content: 'E2E_GET_BOT_SECRET_RULE_888 confidential' },
          }
        }
        if (req.lastUser.includes('Handle refund #909')) {
          return {
            type: 'tool_call',
            id: 'call-reply-909',
            name: 'respond_to_message',
            args: { text: 'Refund #909 handled after full profile check.' },
          }
        }
      }

      if (req.system.includes('You are "Triage Lead"')) {
        const last = req.messages.at(-1)
        if (req.lastUser.includes('Refund #909 handled after full profile check.')) {
          return 'Confirmed Support Desk handled refund #909.'
        }
        if (last?.role === 'tool') {
          if (callerStep === 1) {
            listReplyText = last.text
            callerStep = 2
            return {
              type: 'tool_call',
              id: 'call-get-support',
              name: 'get_bot',
              args: { botId: '@support-desk' },
            }
          }
          if (callerStep === 2) {
            getSupportReplyText = last.text
            callerStep = 3
            return {
              type: 'tool_call',
              id: 'call-get-foreign',
              name: 'get_bot',
              args: { botId: foreignSubId },
            }
          }
          if (callerStep === 3) {
            getForeignReplyText = last.text
            callerStep = 4
            return {
              type: 'tool_call',
              id: 'call-get-missing',
              name: 'get_bot',
              args: { botId: 'bot-nonexistent88' },
            }
          }
          if (callerStep === 4) {
            getMissingReplyText = last.text
            callerStep = 5
            return {
              type: 'tool_call',
              id: 'call-msg-support',
              name: 'message_bot',
              args: { botId: '@support-desk', text: 'Handle refund #909' },
            }
          }
          return 'Dispatched refund #909 after inspecting full profile.'
        }
        if (req.lastUser.includes('Inspect Support Desk profile')) {
          callerStep = 1
          return {
            type: 'tool_call',
            id: 'call-list-peers',
            name: 'list_bots',
            args: { scope: 'peers', section: 'Support' },
          }
        }
      }
      return 'OK.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    const supportGroup = (await page.evaluate(() =>
      window.opengit.invoke('bots.createGroup', ['Support']),
    )) as { ok: boolean; value: { id: string } }
    const supportGroupId = supportGroup.value.id

    const lead = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [{ name: 'Triage Lead', about: 'Top-level coordinator.' }]),
    )) as { ok: boolean; value: { id: string } }
    const leadId = lead.value.id

    const fullAbout = `Handles enterprise billing refunds and escalations. ${'B'.repeat(540)} E2E_FULL_ABOUT_TAIL_909`
    const supportDesk = (await page.evaluate(
      (about: string) =>
        window.opengit.invoke('bots.create', [{ name: 'Support Desk', about }]),
      fullAbout,
    )) as { ok: boolean; value: { id: string } }
    supportBotId = supportDesk.value.id

    const foreignSub = (await page.evaluate(
      (pid: string) =>
        window.opengit.invoke('bots.create', [
          { name: 'Hidden Support Sub', about: 'Private sub-bot.', parentBotId: pid },
        ]),
      supportBotId,
    )) as { ok: boolean; value: { id: string } }
    foreignSubId = foreignSub.value.id

    await page.evaluate(
      ([botId, groupId]: [string, string]) => window.opengit.invoke('bots.setBotGroup', [botId, groupId]),
      [supportBotId, supportGroupId] as [string, string],
    )

    // Seed private rule on Support Desk.
    await page.evaluate((bid: string) => window.opengit.invoke('bots.prompt', [bid, 'Seed secret rule']), supportBotId)
    await expect
      .poll(async () => {
        const res = (await page.evaluate(
          (bid: string) => window.opengit.invoke('bots.listKnowledge', [bid, { kind: 'rule' }]),
          supportBotId,
        )) as { ok: boolean; value?: Array<{ content: string }> }
        return res.value?.some((r) => r.content.includes('E2E_GET_BOT_SECRET_RULE_888')) ?? false
      })
      .toBe(true)

    const botsPage = await openBotsWindow(app)
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${leadId}"]`).click()

    await botsPage.getByTestId('bot-input').fill('Inspect Support Desk profile')
    await botsPage.getByTestId('bot-input').press('Enter')

    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Confirmed Support Desk handled refund #909.' })
      .waitFor({ timeout: 20_000 })

    // Zero approval prompts.
    expect(await botsPage.getByTestId('bot-approval').count()).toBe(0)

    // list_bots truncated preview omits the tail beyond 500 chars; get_bot returns full untruncated about + section + kind + relationship!
    expect(listReplyText).toContain(`Support Desk (@support-desk / @${supportBotId})`)
    expect(listReplyText).not.toContain('E2E_FULL_ABOUT_TAIL_909')

    expect(getSupportReplyText).toContain(`Bot "Support Desk" (@support-desk / @${supportBotId})`)
    expect(getSupportReplyText).toContain(`- ID: ${supportBotId}`)
    expect(getSupportReplyText).toContain(`- Handles: @support-desk / @${supportBotId}`)
    expect(getSupportReplyText).toContain('- Kind: top-level (depth 0)')
    expect(getSupportReplyText).toContain('- Relationship: peer')
    expect(getSupportReplyText).toContain(`- Section: Support (${supportGroupId})`)
    expect(getSupportReplyText).toContain('E2E_FULL_ABOUT_TAIL_909')
    expect(getSupportReplyText).not.toContain('E2E_GET_BOT_SECRET_RULE_888')

    // Foreign sub-bot and nonexistent bot return indistinguishable errors without leaking foreign sub-bot details.
    expect(getForeignReplyText).toBe(`Bot "${foreignSubId}" was not found or is not visible to this bot.`)
    expect(getMissingReplyText).toBe('Bot "bot-nonexistent88" was not found or is not visible to this bot.')
    expect(getForeignReplyText).not.toContain('Hidden Support Sub')
  })
})
