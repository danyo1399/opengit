import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { parseBotAgentsMd } from '../src/shared/bots'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, configureAi, launchApp, type LaunchedApp } from './harness'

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
  test('create_bot requires approval, denies cleanly, then creates child row + home folder + AGENTS.md and lists it', async () => {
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
            name: 'Docs Worker',
            profile: 'Write concise release summaries.',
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

    await page.getByTestId('toolbar-bots').click()
    await page.getByTestId('bots-new').click()
    const dialog = page.getByRole('dialog', { name: 'New bot' })
    await dialog.getByLabel('Name').fill('Lead Bot')
    await dialog.getByLabel('Profile').fill('Coordinate sub-bots.')
    await dialog.getByRole('button', { name: 'Create bot' }).click()
    await page.getByTestId('bot-chat-title').getByText('Lead Bot').waitFor()

    const botsDir = path.join(userDataDir, 'bots')
    const [parentId] = await fs.readdir(botsDir)

    // 1. First invocation: deny -> no child bot created.
    await page.getByTestId('bot-input').fill('Spawn helper attempt 1')
    await page.getByTestId('bot-input').press('Enter')
    const approvalCard1 = page.getByTestId('bot-approval').first()
    await approvalCard1.waitFor()
    expect(await approvalCard1.textContent()).toContain('Lead Bot')
    expect(await approvalCard1.textContent()).toContain('create_bot')
    await approvalCard1.getByTestId('bot-deny').click()
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Creation was denied.' }).waitFor()
    expect(await fs.readdir(botsDir)).toEqual([parentId])

    // 2. Second invocation: allow -> child bot created with DB row, home folder, AGENTS.md, and UI listing.
    await page.getByTestId('bot-input').fill('Spawn helper attempt 2')
    await page.getByTestId('bot-input').press('Enter')
    const approvalCard2 = page.getByTestId('bot-approval').first()
    await approvalCard2.waitFor()
    await approvalCard2.getByTestId('bot-allow').click()
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Child bot created.' }).waitFor()

    const folders = await fs.readdir(botsDir)
    const childId = folders.find((id) => id !== parentId)
    expect(childId).toMatch(/^docs-worker-[0-9a-f]{6}$/)

    const agentsMd = await fs.readFile(path.join(botsDir, childId!, 'AGENTS.md'), 'utf8')
    expect(agentsMd).toContain('\n\n## Profile\n\nWrite concise release summaries.')
    expect(parseBotAgentsMd(agentsMd)).toMatchObject({
      id: childId,
      name: 'Docs Worker',
      parentBotId: parentId,
      profile: 'Write concise release summaries.',
    })

    const sqlite = require('node:sqlite') as { DatabaseSync: new (file: string) => { prepare: (sql: string) => { get: (...args: unknown[]) => Record<string, unknown> | undefined }; close: () => void } }
    const db = new sqlite.DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
    try {
      const row = db.prepare('SELECT id, name, parent_bot_id FROM bots WHERE id = ?').get(childId)
      expect(row).toMatchObject({ id: childId, name: 'Docs Worker', parent_bot_id: parentId })
    } finally {
      db.close()
    }

    await page.getByTestId('bot-back').click()
    const childRow = page.locator(`[data-testid="bot-row"][data-bot-id="${childId}"]`)
    await childRow.waitFor()
    expect(await childRow.getAttribute('data-parent-bot-id')).toBe(parentId)
    expect(await childRow.getByTestId('bot-parent-badge').textContent()).toContain('Sub-bot of Lead Bot')
  })

  test('settled child run auto-notifies its parent with a system-origin summary message', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# notify-on-settle demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-subbots-notify-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let childId = ''
    let parentNotified = false
    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (req.system.includes('You are "Coordinator"')) {
        if (last?.role === 'tool') {
          return 'Task assigned to Runner.'
        }
        if (req.lastUser.includes('SUBBOT_DONE_TOKEN_99')) {
          parentNotified = true
          return 'Received summary from Runner.'
        }
        if (req.lastUser.includes('Delegate audit')) {
          return {
            type: 'tool_call',
            id: 'call-msg-child',
            name: 'message_bot',
            args: { botId: childId, text: 'Run audit check.' },
          }
        }
      }
      if (req.system.includes('You are "Runner"') && req.lastUser.includes('Run audit check.')) {
        return 'SUBBOT_DONE_TOKEN_99: all suites green.'
      }
      return 'Idle.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    const createdParent = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [{ name: 'Coordinator', profile: 'Delegate audits.' }]),
    )) as { ok: boolean; value: { id: string } }
    const parentId = createdParent.value.id

    const createdChild = (await page.evaluate(
      (pid: string) =>
        window.opengit.invoke('bots.create', [
          { name: 'Runner', profile: 'Execute audits.', parentBotId: pid },
        ]),
      parentId,
    )) as { ok: boolean; value: { id: string } }
    childId = createdChild.value.id

    await page.evaluate((pid: string) => window.opengit.invoke('bots.prompt', [pid, 'Delegate audit']), parentId)
    await expect.poll(() => parentNotified, { timeout: 20_000 }).toBe(true)

    const sqlite = require('node:sqlite') as { DatabaseSync: new (file: string) => { prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>> }; close: () => void } }
    const db = new sqlite.DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
    try {
      const rows = db.prepare('SELECT role, payload FROM bot_messages WHERE bot_id = ? ORDER BY id ASC').all(parentId)
      const sysMsg = rows.find((r) => r.role === 'system' && String(r.payload).includes('SUBBOT_DONE_TOKEN_99'))
      expect(sysMsg).toBeDefined()
      const payload = JSON.parse(String(sysMsg!.payload)) as { origin?: { kind: string; source?: string; label?: string } }
      expect(payload.origin).toMatchObject({ kind: 'system', source: 'sub-bot-settle', label: 'Sub-bot Runner' })
    } finally {
      db.close()
    }

    await page.getByTestId('toolbar-bots').click()
    await page.locator(`[data-testid="bot-row"][data-bot-id="${parentId}"]`).click()
    const systemBubble = page.getByTestId('bot-message-system').first()
    await systemBubble.waitFor()
    expect(await systemBubble.getAttribute('data-origin')).toBe('system')
    expect(await systemBubble.getByTestId('bot-message-origin').textContent()).toContain('System · Sub-bot Runner')
    expect(await systemBubble.textContent()).toContain('SUBBOT_DONE_TOKEN_99')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Received summary from Runner.' }).waitFor()
  })

  test('list_bots and bot_status report live state without approval, and stop_bot aborts a live child behind approval', async () => {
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
      window.opengit.invoke('bots.create', [{ name: 'Monitor Lead', profile: 'Monitor sub-bots.' }]),
    )) as { ok: boolean; value: { id: string } }
    const parentId = createdParent.value.id

    const createdChild = (await page.evaluate(
      (pid: string) =>
        window.opengit.invoke('bots.create', [
          { name: 'Long Runner', profile: 'Run long tasks.', parentBotId: pid },
        ]),
      parentId,
    )) as { ok: boolean; value: { id: string } }
    childId = createdChild.value.id

    // Start live child run and wait until streaming connection is held open.
    await page.evaluate((cid: string) => window.opengit.invoke('bots.prompt', [cid, 'Run long task']), childId)
    await expect.poll(() => childConnected, { timeout: 15_000 }).toBe(true)

    await page.getByTestId('toolbar-bots').click()
    await page.locator(`[data-testid="bot-row"][data-bot-id="${parentId}"]`).click()

    // list_bots + bot_status run without prompting and report running.
    await page.getByTestId('bot-input').fill('Check children')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Checked running state.' }).waitFor()
    expect(await page.getByTestId('bot-approval').count()).toBe(0)
    expect(toolReplies.some((t) => t.includes('Long Runner') && t.includes('running'))).toBe(true)
    expect(toolReplies.some((t) => t.includes('State: running'))).toBe(true)

    // stop_bot prompts for approval -> allow -> aborts live child run.
    await page.getByTestId('bot-input').fill('Stop child')
    await page.getByTestId('bot-input').press('Enter')
    const stopCard = page.getByTestId('bot-approval').first()
    await stopCard.waitFor()
    expect(await stopCard.textContent()).toContain('stop_bot')
    await stopCard.getByTestId('bot-allow').click()
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Child stopped.' }).waitFor()
    expect(toolReplies.some((t) => t.includes('Stopped live run'))).toBe(true)

    // Follow-up bot_status confirms idle.
    await page.getByTestId('bot-input').fill('Confirm idle')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Confirmed idle.' }).waitFor()
    expect(toolReplies.some((t) => t.includes('State: idle'))).toBe(true)
  })
})
