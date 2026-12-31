/**
 * End-to-end tests for outgoing direct bot-to-bot messages (Issue #180):
 * - Desktop Electron E2E: outgoing card rendering (recipient name/avatar, Markdown,
 *   attachments, quote, timestamp, delivery status, copy/pin/quote actions), visibility
 *   with Show thinking & tool calls OFF, zero duplicate linked tool chip when ON,
 *   failed sends remaining tool errors, noResponse: true creating no outgoing card,
 *   in-chat search, read-only Channel participant transcript drawer rendering,
 *   and New conversation clearing.
 * - Remote Web E2E: outgoing card rendering (delivered + queued, live renamed recipient
 *   vs deleted snapshot fallback, Markdown, quote, sanitized stored image attachment,
 *   timestamp, copy/pin/quote actions, search, live SSE event), no duplicate linked
 *   tool chip, failed send tool error, New conversation clearing, and zero CSP violations.
 */
import { mkdirSync, promises as fs, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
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
import { botAttachmentThumbnailUrl } from '../src/shared/bots'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, buildDir, configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

// Valid 1x1 PNG image for attachment preview verification.
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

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
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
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
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

const REMOTE_MODEL: AgentModelInfo = {
  provider: 'openai',
  id: 'gpt-4o',
  name: 'GPT-4o',
  reasoning: false,
  images: true,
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

describe('Outgoing direct bot messages E2E (Issue #180)', () => {
  test(
    'Desktop E2E: renders outgoing direct message cards with recipient, Markdown, quote, attachments, delivery status, actions, search, no duplicate tool chip, failed tool error, channel drawer read-only view, and New conversation clearing',
    async () => {
      const fixture = await createFixture(async (f) => {
        await f.write('README.md', '# outgoing direct bot messages e2e\n')
        f.commit('Initial', '2026-12-29T00:00:00Z')
      })
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-outgoing-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      let parentId = ''
      let subId = ''
      let parentQuoteMsgId = 0
      let storedAttId = ''
      let parentPhase = 0
      let subReplied = false
      let parentClosedReply = false

      const endpoint = await startMultiTurnAi((req) => {
        const last = req.messages.at(-1)
        if (req.system.includes('You are "Worker Sub"')) {
          if (last?.role === 'tool') {
            subReplied = true
            return 'Sent direct response back to Parent Coordinator.'
          }
          return {
            type: 'tool_call',
            id: 'call-sub-reply-1',
            name: 'respond_to_message',
            args: {
              text: 'Sub-bot **verified** the release image and `v2.1` checks.',
            },
          }
        }

        // Parent Coordinator turns:
        if (req.lastUser.includes('Sub-bot **verified**')) {
          if (last?.role === 'tool') {
            parentClosedReply = true
            return 'Worker Sub confirmed release readiness.'
          }
          return {
            type: 'tool_call',
            id: 'call-parent-no-resp',
            name: 'respond_to_message',
            args: { noResponse: true },
          }
        }

        if (req.lastUser.includes('DISPATCH_OUTGOING_TEST')) {
          if (last?.role === 'tool') {
            if (parentPhase === 1) {
              parentPhase = 2
              // Second call fails (nonexistent target) -> must remain a visible tool error with no outgoing bubble!
              return {
                type: 'tool_call',
                id: 'call-parent-fail-1',
                name: 'message_bot',
                args: {
                  botId: 'bot-doesnotexist',
                  text: 'This send should fail cleanly.',
                },
              }
            }
            return 'Dispatched direct task to Worker Sub.'
          }
          parentPhase = 1
          return {
            type: 'tool_call',
            id: 'call-parent-send-1',
            name: 'message_bot',
            args: {
              botId: subId,
              text: 'Standing constraint: check **release-v2.1** with `pnpm test` and inspect the screenshot.',
              quotedMessageId: parentQuoteMsgId,
              attachments: [{ attachmentId: storedAttId }],
            },
          }
        }

        return 'Noted.'
      })
      cleanups.push(() => endpoint.close())

      app = await launchApp({ openPath: fixture.dir, userDataDir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

      // Create Parent Coordinator and direct Worker Sub via IPC (creates channel & avatars cleanly).
      const createdParent = (await page.evaluate(() =>
        window.opengit.invoke('bots.create', [{ name: 'Parent Coordinator', about: 'Top-level release coordinator.' }]),
      )) as { ok: boolean; value: { id: string; homeDir: string } }
      expect(createdParent.ok).toBe(true)
      parentId = createdParent.value.id

      const createdSub = (await page.evaluate(
        (pid: string) =>
          window.opengit.invoke('bots.create', [
            {
              name: 'Worker Sub',
              about: 'Direct sub-bot worker.',
              parentBotId: pid,
              avatarColor: 'teal',
              avatarEmoji: '🦊',
            },
          ]),
        parentId,
      )) as { ok: boolean; value: { id: string; homeDir: string } }
      expect(createdSub.ok).toBe(true)
      subId = createdSub.value.id

      // Seed a stored PNG attachment and an earlier quotable user message on Parent Coordinator.
      const dbPath = path.join(userDataDir, 'bots.sqlite')
      const botsDb = openBotsDb(dbPath)
      const now = Date.now()
      const parentAttDir = path.join(userDataDir, 'bots', parentId, 'attachments')
      mkdirSync(parentAttDir, { recursive: true })
      const imgFile = path.join(parentAttDir, '0001-release-shot.png')
      writeFileSync(imgFile, TINY_PNG_BYTES)
      storedAttId = 'att-e2e-shot-180'
      botsDb.insertAttachment({
        id: storedAttId,
        botId: parentId,
        messageId: null,
        storedName: '0001-release-shot.png',
        storedPath: imgFile,
        originalPath: imgFile,
        originalName: 'release-shot.png',
        mimeType: 'image/png',
        sizeBytes: TINY_PNG_BYTES.length,
        kind: 'image',
        extractionStatus: 'done',
        extractionError: null,
        extractedText: '',
        imageDescription: 'Release dashboard screenshot',
        thumbnailPath: imgFile,
        createdAt: now - 1000,
      })
      parentQuoteMsgId = botsDb.insertMessage(
        parentId,
        { kind: 'user', text: 'Original constraint from user: verify release-v2.1', origin: { kind: 'user' } },
        now - 500,
      )
      botsDb.close()

      // Open Bots window and open Parent Coordinator.
      const botsPage = await openBotsWindow(app)
      const parentListRow = botsPage.locator(`[data-testid="bot-row"][data-bot-id="${parentId}"]`)
      await parentListRow.waitFor()
      await parentListRow.click()
      await botsPage.getByTestId('bot-chat-title').getByText('Parent Coordinator').waitFor()

      // Send prompt that triggers message_bot (success) + message_bot (error) + sub-bot reply + noResponse closure.
      await botsPage.getByTestId('bot-input').fill('DISPATCH_OUTGOING_TEST')
      await botsPage.getByTestId('bot-input').press('Enter')

      // Wait for full round-trip: outgoing card + sub-bot reply + parent noResponse closure.
      await expect.poll(() => subReplied && parentClosedReply, { timeout: 25_000 }).toBe(true)

      // 1. Outgoing bubble is visible by default (Show thinking & tool calls is OFF)!
      const outgoingCard = botsPage.getByTestId('bot-message-outgoing')
      await expect.poll(() => outgoingCard.count(), { timeout: 10_000 }).toBe(1)

      await expect.poll(() => outgoingCard.getByTestId('bot-outgoing-recipient').textContent()).toContain('To Worker Sub')
      expect(await outgoingCard.getByTestId('bot-outgoing-avatar').textContent()).toContain('🦊')
      expect(await outgoingCard.getByTestId('bot-outgoing-status').textContent()).toContain('Delivered')
      expect(await outgoingCard.getByTestId('bot-outgoing-body').locator('strong').textContent()).toBe('release-v2.1')
      expect(await outgoingCard.getByTestId('bot-outgoing-body').locator('code').textContent()).toBe('pnpm test')
      expect(await outgoingCard.getByTestId('bot-message-quote').getAttribute('data-quote-jumpable')).toBe('true')
      expect(await outgoingCard.getByTestId('bot-message-quote').textContent()).toContain('Original constraint from user')
      expect(await outgoingCard.getByTestId('chat-message-image-preview').count()).toBe(1)
      expect(await outgoingCard.getByTestId('bot-message-time').count()).toBe(1)
      expect(await outgoingCard.getByTestId('bot-copy-btn').count()).toBe(1)

      // 2. Pin the outgoing message and verify pin indicator appears!
      await outgoingCard.hover()
      await outgoingCard.getByTestId('bot-pin-btn').click()
      await expect.poll(() => outgoingCard.getByTestId('bot-message-pinned-indicator').count()).toBe(1)

      // 3. Quote the outgoing message and verify composer quote preview activates!
      await outgoingCard.hover()
      await outgoingCard.getByTestId('bot-quote-btn').click()
      await expect.poll(() => botsPage.getByTestId('bot-composer-quote').count()).toBe(1)
      await botsPage.getByTestId('bot-composer-quote-clear').click()

      // 4. In-chat search finds the outgoing message by recipient name and body text!
      await botsPage.getByTestId('bot-search-toggle').click()
      await botsPage.getByTestId('bot-search-input').fill('Worker Sub')
      await expect.poll(() => botsPage.getByTestId('bot-search-result').count(), { timeout: 10_000 }).toBeGreaterThanOrEqual(1)
      await botsPage.getByTestId('bot-search-close').click()

      // 5. Toggle Show thinking & tool calls ON:
      //    - NO duplicate tool chip for the successful `message_bot` to Worker Sub!
      //    - Failed `message_bot` to `bot-doesnotexist` IS visible as an error tool card!
      //    - `respond_to_message({ noResponse: true })` created NO second outgoing card!
      await botsPage.getByTestId('bot-toggle-traces').click()
      await expect.poll(() => botsPage.getByTestId('bot-tool').count(), { timeout: 10_000 }).toBeGreaterThanOrEqual(1)
      const toolTexts = await botsPage.getByTestId('bot-tool').allTextContents()
      expect(toolTexts.some((t) => t.includes('bot-doesnotexist'))).toBe(true)
      expect(toolTexts.some((t) => t.includes('Standing constraint: check'))).toBe(false)
      expect(await botsPage.getByTestId('bot-message-outgoing').count()).toBe(1)

      // 6. Open Members sub-view -> click Worker Sub -> read-only participant transcript drawer!
      await botsPage.getByTestId('bot-members-toggle').click()
      await botsPage.getByTestId('bot-members-view').waitFor()
      const subParticipantRow = botsPage.locator(`[data-testid="bot-team-participant"][data-bot-id="${subId}"]`)
      await subParticipantRow.waitFor()
      await subParticipantRow.click()

      const drawer = botsPage.getByTestId('bot-team-transcript-drawer')
      await drawer.waitFor()
      const drawerOutgoing = drawer.getByTestId('bot-message-outgoing')
      await expect.poll(() => drawerOutgoing.count(), { timeout: 10_000 }).toBe(1)
      expect(await drawerOutgoing.getByTestId('bot-outgoing-recipient').textContent()).toContain('To Parent Coordinator')
      expect(await drawerOutgoing.getByTestId('bot-outgoing-body').locator('strong').textContent()).toBe('verified')
      expect(await drawerOutgoing.getByTestId('bot-outgoing-status').textContent()).toContain('Delivered')
      expect(await drawerOutgoing.getByTestId('bot-copy-btn').count()).toBe(1)
      // Read-only suppression: pin & quote buttons must NOT render in drawer, and linked respond_to_message tool chip is suppressed!
      expect(await drawerOutgoing.getByTestId('bot-pin-btn').count()).toBe(0)
      expect(await drawerOutgoing.getByTestId('bot-quote-btn').count()).toBe(0)
      const drawerToolTexts = await drawer.getByTestId('bot-tool').allTextContents()
      expect(drawerToolTexts.some((t) => t.includes('respond_to_message'))).toBe(false)

      // Close drawer and return to chat view (Members -> Team -> Chat).
      await botsPage.getByTestId('bot-team-drawer-close').click()
      await botsPage.getByTestId('bot-members-back').click()
      await botsPage.getByTestId('bot-team-view').waitFor()
      await botsPage.getByTestId('bot-team-back').click()
      await botsPage.getByTestId('bot-chat-title').getByText('Parent Coordinator').waitFor()

      // 7. New conversation clears outgoing direct message rows and pins cleanly (FR-8)!
      await botsPage.getByTestId('bot-menu').click()
      await botsPage.getByRole('menuitem', { name: /New conversation/i }).click()
      await botsPage.getByRole('dialog').getByRole('button', { name: 'New conversation' }).click()
      await botsPage.getByTestId('bot-new-conversation-empty-state').waitFor({ timeout: 10_000 })
      expect(await botsPage.getByTestId('bot-message-outgoing').count()).toBe(0)
    },
    90_000,
  )

  test(
    'Remote Web E2E: renders outgoing direct bot message cards (delivered + queued, renamed + deleted fallback, Markdown, quote, sanitized attachment, actions, search, live SSE, no duplicate tool chip, New conversation clear) with zero CSP violations',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-outgoing-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
      const eventBus = createEventBus({ sharedDb })
      const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })
      const bots = createBotsApi({
        backend: createStaticRemoteBackend(),
        dataDir: () => dataDir,
        eventBus,
        queues,
        emitEvent: () => undefined,
      })

      const sender = await bots.api.create({
        name: 'Release Lead',
        about: 'Sends direct messages',
        model: { provider: REMOTE_MODEL.provider, id: REMOTE_MODEL.id },
      })
      const target = await bots.api.create({
        name: 'Old Reviewer',
        about: 'Target peer',
        model: { provider: REMOTE_MODEL.provider, id: REMOTE_MODEL.id },
      })
      // Rename target to verify live name resolution over snapshot!
      await bots.api.update(target.id, { name: 'Repo Maintainer', about: 'Target peer' })

      const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
      const senderAttDir = path.join(dataDir, 'bots', sender.id, 'attachments')
      mkdirSync(senderAttDir, { recursive: true })
      const imgFile = path.join(senderAttDir, '0001-preview.png')
      writeFileSync(imgFile, TINY_PNG_BYTES)
      const attId = 'att-rw-out-1'
      db.insertAttachment({
        id: attId,
        botId: sender.id,
        messageId: null,
        storedName: '0001-preview.png',
        storedPath: imgFile,
        originalPath: '/Users/private/secret/preview.png',
        originalName: 'preview.png',
        mimeType: 'image/png',
        sizeBytes: TINY_PNG_BYTES.length,
        kind: 'image',
        extractionStatus: 'done',
        extractionError: null,
        extractedText: '',
        imageDescription: 'Preview shot',
        thumbnailPath: imgFile,
        createdAt: 1000,
      })

      const quotedLocalId = db.insertMessage(
        sender.id,
        { kind: 'user', text: 'Check this deployment plan', origin: { kind: 'user' } },
        1000,
      )
      // Linked successful message_bot tool call (must be suppressed!)
      db.insertMessage(
        sender.id,
        {
          kind: 'tool',
          id: 'tc-rw-linked-1',
          name: 'message_bot',
          summary: `to ${target.id}: Deploy checklist`,
          status: 'done',
          output: 'Delivered',
          linkedOutgoingMessageId: '999',
        },
        1100,
      )
      // Outgoing message 1: delivered, live-renamed target, Markdown, quote, stored image + path-only file!
      const out1Id = db.insertMessage(
        sender.id,
        {
          kind: 'outgoing_bot_message',
          text: 'Please run **smoke checks** and inspect `deploy.yml`.',
          targetBotId: target.id,
          targetBotName: 'Old Reviewer',
          targetRole: 'peer',
          deliveryStatus: 'delivered',
          toolName: 'message_bot',
          toolCallId: 'tc-rw-linked-1',
          recipientMessageId: '501',
          quote: {
            messageId: String(quotedLocalId),
            author: 'user',
            excerpt: 'Check this deployment plan',
            sourceBotId: sender.id,
          },
          attachments: [
            {
              name: 'preview.png',
              path: imgFile,
              attachmentId: attId,
              attachmentKind: 'image',
              mimeType: 'image/png',
              sizeBytes: TINY_PNG_BYTES.length,
              thumbnailUrl: botAttachmentThumbnailUrl(sender.id, attId),
            },
          ],
        },
        1150,
      )
      db.linkAttachmentsToMessage(sender.id, [attId], out1Id)

      // Outgoing message 2: queued, deleted bot snapshot fallback!
      db.insertMessage(
        sender.id,
        {
          kind: 'outgoing_bot_message',
          text: 'Queued follow-up for archived helper.',
          targetBotId: 'bot-deleted-888',
          targetBotName: 'Archived Helper',
          targetRole: 'sub-bot',
          deliveryStatus: 'queued',
          toolName: 'message_bot',
          toolCallId: 'tc-rw-linked-2',
        },
        1200,
      )

      // Failed send tool call (must remain visible as error when Show thinking & tool calls is ON!)
      db.insertMessage(
        sender.id,
        {
          kind: 'tool',
          id: 'tc-rw-failed-1',
          name: 'message_bot',
          summary: 'to bot-missing: Failed call',
          status: 'error',
          output: 'Target bot does not exist.',
        },
        1250,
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

      const senderRow = page.locator(`[data-testid="bot-row"][data-bot-id="${sender.id}"]`)
      await senderRow.waitFor()
      await senderRow.locator('.rw-bot-row__btn').click()

      // 1. Both outgoing bubbles render with Show thinking & tool calls OFF!
      const outgoingCards = page.getByTestId('bot-message-outgoing')
      await expect.poll(() => outgoingCards.count(), { timeout: 10_000 }).toBe(2)

      const firstCard = outgoingCards.nth(0)
      expect(await firstCard.getByTestId('bot-outgoing-recipient').textContent()).toContain('To Repo Maintainer')
      expect(await firstCard.getByTestId('bot-outgoing-status').textContent()).toContain('Delivered')
      expect(await firstCard.getByTestId('bot-outgoing-body').locator('strong').textContent()).toBe('smoke checks')
      expect(await firstCard.getByTestId('bot-message-quote').getAttribute('data-quote-jumpable')).toBe('true')
      const imgSrc = await firstCard.locator('img.rw-att-img').getAttribute('src')
      expect(imgSrc).toContain(`/api/bots/${sender.id}/attachments/${attId}/content?thumbnail=1`)
      expect(imgSrc).not.toContain('/Users/private')

      const secondCard = outgoingCards.nth(1)
      expect(await secondCard.getByTestId('bot-outgoing-recipient').textContent()).toContain('To Archived Helper')
      expect(await secondCard.getByTestId('bot-outgoing-status').textContent()).toContain('Queued behind active run')

      // 2. Pin and quote actions work on outgoing bubbles in Remote Web!
      await firstCard.getByTestId('bot-pin-btn').click()
      await expect.poll(() => firstCard.getByTestId('bot-message-pinned-indicator').count()).toBe(1)

      await firstCard.getByTestId('bot-quote-btn').click()
      await expect.poll(() => page.getByTestId('bot-composer-quote').count()).toBe(1)
      await page.getByTestId('bot-composer-quote-clear').click()

      // 3. Live SSE outgoing_bot_message event appends a 3rd outgoing card in real time!
      eventBus.publish('bot.event', {
        botId: sender.id,
        event: {
          type: 'outgoing_bot_message',
          messageId: '9001',
          text: 'Live SSE outgoing update!',
          targetBotId: target.id,
          targetBotName: 'Repo Maintainer',
          targetRole: 'peer',
          deliveryStatus: 'delivered',
          toolName: 'message_bot',
          at: Date.now(),
        },
      })
      await expect.poll(() => outgoingCards.count(), { timeout: 10_000 }).toBe(3)
      expect(await outgoingCards.nth(2).textContent()).toContain('Live SSE outgoing update!')

      // 4. Toggle Show thinking & tool calls ON -> linked tool chip stays suppressed, failed tool chip shows!
      await page.getByTestId('bot-menu').click()
      await page.getByTestId('bot-toggle-traces').click()
      await expect.poll(() => page.getByTestId('bot-tool').count(), { timeout: 10_000 }).toBe(1)
      expect(await page.getByTestId('bot-tool').first().textContent()).toContain('bot-missing')

      // 5. In-chat search finds outgoing message by recipient name!
      await page.getByTestId('bot-search-toggle').click()
      await page.getByTestId('bot-search-input').fill('Archived Helper')
      await expect.poll(() => page.getByTestId('bot-search-result').count(), { timeout: 10_000 }).toBe(1)
      await page.getByTestId('bot-search-close').click()

      // 6. New conversation clears outgoing messages!
      await page.getByTestId('bot-menu').click()
      await page.getByTestId('bot-menu-new-conversation').click()
      await page.getByTestId('confirm-ok').click()
      await expect.poll(() => outgoingCards.count(), { timeout: 10_000 }).toBe(0)

      const domCsp = await page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations)
      expect([...cspViolations, ...domCsp]).toEqual([])
    },
    60_000,
  )
})
