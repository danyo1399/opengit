/**
 * End-to-end tests for flat event-sourced Bot Channels (#166):
 * - Sub-bots hidden from Desktop Bots list and Remote Web Bots list
 * - Opening a root bot's Channel sub-view from header and row entry point
 * - Participant roster (owner + direct sub-bots with status), live message/lifecycle/settle events
 * - Search and message vs lifecycle filters
 * - Participant read-only/debug transcript drawer
 * - Individual sub-bot delete confirmation retaining channel history + bot.left + left participant state
 * - Root bot delete confirmation stating sub-bot count and cascading deletion
 */
import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentModelInfo } from '../src/shared/agentChat'
import type { AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { createEventBus } from '../src/main/events'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, buildDir, configureAi, launchApp, type LaunchedApp } from './harness'

const require = createRequire(import.meta.url)

let app: LaunchedApp | null = null
let browser: Browser | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await browser?.close()
  browser = null
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  await cleanupFixtures()
})

interface RecordedChatRequest {
  system: string
  messages: Array<{ role: string; text: string }>
  lastUser: string
  tools: string[]
}

type FakeAiReply =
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

async function startMultiTurnAi(reply: (req: RecordedChatRequest) => FakeAiReply) {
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
        messages?: Array<{ role?: string; content?: unknown }>
        tools?: Array<{ function?: { name?: string }; name?: string }>
        stream?: boolean
      }
      const msgs = (parsed.messages ?? []).map((m) => ({
        role: m.role ?? '',
        text: extractText(m.content),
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
      const answer: Exclude<FakeAiReply, string> =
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

describe('Bots: flat event-sourced channels (Desktop & Remote Web E2E)', () => {
  test('hides sub-bots from Desktop Bots list, streams live channel events, opens debug transcript drawer, and confirms sub-bot & root cascade deletes', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# bot channels demo\n')
      f.commit('Initial', '2026-12-20T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bot-channels-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let toolSeq = 0
    const analystOfferedToolSets: string[][] = []
    const ownerOfferedToolSets: string[][] = []
    let ownerSawAnalystSummaryViaReadChannel = false
    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (req.system.includes('You are "Channel Owner"')) {
        ownerOfferedToolSets.push([...req.tools])
        if (last?.role === 'tool') {
          if (last.text.includes('ANALYST_SETTLE_TOKEN_42')) {
            ownerSawAnalystSummaryViaReadChannel = true
            return 'Owner acknowledged Analyst completion.'
          }
          return 'Dispatched mention to Analyst.'
        }
        if (req.lastUser.includes('Call read_channel')) {
          toolSeq++
          return {
            type: 'tool_call',
            id: `call-owner-read-${toolSeq}`,
            name: 'read_channel',
            args: {},
          }
        }
        if (req.lastUser.includes('Ask Analyst')) {
          toolSeq++
          return {
            type: 'tool_call',
            id: `call-mention-${toolSeq}`,
            name: 'post_channel_message',
            args: {
              mention: '@Analyst',
              text: 'CHANNEL_TASK_TOKEN_77: review release checklist.',
            },
          }
        }
      }
      if (req.system.includes('You are "Analyst"')) {
        analystOfferedToolSets.push([...req.tools])
        if (last?.role === 'tool') {
          return 'ANALYST_SETTLE_TOKEN_42: release checklist verified.'
        }
        if (req.lastUser.includes('CHANNEL_TASK_TOKEN_77')) {
          toolSeq++
          return {
            type: 'tool_call',
            id: `call-read-${toolSeq}`,
            name: 'read_channel',
            args: {},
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

    // Create owner + 2 direct sub-bots via IPC
    const createdOwner = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [{ name: 'Channel Owner', about: 'Coordinates sub-bots.' }]),
    )) as { ok: boolean; value: { id: string; homeDir: string } }
    expect(createdOwner.ok).toBe(true)
    const ownerId = createdOwner.value.id

    const createdAnalyst = (await page.evaluate(
      (pid: string) =>
        window.opengit.invoke('bots.create', [{ name: 'Analyst', about: 'Checks releases.', parentBotId: pid }]),
      ownerId,
    )) as { ok: boolean; value: { id: string; homeDir: string } }
    expect(createdAnalyst.ok).toBe(true)
    const analystId = createdAnalyst.value.id

    const createdScribe = (await page.evaluate(
      (pid: string) =>
        window.opengit.invoke('bots.create', [{ name: 'Scribe', about: 'Writes notes.', parentBotId: pid }]),
      ownerId,
    )) as { ok: boolean; value: { id: string; homeDir: string } }
    expect(createdScribe.ok).toBe(true)
    const scribeId = createdScribe.value.id

    // 1. Desktop Bots list shows ONLY top-level Channel Owner; sub-bots are hidden from list rows.
    await page.getByTestId('toolbar-bots').click()
    await page.getByTestId('bots-list').waitFor()

    const ownerRow = page.locator(`[data-testid="bot-row"][data-bot-id="${ownerId}"]`)
    await ownerRow.waitFor()
    expect(await page.getByTestId('bot-row').count()).toBe(1)
    expect(await page.locator(`[data-testid="bot-row"][data-bot-id="${analystId}"]`).count()).toBe(0)
    expect(await page.locator(`[data-testid="bot-row"][data-bot-id="${scribeId}"]`).count()).toBe(0)
    expect(await ownerRow.getByTestId('bot-row-channel-indicator').textContent()).toContain('2')

    // 2. Open owner chat and trigger an @mention to Analyst -> live channel message + settle event.
    await ownerRow.click()
    await page.getByTestId('bot-chat-title').getByText('Channel Owner').waitFor()
    await page.getByTestId('bot-input').fill('Ask Analyst to check release')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Owner acknowledged Analyst completion.' }).waitFor({
      timeout: 15_000,
    })

    // Verify both owner and sub-bot have channel tools + direct messaging tools (#169),
    // and channel communication flowed cleanly via post_channel_message / read_channel (with no direct sub-bot-settle summary).
    expect(ownerSawAnalystSummaryViaReadChannel).toBe(true)
    expect(ownerOfferedToolSets.length).toBeGreaterThan(0)
    expect(ownerOfferedToolSets[0]).toContain('post_channel_message')
    expect(ownerOfferedToolSets[0]).toContain('read_channel')
    expect(ownerOfferedToolSets[0]).toContain('message_bot')
    expect(ownerOfferedToolSets[0]).toContain('respond_to_message')

    expect(analystOfferedToolSets.length).toBeGreaterThan(0)
    for (const offered of analystOfferedToolSets) {
      expect(offered).toContain('message_bot')
      expect(offered).toContain('respond_to_message')
      expect(offered).toContain('post_channel_message')
      expect(offered).toContain('read_channel')
    }

    const sqlite = require('node:sqlite') as {
      DatabaseSync: new (file: string) => {
        prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>> }
        close: () => void
      }
    }
    const checkDb = new sqlite.DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
    try {
      const ownerRows = checkDb.prepare('SELECT role, payload FROM bot_messages WHERE bot_id = ?').all(ownerId)
      expect(ownerRows.some((r) => String(r.payload).includes('sub-bot-settle'))).toBe(false)
      const sysWake = ownerRows.find((r) => r.role === 'system' && String(r.payload).includes('channel-settle'))
      expect(sysWake).toBeDefined()
      expect(String(sysWake!.payload)).not.toContain('ANALYST_SETTLE_TOKEN_42')
    } finally {
      checkDb.close()
    }

    // 3. Open the Channel sub-view from the root bot header button.
    await page.getByTestId('bot-channel-toggle').click()
    await page.getByTestId('bot-channel-view').waitFor()
    expect(await page.getByTestId('bot-channel-readonly-badge').textContent()).toContain('Read-only')

    // Participant roster lists Owner + Analyst + Scribe.
    const roster = page.getByTestId('bot-channel-participants')
    await expect.poll(() => roster.getByTestId('bot-channel-participant').count()).toBe(3)
    expect(await roster.textContent()).toContain('Channel Owner')
    expect(await roster.textContent()).toContain('Analyst')
    expect(await roster.textContent()).toContain('Scribe')

    // Chronological event stream contains lifecycle events, message.posted with @Analyst mention, and bot.turn.settled.
    const stream = page.getByTestId('bot-channel-events')
    await stream.locator('[data-testid="bot-channel-event"][data-event-type="message.posted"]').waitFor()
    await stream.locator('[data-testid="bot-channel-event"][data-event-type="bot.turn.settled"]').waitFor()
    expect(await stream.textContent()).toContain('CHANNEL_TASK_TOKEN_77')
    expect(await stream.textContent()).toContain('ANALYST_SETTLE_TOKEN_42')
    expect(await stream.getByTestId('bot-channel-mention').first().textContent()).toBe('@Analyst')

    // 4. Filter messages vs lifecycle & search.
    await page.getByTestId('bot-channel-filter-messages').click()
    await expect
      .poll(() => stream.locator('[data-testid="bot-channel-event"][data-event-type="bot.joined"]').count())
      .toBe(0)
    expect(await stream.locator('[data-testid="bot-channel-event"][data-event-type="message.posted"]').count()).toBe(1)

    await page.getByTestId('bot-channel-filter-lifecycle').click()
    await expect
      .poll(() => stream.locator('[data-testid="bot-channel-event"][data-event-type="message.posted"]').count())
      .toBe(0)
    expect(await stream.locator('[data-testid="bot-channel-event"][data-event-type="bot.joined"]').count()).toBeGreaterThanOrEqual(3)

    await page.getByTestId('bot-channel-filter-all').click()
    await page.getByTestId('bot-channel-search').fill('CHANNEL_TASK_TOKEN_77')
    await expect.poll(() => stream.getByTestId('bot-channel-event').count()).toBe(1)
    await page.getByTestId('bot-channel-search').fill('')
    await expect.poll(() => stream.getByTestId('bot-channel-event').count()).toBeGreaterThanOrEqual(5)

    // 5. Clicking Analyst opens its individual read-only/debug transcript drawer showing channel-only activity (no message_bot).
    const analystParticipant = page.locator(`[data-testid="bot-channel-participant"][data-bot-id="${analystId}"]`)
    await analystParticipant.locator('button.og-bots__channel-participant-btn').click()
    const drawer = page.getByTestId('bot-channel-transcript-drawer')
    await drawer.waitFor()
    expect(await drawer.getByTestId('bot-channel-drawer-name').textContent()).toBe('Analyst')
    await expect.poll(async () => (await drawer.textContent()) ?? '').toContain('ANALYST_SETTLE_TOKEN_42')
    expect((await drawer.textContent()) ?? '').not.toContain('message_bot')
    await drawer.getByTestId('bot-channel-drawer-close').click()
    await expect.poll(() => page.getByTestId('bot-channel-transcript-drawer').count()).toBe(0)

    // 6. Deleting an individual sub-bot (Analyst) asks confirmation, removes its home, appends bot.left, and retains channel history.
    await analystParticipant.getByTestId('channel-subbot-delete').click()
    const subDeleteDialog = page.getByRole('dialog')
    await subDeleteDialog.waitFor()
    expect(await subDeleteDialog.textContent()).toContain('Delete sub-bot "Analyst"?')
    expect(await subDeleteDialog.textContent()).toContain('Channel event history will be retained')
    await subDeleteDialog.getByRole('button', { name: 'Delete sub-bot' }).click()

    await expect.poll(() => existsSync(createdAnalyst.value.homeDir)).toBe(false)
    await stream.locator('[data-testid="bot-channel-event"][data-event-type="bot.left"]').waitFor()
    // Historical message & mention snapshot remain readable, and Analyst shows as left.
    expect(await stream.textContent()).toContain('CHANNEL_TASK_TOKEN_77')
    expect(await analystParticipant.getAttribute('data-status')).toBe('left')

    // 7. Deleting the root owner asks confirmation explicitly stating how many sub-bots (1 remaining: Scribe) will be deleted, and cascades deletion.
    await page.getByTestId('bot-delete').click()
    const rootDeleteDialog = page.getByRole('dialog')
    await rootDeleteDialog.waitFor()
    expect(await rootDeleteDialog.textContent()).toContain('1 sub-bot')
    await rootDeleteDialog.getByRole('button', { name: 'Delete bot' }).click()

    await expect.poll(() => existsSync(createdOwner.value.homeDir)).toBe(false)
    await expect.poll(() => existsSync(createdScribe.value.homeDir)).toBe(false)
    await expect.poll(() => page.getByTestId('bot-row').count()).toBe(0)
  })

  test('hides sub-bots from Remote Web Bots list and shows cascaded sub-bot count in root delete confirmation', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-channels-e2e-'))
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))

    const TEST_MODEL: AgentModelInfo = {
      provider: 'standin',
      providerName: 'Stand-in',
      id: 'stand-in',
      name: 'Stand-in Model',
      images: false,
    }
    const fakeBackend: AiBackend = {
      async listCatalogProviders() { return [] },
      async listAvailableModels() { return [TEST_MODEL] },
      async listChatModels() { return [TEST_MODEL] },
      async resolveModel() { return TEST_MODEL },
      async complete() { throw new Error('unused') },
      async runReadOnlyTask() { throw new Error('unused') },
      async syncSettings() {},
      async createChatSession() { throw new Error('unused') },
      shutdown() {},
    }

    const eventBus = createEventBus()
    const botsMgr = createBotsApi({
      backend: fakeBackend,
      dataDir: () => dir,
      eventBus,
    })

    const owner = await botsMgr.api.create({ name: 'Remote Owner', about: 'Top-level.' })
    const sub1 = await botsMgr.api.create({ name: 'Hidden Worker 1', about: 'Sub 1.', parentBotId: owner.id })
    const sub2 = await botsMgr.api.create({ name: 'Hidden Worker 2', about: 'Sub 2.', parentBotId: owner.id })

    const server = createRemoteWebServer({
      bots: botsMgr.api,
      getBotHomeDir: (id) => botsMgr.getBotContext(id)?.homeDir ?? null,
      eventBus,
      dataDir: () => dir,
      webDistDir: path.join(buildDir, 'remote-web'),
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    cleanups.push(async () => {
      await server.close()
      await botsMgr.shutdown()
      eventBus.dispose()
    })

    const status = await server.start()
    const { apiKey } = await server.api.generateApiKey()
    const baseUrl = status.url!

    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    await page.goto(baseUrl)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()
    await page.getByTestId('bots-list').waitFor()

    // Only top-level Remote Owner renders in the Remote Web Bots list; both sub-bots are hidden.
    await expect.poll(() => page.getByTestId('bot-row').count()).toBe(1)
    expect(await page.locator(`[data-testid="bot-row"][data-bot-id="${owner.id}"]`).count()).toBe(1)
    expect(await page.locator(`[data-testid="bot-row"][data-bot-id="${sub1.id}"]`).count()).toBe(0)
    expect(await page.locator(`[data-testid="bot-row"][data-bot-id="${sub2.id}"]`).count()).toBe(0)

    // Root bot delete confirmation in Remote Web explicitly states that 2 sub-bots will be deleted.
    const row = page.locator(`[data-testid="bot-row"][data-bot-id="${owner.id}"]`)
    await row.getByTestId('bot-row-delete-btn').click()
    const dialog = page.getByTestId('confirm-dialog')
    await dialog.waitFor()
    expect(await dialog.textContent()).toContain('2 sub-bots')
    await dialog.getByTestId('confirm-cancel').click()
  })
})
