import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import type { AgentModelInfo } from '../src/shared/agentChat'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, launchApp, openBotsWindow, type LaunchedApp } from './harness'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const buildDir = path.resolve(__dirname, '../out')

let app: LaunchedApp | null = null
let browser: Browser | null = null
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  await browser?.close()
  browser = null
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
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
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: { role: 'assistant', content: answer.text }, finish_reason: null }],
            })}\n\n`,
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
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const REMOTE_MODEL: AgentModelInfo = {
  provider: 'openai',
  id: 'gpt-4o',
  name: 'GPT-4o',
  reasoning: false,
  images: false,
}

function createStaticRemoteBackend(): AiBackend {
  return {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [REMOTE_MODEL]
    },
    async listChatModels() {
      return [REMOTE_MODEL]
    },
    async resolveModel() {
      return REMOTE_MODEL
    },
    async complete() {
      return { text: '', model: REMOTE_MODEL }
    },
    async runReadOnlyTask() {
      return { text: '', model: REMOTE_MODEL }
    },
    async syncSettings() {},
    shutdown() {},
    async createChatSession(sessionOpts): Promise<AgentChatSessionHandle> {
      const listeners = new Set<(event: never) => void>()
      return {
        get model() {
          return REMOTE_MODEL
        },
        get isStreaming() {
          return false
        },
        get sessionFile() {
          return sessionOpts.sessionFile
        },
        subscribe(listener) {
          listeners.add(listener as never)
          return () => listeners.delete(listener as never)
        },
        async prepareAttachments() {
          return { images: [], text: '', shown: [] }
        },
        async prompt() {},
        async steer() {},
        clearQueue() {},
        async abort() {},
        async setModel() {
          return REMOTE_MODEL
        },
        async syncModel() {},
        dispose() {},
      }
    },
  }
}

describe('message_bot quoted replies and cross-bot quote rendering E2E (issue #168)', () => {
  test('renders cross-bot quoted replies with accurate attribution and non-jumpable sender-local IDs in Desktop while preserving same-transcript user quote jump', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# quoted message_bot e2e\n')
      f.commit('Initial', '2026-12-28T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-quote-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let botAId = ''
    let botBId = ''
    let architectUserMsgId = 0
    let reviewerInboundMsgId = 0

    const endpointA = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        if (last.text.toLowerCase().includes('no response')) {
          return 'Received Reviewer approval.'
        }
        return 'Forwarded quoted request to Reviewer.'
      }
      if (req.lastUser.includes('Original spec: deploy on Friday.')) {
        return 'Noted the Friday deploy spec.'
      }
      if (req.lastUser.includes('Forward spec to Reviewer')) {
        return {
          type: 'tool_call',
          id: 'call-quote-a-to-b',
          name: 'message_bot',
          args: {
            botId: botBId,
            text: 'Please review Friday deploy.',
            quotedMessageId: architectUserMsgId,
          },
        }
      }
      if (req.lastUser.includes('Approved for Friday.')) {
        return {
          type: 'tool_call',
          id: 'call-quote-a-close',
          name: 'respond_to_message',
          args: { noResponse: true },
        }
      }
      return 'Architect idle reply.'
    })
    cleanups.push(() => endpointA.close())

    const endpointB = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        return 'Sent quoted approval back to Architect.'
      }
      if (req.lastUser.includes('Please review Friday deploy.')) {
        const match = /\[Message from bot "Architect" \(id: [^,]+, message #(\d+), hop 1\/5\):\]/.exec(req.lastUser)
        if (match) {
          reviewerInboundMsgId = Number(match[1])
          return {
            type: 'tool_call',
            id: 'call-quote-b-to-a',
            name: 'respond_to_message',
            args: {
              text: 'Approved for Friday.',
              quotedMessageId: reviewerInboundMsgId,
            },
          }
        }
      }
      return 'Reviewer reply.'
    })
    cleanups.push(() => endpointB.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    const saved = await page.evaluate(
      (cfg: { urlA: string; urlB: string; key: string }) =>
        window.opengit.invoke('app.updateSettings', [
          {
            ai: {
              providers: [
                {
                  id: 'quote-a-ai',
                  name: 'Quote A AI',
                  kind: 'custom',
                  enabled: true,
                  api: 'openai-completions',
                  baseUrl: cfg.urlA,
                  apiKey: cfg.key,
                  models: [{ id: 'model-a', name: 'Model A', images: false }],
                },
                {
                  id: 'quote-b-ai',
                  name: 'Quote B AI',
                  kind: 'custom',
                  enabled: true,
                  api: 'openai-completions',
                  baseUrl: cfg.urlB,
                  apiKey: cfg.key,
                  models: [{ id: 'model-b', name: 'Model B', images: false }],
                },
              ],
              defaultModel: { provider: 'quote-a-ai', id: 'model-a' },
              chatModel: null,
            },
          },
        ]) as Promise<unknown>,
      { urlA: endpointA.url, urlB: endpointB.url, key: AI_KEY },
    )
    expect(saved).toMatchObject({ ok: true })

    const createdA = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [
        { name: 'Architect', about: '', model: { provider: 'quote-a-ai', id: 'model-a' } },
      ]),
    )) as { ok: boolean; value: { id: string } }
    const createdB = (await page.evaluate(() =>
      window.opengit.invoke('bots.create', [
        { name: 'Reviewer', about: '', model: { provider: 'quote-b-ai', id: 'model-b' } },
      ]),
    )) as { ok: boolean; value: { id: string } }
    expect(createdA.ok && createdB.ok).toBe(true)
    botAId = createdA.value.id
    botBId = createdB.value.id

    // Step 1: Send the initial user message to Architect and capture its persisted SQLite message ID.
    await page.evaluate(
      (id: string) => window.opengit.invoke('bots.prompt', [id, 'Original spec: deploy on Friday.']),
      botAId,
    )
    const sqlite = require('node:sqlite') as {
      DatabaseSync: new (file: string) => {
        prepare: (sql: string) => { all: (...args: unknown[]) => Array<Record<string, unknown>> }
        close: () => void
      }
    }
    await expect
      .poll(() => {
        const db = new sqlite.DatabaseSync(path.join(userDataDir, 'bots.sqlite'))
        try {
          const rows = db.prepare('SELECT id, role, payload FROM bot_messages WHERE bot_id = ? ORDER BY id ASC').all(botAId)
          const userRow = rows.find((r) => String(r.payload).includes('Original spec: deploy on Friday.'))
          const assistantRow = rows.find((r) => r.role === 'assistant' && String(r.payload).includes('Noted the Friday deploy spec.'))
          if (userRow && assistantRow) {
            architectUserMsgId = Number(userRow.id)
            return true
          }
          return false
        } finally {
          db.close()
        }
      }, { timeout: 15_000 })
      .toBe(true)

    // Step 2: Tell Architect to forward with quotedMessageId -> Reviewer receives quote + message #id -> Reviewer replies quoting that message #id!
    await page.evaluate(
      (id: string) => window.opengit.invoke('bots.prompt', [id, 'Forward spec to Reviewer']),
      botAId,
    )

    await expect.poll(() => reviewerInboundMsgId, { timeout: 15_000 }).toBeGreaterThan(0)
    await expect
      .poll(
        () => endpointA.requests.some((r) => r.lastUser.includes('Approved for Friday.')),
        { timeout: 15_000 },
      )
      .toBe(true)

    // Verify Reviewer's prompt received the user-attributed cross-bot quote and local message ID.
    const reviewerPrompt = endpointB.requests.find((r) => r.lastUser.includes('Please review Friday deploy.'))!
    expect(reviewerPrompt.lastUser).toContain(
      `[Message from bot "Architect" (id: ${botAId}, message #${reviewerInboundMsgId}, hop 1/5):]`,
    )
    expect(reviewerPrompt.lastUser).toContain(
      `[Replying to earlier message from the user (sender message #${architectUserMsgId}):]`,
    )
    expect(reviewerPrompt.lastUser).toContain('> Original spec: deploy on Friday.')

    // Verify Architect's reply prompt received "you (the assistant)" relative attribution for its own quoted message.
    const architectReplyPrompt = endpointA.requests.find((r) => r.lastUser.includes('Approved for Friday.'))!
    expect(architectReplyPrompt.lastUser).toContain(
      `[Replying to earlier message from you (the assistant) (sender message #${reviewerInboundMsgId}):]`,
    )
    expect(architectReplyPrompt.lastUser).toContain('> Please review Friday deploy.')

    // Step 3: Open Desktop Bots window -> inspect Reviewer transcript!
    const botsPage = await openBotsWindow(app)
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${botBId}"]`).click()

    const reviewerInboundQuote = botsPage.getByTestId('bot-message-quote').first()
    await reviewerInboundQuote.waitFor()
    expect(await reviewerInboundQuote.textContent()).toContain('You')
    expect(await reviewerInboundQuote.textContent()).toContain('Original spec: deploy on Friday.')
    expect(await reviewerInboundQuote.getAttribute('data-quote-jumpable')).toBe('false')
    expect(await reviewerInboundQuote.evaluate((el) => el.tagName)).toBe('DIV')

    // Verify existing same-transcript user quote still renders as a clickable BUTTON and jumps cleanly!
    const reviewerAssistant = botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Sent quoted approval back to Architect.' })
    await reviewerAssistant.waitFor()
    await reviewerAssistant.hover()
    await reviewerAssistant.getByTestId('bot-quote-btn').click()
    await botsPage.getByTestId('bot-composer-quote').waitFor()
    await botsPage.getByTestId('bot-input').fill('Same-chat user quote follow-up')
    await botsPage.getByTestId('bot-send').click()

    const sameChatQuote = botsPage.locator(
      '[data-testid="bot-message-user"][data-origin="user"] [data-testid="bot-message-quote"][data-quote-jumpable="true"]',
    )
    await sameChatQuote.waitFor()
    expect(await sameChatQuote.evaluate((el) => el.tagName)).toBe('BUTTON')
    expect(await sameChatQuote.textContent()).toContain('Reviewer')
    await sameChatQuote.click()
    await expect
      .poll(async () =>
        (await botsPage.locator('.og-bots__row--highlight').count()) > 0,
      )
      .toBe(true)

    // Step 4: Switch to Architect transcript -> verify Reviewer's bot-origin quote shows "Architect" & non-jumpable DIV!
    await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${botAId}"]`).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Architect').waitFor()

    const architectInboundQuote = botsPage.locator(
      `[data-testid="bot-message-user"][data-origin="bot"] [data-testid="bot-message-quote"]`,
    )
    await architectInboundQuote.waitFor()
    expect(await architectInboundQuote.textContent()).toContain('Architect')
    expect(await architectInboundQuote.textContent()).toContain('Please review Friday deploy.')
    expect(await architectInboundQuote.getAttribute('data-quote-jumpable')).toBe('false')
    expect(await architectInboundQuote.evaluate((el) => el.tagName)).toBe('DIV')
  })

  test('renders cross-bot quote attribution and non-jumpable sender-local IDs in Remote Web with zero CSP violations', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-quote-e2e-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })
    const bots = createBotsApi({
      backend: createStaticRemoteBackend(),
      dataDir: () => dataDir,
      queues,
      eventBus,
    })

    const alpha = await bots.api.create({ name: 'Alpha', about: '', model: { provider: REMOTE_MODEL.provider, id: REMOTE_MODEL.id } })
    const beta = await bots.api.create({ name: 'Beta', about: '', model: { provider: REMOTE_MODEL.provider, id: REMOTE_MODEL.id } })
    const gamma = await bots.api.create({ name: 'Gamma', about: '', model: { provider: REMOTE_MODEL.provider, id: REMOTE_MODEL.id } })

    // Rename Gamma so we verify live current name resolution over the stored snapshot!
    await bots.api.update(gamma.id, { name: 'Gamma Renamed', about: '' })

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    const betaAssistantId = db.insertMessage(
      beta.id,
      { kind: 'assistant', text: 'Local Beta answer to jump to', thinking: '', streaming: false },
      1000,
    )
    // 1. Cross-bot quote of user message (sender-local ID from Alpha -> NOT jumpable)
    db.insertMessage(
      beta.id,
      {
        kind: 'user',
        text: 'Check user quote',
        origin: { kind: 'bot', botId: alpha.id, botName: 'Alpha' },
        chain: { chainId: 'c1', hops: 1, path: [alpha.id, beta.id] },
        quote: {
          messageId: '41',
          author: 'user',
          excerpt: 'User original directive',
          sourceBotId: alpha.id,
          sourceBotName: 'Alpha',
        },
      },
      1100,
    )
    // 2. Cross-bot quote of Gamma (live renamed -> should show "Gamma Renamed")
    db.insertMessage(
      beta.id,
      {
        kind: 'user',
        text: 'Check renamed bot quote',
        origin: { kind: 'bot', botId: alpha.id, botName: 'Alpha' },
        chain: { chainId: 'c2', hops: 1, path: [alpha.id, beta.id] },
        quote: {
          messageId: '42',
          author: 'bot',
          excerpt: 'Gamma security verdict',
          sourceBotId: alpha.id,
          sourceBotName: 'Alpha',
          authorBotId: gamma.id,
          authorBotName: 'Gamma',
        },
      },
      1200,
    )
    // 3. Cross-bot quote of a deleted bot (snapshot fallback -> should show "Deleted Helper")
    db.insertMessage(
      beta.id,
      {
        kind: 'user',
        text: 'Check deleted bot quote',
        origin: { kind: 'bot', botId: alpha.id, botName: 'Alpha' },
        chain: { chainId: 'c3', hops: 1, path: [alpha.id, beta.id] },
        quote: {
          messageId: '43',
          author: 'bot',
          excerpt: 'Archived findings',
          sourceBotId: alpha.id,
          sourceBotName: 'Alpha',
          authorBotId: 'bot-deleted999',
          authorBotName: 'Deleted Helper',
        },
      },
      1300,
    )
    // 4. Legacy same-transcript user quote (no sourceBotId -> MUST remain jumpable BUTTON!)
    db.insertMessage(
      beta.id,
      {
        kind: 'user',
        text: 'Same chat user follow-up',
        quote: {
          messageId: String(betaAssistantId),
          author: 'bot',
          excerpt: 'Local Beta answer to jump to',
        },
      },
      1400,
    )
    db.close()

    const server = createRemoteWebServer({
      dataDir: () => dataDir,
      bots: bots.api,
      getBotHomeDir: (botId) => bots.getBotContext(botId)?.homeDir ?? null,
      eventBus,
      webDistDir: path.join(buildDir, 'remote-web'),
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    cleanups.push(async () => {
      await server.close()
      queues.shutdown()
      bots.shutdown()
      eventBus.dispose()
      sharedDb.close()
    })

    const status = await server.start()
    const { apiKey } = await server.api.generateApiKey()

    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()

    const cspViolations: string[] = []
    page.on('console', (msg) => {
      if (/content security policy/i.test(msg.text())) cspViolations.push(msg.text())
    })
    await page.addInitScript(() => {
      ;(window as unknown as { __cspViolations: string[] }).__cspViolations = []
      window.addEventListener('securitypolicyviolation', (event) => {
        ;(window as unknown as { __cspViolations: string[] }).__cspViolations.push(
          `${event.violatedDirective}: ${event.blockedURI}`,
        )
      })
    })

    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()

    const betaRow = page.locator(`[data-testid="bot-row"][data-bot-id="${beta.id}"]`)
    await betaRow.waitFor()
    await betaRow.locator('.rw-bot-row__btn').click()

    await expect.poll(() => page.getByTestId('bot-message-quote').count()).toBe(4)

    // Cross-bot quotes: non-jumpable DIVs with accurate attribution (You, Gamma Renamed, Deleted Helper).
    const qUser = page.locator('[data-testid="bot-message-quote"][data-quote-message-id="41"]')
    expect(await qUser.evaluate((el) => el.tagName)).toBe('DIV')
    expect(await qUser.getAttribute('data-quote-jumpable')).toBe('false')
    expect(await qUser.locator('.rw-quote-block__author').textContent()).toBe('You')
    expect(await qUser.locator('.rw-quote-block__excerpt').textContent()).toBe('User original directive')

    const qRenamed = page.locator('[data-testid="bot-message-quote"][data-quote-message-id="42"]')
    expect(await qRenamed.evaluate((el) => el.tagName)).toBe('DIV')
    expect(await qRenamed.getAttribute('data-quote-jumpable')).toBe('false')
    expect(await qRenamed.locator('.rw-quote-block__author').textContent()).toBe('Gamma Renamed')

    const qDeleted = page.locator('[data-testid="bot-message-quote"][data-quote-message-id="43"]')
    expect(await qDeleted.evaluate((el) => el.tagName)).toBe('DIV')
    expect(await qDeleted.getAttribute('data-quote-jumpable')).toBe('false')
    expect(await qDeleted.locator('.rw-quote-block__author').textContent()).toBe('Deleted Helper')

    // Legacy same-transcript quote: clickable BUTTON that jumps & highlights local assistant message!
    const qLocal = page.locator(`[data-testid="bot-message-quote"][data-quote-message-id="${betaAssistantId}"]`)
    expect(await qLocal.evaluate((el) => el.tagName)).toBe('BUTTON')
    expect(await qLocal.getAttribute('data-quote-jumpable')).toBe('true')
    expect(await qLocal.locator('.rw-quote-block__author').textContent()).toBe('Beta')
    await qLocal.click()
    await expect.poll(async () => (await page.locator('.rw-msg-row--highlight').count()) > 0).toBe(true)

    const domCsp = await page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations)
    expect([...cspViolations, ...domCsp]).toEqual([])
  })
})
