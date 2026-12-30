/**
 * Electron + Remote Web E2E test suite for Issue #178:
 * Unified destructive **New conversation** action for Pi-backed and CLI-backed bots.
 */
import { existsSync, mkdirSync, promises as fs, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import type { AgentModelInfo } from '../src/shared/agentChat'
import {
  BOT_CHAT_HISTORY_FILENAME,
  BOT_INBOX_PAYLOAD_VERSION,
  BOT_INBOX_QUEUE_NAME,
  botInboxPartitionKey,
  defaultBotSettings,
  type BotInboxItem,
} from '../src/shared/bots'
import { cleanupFixtures, createFixture } from './fixture'
import { createFakeInteractiveAntigravityBin } from './fakeInteractiveAgy'
import { AI_KEY, configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const buildDir = path.resolve(__dirname, '../out')

let app: LaunchedApp | null = null
let browser: Browser | null = null
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  await app?.close()
  app = null
  await browser?.close()
  browser = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  await cleanupFixtures()
})

interface RecordedChatRequest {
  messages: Array<{ role: string; text: string }>
  lastUser: string
}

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

async function startHoldableStandInAi() {
  const requests: RecordedChatRequest[] = []
  let holdGate: Promise<void> | null = null
  let releaseHold: (() => void) | null = null
  let onHeldRequest: (() => void) | null = null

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
        stream?: boolean
      }
      const msgs = (parsed.messages ?? []).map((m) => ({
        role: m.role ?? '',
        text: extractText(m.content),
      }))
      const userMsgs = msgs.filter((m) => m.role === 'user')
      const lastUser = userMsgs.at(-1)?.text ?? ''
      requests.push({ messages: msgs, lastUser })

      const finish = () => {
        const replyText = `Echo (${userMsgs.length} user turns in context): ${lastUser.slice(0, 60)}`
        if (parsed.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(
            [
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }] })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
        } else {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
            }),
          )
        }
      }

      if (holdGate) {
        onHeldRequest?.()
        void holdGate.then(finish)
      } else {
        finish()
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    armHold() {
      let signalHeld!: () => void
      const heldArrived = new Promise<void>((resolve) => {
        signalHeld = resolve
      })
      onHeldRequest = signalHeld
      holdGate = new Promise<void>((resolve) => {
        releaseHold = resolve
      })
      return {
        heldArrived,
        release() {
          const fn = releaseHold
          holdGate = null
          releaseHold = null
          onHeldRequest = null
          fn?.()
        },
      }
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Bots New conversation E2E (Issue #178)', () => {
  test('Desktop E2E (Pi): busy/disabled guard, Cancel no-op, Confirm destructive clear (transcript, search, pins, message attachments), preserved knowledge/skill/unattached attachments, list preview reset, and fresh Pi model context', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# new conversation pi e2e\n')
      f.commit('Initial', '2026-12-28T10:00:00Z')
    })
    const ai = await startHoldableStandInAi()
    cleanups.push(() => ai.close())

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-new-conv-pi-e2e-'))
    const filesDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-new-conv-files-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(filesDir, { recursive: true, force: true }))

    const msgDoc = path.join(filesDir, 'ephemeral-note.txt')
    const skillDoc = path.join(filesDir, 'keep-skill-doc.txt')
    const unattachedDoc = path.join(filesDir, 'keep-unattached-doc.txt')
    await fs.writeFile(msgDoc, 'Temporary message attachment content.')
    await fs.writeFile(skillDoc, 'Permanent skill attachment guide.')
    await fs.writeFile(unattachedDoc, 'Permanent unattached bot attachment.')

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app

    await configureAi(page, ai.baseUrl, 'stand-in', 'openai', AI_KEY)
    await page.getByTestId('tab-bots').waitFor()

    const botsPage = await openBotsWindow(app)
    await botsPage.getByTestId('bots-new').click()
    const createDialog = botsPage.getByRole('dialog')
    await createDialog.getByLabel('Name').fill('Pi Reviewer')
    await createDialog.getByLabel('About').fill('Reviews changes carefully.')
    await createDialog.getByRole('button', { name: 'Create' }).click()
    await botsPage.getByTestId('bot-transcript').waitFor()

    // Locate the created bot ID from the DB & seed a rule, a skill + skill attachment, and an unattached attachment.
    const db = openBotsDb(path.join(userDataDir, 'bots.sqlite'))
    const bot = db.listBots().find((b) => b.name === 'Pi Reviewer')!
    expect(bot).toBeTruthy()
    const botHome = path.join(userDataDir, 'bots', bot.id)

    const ruleRes = db.addRule(bot.id, { content: 'Keep answers terse and direct.' })
    expect(ruleRes.rule.id).toBeGreaterThan(0)
    const skillRes = db.upsertKnowledge(bot.id, {
      kind: 'skill',
      name: 'release-check',
      description: 'Pre-release checklist.',
      content: 'Verify migrations and tests.',
    })
    const skillAttPath = path.join(botHome, 'attachments', 'skill-keep-doc.txt')
    const unattachedAttPath = path.join(botHome, 'attachments', 'unattached-keep-doc.txt')
    await fs.mkdir(path.dirname(skillAttPath), { recursive: true })
    await fs.copyFile(skillDoc, skillAttPath)
    await fs.copyFile(unattachedDoc, unattachedAttPath)
    db.insertAttachment({
      id: 'att-e2e-skill',
      botId: bot.id,
      messageId: null,
      knowledgeId: skillRes.item.id,
      storedName: 'skill-keep-doc.txt',
      storedPath: skillAttPath,
      originalPath: skillDoc,
      originalName: 'keep-skill-doc.txt',
      mimeType: 'text/plain',
      sizeBytes: 33,
      kind: 'text',
      extractionStatus: 'done',
      extractionError: null,
      extractedText: 'Permanent skill attachment guide.',
      imageDescription: '',
      contentHash: null,
      thumbnailPath: null,
      mediaDurationMs: null,
      mediaWidth: null,
      mediaHeight: null,
      createdAt: Date.now(),
    })
    db.insertAttachment({
      id: 'att-e2e-unattached',
      botId: bot.id,
      messageId: null,
      knowledgeId: null,
      storedName: 'unattached-keep-doc.txt',
      storedPath: unattachedAttPath,
      originalPath: unattachedDoc,
      originalName: 'keep-unattached-doc.txt',
      mimeType: 'text/plain',
      sizeBytes: 35,
      kind: 'text',
      extractionStatus: 'done',
      extractionError: null,
      extractedText: 'Permanent unattached bot attachment.',
      imageDescription: '',
      contentHash: 'hash-e2e-unattached',
      thumbnailPath: null,
      mediaDurationMs: null,
      mediaWidth: null,
      mediaHeight: null,
      createdAt: Date.now(),
    })
    db.close()

    // 1. Send a message with a message-owned attachment and pin the assistant reply.
    await botsPage.getByTestId('bot-file-input').setInputFiles(msgDoc)
    await botsPage.getByTestId('bot-input').fill('Remember secret token ZETA-9911')
    await botsPage.getByTestId('bot-send').click()
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Echo (1 user turns in context)' })
      .waitFor({ timeout: 10_000 })

    // Pin the assistant reply via bubble context menu.
    const assistantBubble = botsPage.getByTestId('bot-message-assistant').first()
    await assistantBubble.click({ button: 'right' })
    await botsPage.getByRole('menuitem', { name: 'Pin message' }).click()
    await botsPage.getByTestId('bot-pinned-bar').waitFor()

    // Confirm chat-history.jsonl exists on disk.
    const historyFile = path.join(botHome, BOT_CHAT_HISTORY_FILENAME)
    expect(existsSync(historyFile)).toBe(true)

    // 2. Busy / disabled guard: hold turn 2 in flight and verify New conversation is disabled in header menu AND bot list context menu!
    const hold = ai.armHold()
    await botsPage.getByTestId('bot-input').fill('Hold me busy while checking menu')
    await botsPage.getByTestId('bot-send').click()
    await hold.heldArrived

    await botsPage.getByTestId('bot-menu').click()
    const busyMenuItem = botsPage.getByRole('menuitem', { name: /New conversation/i })
    await busyMenuItem.waitFor()
    expect(await busyMenuItem.isDisabled()).toBe(true)
    await botsPage.keyboard.press('Escape')

    // Check bot list context menu in sidebar is disabled while busy!
    const botRow = botsPage.locator(`[data-testid="bot-row"][data-bot-id="${bot.id}"]`)
    await botRow.click({ button: 'right' })
    const listBusyItem = botsPage.getByRole('menuitem', { name: /New conversation/i })
    await listBusyItem.waitFor()
    expect(await listBusyItem.isDisabled()).toBe(true)
    await botsPage.keyboard.press('Escape')

    // Release turn 2 and wait for reply in open bot chat.
    hold.release()
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Echo (2 user turns in context)' })
      .waitFor({ timeout: 10_000 })

    // 3. Cancel in confirmation dialog is a complete no-op!
    await botsPage.getByTestId('bot-menu').click()
    await botsPage.getByRole('menuitem', { name: /New conversation/i }).click()
    const cancelDialog = botsPage.getByRole('dialog')
    await cancelDialog.getByTestId('new-conversation-confirm-body').waitFor()
    const confirmText = await cancelDialog.textContent()
    expect(confirmText).toMatch(/permanently clears/i)
    expect(confirmText).toContain('chat-history.jsonl')
    expect(confirmText).toContain('AGENTS.md')
    await cancelDialog.getByRole('button', { name: 'Cancel' }).click()
    expect(await botsPage.getByTestId('bot-message-assistant').count()).toBe(2)
    expect(await botsPage.getByTestId('bot-pinned-bar').isVisible()).toBe(true)
    expect(existsSync(historyFile)).toBe(true)

    // 4. Confirm New conversation -> transcript immediately empty, pins/search/message-attachment cleared,
    //    skill & unattached attachments + knowledge preserved, list preview reset!
    await botsPage.getByTestId('bot-menu').click()
    await botsPage.getByRole('menuitem', { name: /New conversation/i }).click()
    const confirmDialog = botsPage.getByRole('dialog')
    await confirmDialog.getByRole('button', { name: 'New conversation' }).click()

    await botsPage.getByTestId('bot-new-conversation-empty-state').waitFor({ timeout: 10_000 })
    expect(await botsPage.getByTestId('bot-message-assistant').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-message-user').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-notice').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-pinned-bar').count()).toBe(0)
    expect(existsSync(historyFile)).toBe(false)

    // In-chat search finds nothing for ZETA-9911.
    await botsPage.getByTestId('bot-search-toggle').click()
    await botsPage.getByTestId('bot-search-input').fill('ZETA-9911')
    await botsPage.getByTestId('bot-search-empty').waitFor({ timeout: 5_000 })
    await botsPage.getByTestId('bot-search-close').click()

    // Attachments sub-view removed ephemeral-note.txt while keeping keep-skill-doc.txt and keep-unattached-doc.txt!
    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByText('keep-skill-doc.txt').waitFor({ timeout: 5_000 })
    await botsPage.getByText('keep-unattached-doc.txt').waitFor({ timeout: 5_000 })
    expect(await botsPage.getByText('ephemeral-note.txt').count()).toBe(0)
    await botsPage.getByTestId('bot-attachments-back').click()

    // Knowledge sub-view preserved both rule and skill!
    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByText('Keep answers terse and direct.').waitFor({ timeout: 5_000 })
    await botsPage.getByText('release-check').waitFor({ timeout: 5_000 })
    await botsPage.getByTestId('bot-knowledge-back').click()

    // Bots list preview in sidebar reset to "No messages yet"!
    await expect.poll(() => botRow.textContent()).toContain('No messages yet')
    expect(await botRow.getAttribute('data-unread')).toBe('0')

    // 5. Next prompt starts a genuinely fresh Pi model conversation (1 user turn in context, zero old ZETA-9911 context)!
    await botsPage.getByTestId('bot-input').fill('Brand new question after clear')
    await botsPage.getByTestId('bot-send').click()
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Echo (1 user turns in context)' })
      .waitFor({ timeout: 10_000 })
    const lastReq = ai.requests.at(-1)!
    expect(lastReq.messages.some((m) => m.text.includes('ZETA-9911'))).toBe(false)
    expect(existsSync(historyFile)).toBe(true)
  })

  test('Desktop E2E: queued-prompt warning via bot list context menu and fresh CLI-backed bot conversation', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# new conversation cli + queued e2e\n')
      f.commit('Initial', '2026-12-28T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-new-conv-cli-e2e-'))
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-new-conv-agy-bin-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(binDir, { recursive: true, force: true }))

    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-e2e-conv-1',
      turns: [
        { response: 'Old CLI response before new conversation.' },
        { conversationId: 'agy-e2e-conv-2', response: 'Fresh CLI response after new conversation.' },
      ],
    })

    // Seed an idle Pi bot (no model configured) with a durable queued prompt in opengit.sqlite `bot.inbox`!
    const seedBots = openBotsDb(path.join(userDataDir, 'bots.sqlite'))
    seedBots.insertBot({
      id: 'bot-queued-idle',
      name: 'Queued Idle Bot',
      parentBotId: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      about: 'Has a pending queued prompt.',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: 'Previous message preview',
      lastMessageAt: 1_700_000_010_000,
      unread: 2,
    })
    seedBots.insertMessage('bot-queued-idle', { kind: 'user', text: 'Old message in queued bot' }, 1_700_000_010_000)
    seedBots.close()

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(userDataDir, 'opengit.sqlite') })
    sharedDb.open()
    const seedQueues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
    const queuedPayload: BotInboxItem = {
      version: BOT_INBOX_PAYLOAD_VERSION,
      botId: 'bot-queued-idle',
      kind: 'user',
      text: 'Pending queued prompt to warn and discard',
      createdAt: 1_700_000_020_000,
    }
    seedQueues.push(BOT_INBOX_QUEUE_NAME, queuedPayload, {
      partitionKey: botInboxPartitionKey('bot-queued-idle'),
    })
    seedQueues.shutdown()
    sharedDb.close()

    app = await launchApp({
      openPath: fixture.dir,
      userDataDir,
      env: { OPENGIT_ANTIGRAVITY_CLI_BIN: fakeCli.binPath },
    })
    const { page } = app

    await page.getByTestId('tab-bots').waitFor()
    const botsPage = await openBotsWindow(app)

    // 1. Queued bot shows queued badge -> right-click bot row -> New conversation… -> confirmation warns about pending queued prompt!
    const queuedRow = botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-queued-idle"]')
    await queuedRow.waitFor()
    await expect.poll(() => queuedRow.getAttribute('data-queued-count')).toBe('1')
    await queuedRow.click({ button: 'right' })
    await botsPage.getByRole('menuitem', { name: /New conversation/i }).click()

    const queuedDialog = botsPage.getByRole('dialog')
    const warning = queuedDialog.getByTestId('new-conversation-queued-warning')
    await warning.waitFor()
    expect(await warning.textContent()).toContain('1 pending queued prompt')
    await queuedDialog.getByRole('button', { name: 'New conversation' }).click()

    await expect.poll(() => queuedRow.getAttribute('data-queued-count')).toBe('0')
    await expect.poll(() => queuedRow.getAttribute('data-unread')).toBe('0')
    await expect.poll(() => queuedRow.textContent()).toContain('No messages yet')

    // 2. CLI-backed bot: turn 1 -> New conversation -> empty transcript -> turn 2 starts fresh CLI process without `--conversation`!
    await botsPage.getByTestId('bots-new').click()
    const createDialog = botsPage.getByRole('dialog')
    await createDialog.getByLabel('Name').fill('CLI Helper')
    await createDialog.getByTestId('bot-backend-select').selectOption('cli-agent')
    await createDialog.getByRole('button', { name: 'Create' }).click()
    await botsPage.getByTestId('bot-transcript').waitFor()

    await botsPage.getByTestId('bot-input').fill('First CLI prompt')
    await botsPage.getByTestId('bot-send').click()
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Old CLI response before new conversation.' })
      .waitFor({ timeout: 10_000 })

    await botsPage.getByTestId('bot-menu').click()
    await botsPage.getByRole('menuitem', { name: /New conversation/i }).click()
    const cliConfirm = botsPage.getByRole('dialog')
    expect(await cliConfirm.textContent()).toMatch(/Antigravity CLI conversation ID/i)
    await cliConfirm.getByRole('button', { name: 'New conversation' }).click()

    await botsPage.getByTestId('bot-new-conversation-empty-state').waitFor({ timeout: 10_000 })
    expect(await botsPage.getByTestId('bot-message-assistant').count()).toBe(0)

    await botsPage.getByTestId('bot-input').fill('Second CLI prompt in fresh conversation')
    await botsPage.getByTestId('bot-send').click()
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Fresh CLI response after new conversation.' })
      .waitFor({ timeout: 10_000 })

    const procs = await fakeCli.readProcesses()
    expect(procs).toHaveLength(2)
    expect(procs[1].conversationArg).toBeNull()
  })

  test('Remote Web E2E: chat menu + bot list context menu, busy/disabled guard, Cancel no-op, queued warning, Confirm destructive clear, preserved skill attachment, and fresh Pi + CLI conversations', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-new-conv-e2e-'))
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-new-conv-agy-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(binDir, { recursive: true, force: true }))

    const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-rw-nc-1',
      turns: [
        { response: 'RW CLI turn 1 before clear.' },
        { conversationId: 'agy-rw-nc-2', response: 'RW CLI turn 2 fresh conversation.' },
      ],
    })

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })

    const piModel: AgentModelInfo = {
      provider: 'openai',
      id: 'gpt-4o',
      name: 'GPT-4o',
      reasoning: true,
      images: false,
    }
    const holdCtrl: {
      gate: Promise<void> | null
      release: (() => void) | null
      onHeld: (() => void) | null
    } = { gate: null, release: null, onHeld: null }
    const piSessionStarts: Array<{ hadFile: boolean }> = []
    const piTurnsPerSession = new Map<string, number>()

    const stubPiBackend: AiBackend = {
      async listCatalogProviders() {
        return []
      },
      async listAvailableModels() {
        return [piModel]
      },
      async listChatModels() {
        return [piModel]
      },
      async resolveModel() {
        return piModel
      },
      async runReadOnlyTask() {
        return { text: '', model: piModel }
      },
      async syncSettings() {},
      shutdown() {},
      async complete() {
        return { text: '', model: piModel }
      },
      async createChatSession(sessionOpts): Promise<AgentChatSessionHandle> {
        const sid = sessionOpts.sessionId ?? 'pi-rw'
        const sessionFile = sessionOpts.sessionFile ?? path.join(sessionOpts.cwd, BOT_CHAT_HISTORY_FILENAME)
        const hadFile = existsSync(sessionFile)
        piSessionStarts.push({ hadFile })
        if (!hadFile) piTurnsPerSession.set(sid, 0)
        const listeners = new Set<(ev: AgentChatSessionEvent) => void>()
        const emit = (ev: AgentChatSessionEvent) => {
          for (const l of [...listeners]) l(ev)
        }
        let streaming = false
        return {
          get model() {
            return piModel
          },
          get isStreaming() {
            return streaming
          },
          get sessionFile() {
            return existsSync(sessionFile) ? sessionFile : undefined
          },
          subscribe(l) {
            listeners.add(l)
            return () => listeners.delete(l)
          },
          async prepareAttachments() {
            return { text: '', images: [], shown: [] }
          },
          async syncModel() {},
          async steer() {},
          async prompt(message) {
            streaming = true
            mkdirSync(path.dirname(sessionFile), { recursive: true })
            writeFileSync(sessionFile, `${JSON.stringify({ message })}\n`, { flag: 'a' })
            const turnNum = (piTurnsPerSession.get(sid) ?? 0) + 1
            piTurnsPerSession.set(sid, turnNum)
            if (holdCtrl.gate) {
              holdCtrl.onHeld?.()
              await holdCtrl.gate
            }
            emit({ type: 'text', delta: `RW Pi reply #${turnNum}: ${message}` })
            emit({ type: 'message_end' })
            streaming = false
            emit({ type: 'settled', aborted: false })
          },
          async setModel() {
            return piModel
          },
          async abort() {
            streaming = false
            emit({ type: 'settled', aborted: true })
          },
          dispose() {
            listeners.clear()
          },
        }
      },
    }

    const botsSvc = createBotsApi({
      backend: stubPiBackend,
      dataDir: () => dataDir,
      toolCatalog: new BotToolRegistry(),
      queues,
      eventBus,
      antigravityCliBin: fakeCli.binPath,
      emitEvent: () => undefined,
    })
    queues.start()

    const piBot = await botsSvc.api.create({ name: 'RW Pi Bot', about: 'Pi on Remote Web' })
    const cliBot = await botsSvc.api.create({
      name: 'RW CLI Bot',
      about: 'CLI on Remote Web',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })
    await botsSvc.api.saveSkill(piBot.id, {
      name: 'rw-skill',
      description: 'Preserved skill on Remote Web.',
      content: 'Always keep this.',
      addAttachments: [
        { name: 'rw-skill-file.txt', mimeType: 'text/plain', data: Buffer.from('skill-keep').toString('base64') },
      ],
    })
    await botsSvc.api.prompt(piBot.id, 'Secret needle OMEGA-4422', {
      attachments: [
        { name: 'rw-msg-file.txt', mimeType: 'text/plain', data: Buffer.from('msg-delete').toString('base64') },
      ],
    })
    await expect
      .poll(async () => (await botsSvc.api.open(piBot.id)).transcript.items.length, { timeout: 5_000 })
      .toBeGreaterThanOrEqual(2)
    const piMsgs = botsSvc.getDb()!.listMessages(piBot.id)
    const piAssistant = piMsgs.find((m) => m.role === 'assistant')!
    await botsSvc.api.setMessagePinned(piBot.id, piAssistant.id, true)

    const server = createRemoteWebServer({
      dataDir: () => dataDir,
      bots: botsSvc.api,
      getBotHomeDir: (botId) => botsSvc.getBotContext(botId)?.homeDir ?? null,
      eventBus,
      webDistDir: path.join(buildDir, 'remote-web'),
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    cleanups.push(async () => {
      await server.close()
      queues.shutdown()
      botsSvc.shutdown()
      eventBus.dispose()
      sharedDb.close()
    })

    const status = await server.start()
    const { apiKey } = await server.api.generateApiKey()

    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByRole('button', { name: /connect|sign in/i }).click()
    await page.getByTestId('remote-bot-list-view').waitFor({ timeout: 10_000 })

    // 1. Open Pi bot -> verify busy/disabled state while a turn is held!
    const piRow = page.locator(`[data-testid="bot-row"][data-bot-id="${piBot.id}"]`)
    await piRow.locator('.rw-bot-row__btn').click()
    await page.getByTestId('bot-pinned-bar').waitFor({ timeout: 5_000 })

    let heldResolve!: () => void
    const heldArrived = new Promise<void>((resolve) => {
      heldResolve = resolve
    })
    holdCtrl.onHeld = heldResolve
    holdCtrl.gate = new Promise<void>((resolve) => {
      holdCtrl.release = resolve
    })
    await page.getByTestId('bot-input').fill('Hold RW Pi busy')
    await page.getByTestId('bot-send').click()
    await heldArrived

    await page.getByTestId('bot-menu').click()
    expect(await page.getByTestId('bot-menu-new-conversation').isDisabled()).toBe(true)
    await page.keyboard.press('Escape')

    // Also verify bot list row menu disables New conversation while busy!
    await piRow.getByTestId('bot-row-menu-btn').click()
    await page.getByTestId('bot-row-context-menu').waitFor()
    expect(await page.getByTestId('bot-context-new-conversation').isDisabled()).toBe(true)
    await page.keyboard.press('Escape')

    const releaseFn = holdCtrl.release
    holdCtrl.gate = null
    holdCtrl.release = null
    holdCtrl.onHeld = null
    releaseFn?.()
    await page.getByTestId('bot-transcript-list').getByText('RW Pi reply #2: Hold RW Pi busy').waitFor({ timeout: 10_000 })

    // 2. Open bot list context menu (right-click) -> Cancel is a no-op!
    await piRow.click({ button: 'right' })
    await page.getByTestId('bot-row-context-menu').waitFor()
    await page.getByTestId('bot-context-new-conversation').click()
    const cancelSheet = page.getByTestId('confirm-dialog')
    await cancelSheet.getByTestId('new-conversation-confirm-body').waitFor()
    await cancelSheet.getByTestId('confirm-cancel').click()
    expect(await page.getByTestId('bot-transcript-list').getByText('RW Pi reply #2: Hold RW Pi busy').count()).toBe(1)

    // 3. Confirm via chat header menu -> transcript empty, transient banner shown, pins/search/message-attachment cleared,
    //    skill attachment preserved, list preview reset, next turn starts fresh (#1)!
    await page.getByTestId('bot-menu').click()
    await page.getByTestId('bot-menu-new-conversation').click()
    await page.getByTestId('confirm-ok').click()

    await page.getByTestId('bot-new-conversation-empty-state').waitFor({ timeout: 10_000 })
    expect(await page.getByTestId('bot-pinned-bar').count()).toBe(0)
    await expect.poll(() => piRow.textContent()).toContain('No messages yet')

    // Search returns empty for OMEGA-4422
    await page.getByTestId('bot-search-toggle').click()
    await page.getByTestId('bot-search-input').fill('OMEGA-4422')
    await page.getByTestId('bot-search-empty').waitFor({ timeout: 5_000 })
    await page.getByTestId('bot-search-close').click()

    // Attachments sub-view has rw-skill-file.txt and NOT rw-msg-file.txt
    await page.getByTestId('bot-attachments-toggle').click()
    await page.getByText('rw-skill-file.txt', { exact: true }).waitFor({ timeout: 5_000 })
    expect(await page.getByText('rw-msg-file.txt').count()).toBe(0)
    await page.getByTestId('bot-attachments-toggle').click()

    // Next turn on Pi starts at reply #1 (fresh session file)!
    await page.getByTestId('bot-input').fill('Fresh RW Pi prompt')
    await page.getByTestId('bot-send').click()
    await page.getByTestId('bot-transcript-list').getByText('RW Pi reply #1: Fresh RW Pi prompt').waitFor({ timeout: 10_000 })
    expect(piSessionStarts).toHaveLength(2)
    expect(piSessionStarts[1].hadFile).toBe(false)

    // 4. Queued-prompt warning on Remote Web: push a durable queued prompt on an idle bot (paused queue) and verify warning + discard!
    const queuedBot = await botsSvc.api.create({
      name: 'RW Queued Bot',
      about: 'Has queued prompt',
      backend: 'cli-agent',
      harnessId: 'antigravity',
    })
    queues.push(
      BOT_INBOX_QUEUE_NAME,
      {
        version: BOT_INBOX_PAYLOAD_VERSION,
        botId: queuedBot.id,
        kind: 'user',
        text: 'Queued RW prompt waiting',
        createdAt: Date.now(),
      } satisfies BotInboxItem,
      { partitionKey: botInboxPartitionKey(queuedBot.id), availableAt: Date.now() + 60_000 },
    )
    await botsSvc.api.update(queuedBot.id, { about: 'Has queued prompt.' })
    const queuedRwRow = page.locator(`[data-testid="bot-row"][data-bot-id="${queuedBot.id}"]`)
    await queuedRwRow.waitFor({ timeout: 5_000 })
    await expect.poll(() => queuedRwRow.getAttribute('data-queued-count'), { timeout: 5_000 }).toBe('1')
    await queuedRwRow.getByTestId('bot-row-menu-btn').click()
    await page.getByTestId('bot-row-context-menu').waitFor()
    await page.getByTestId('bot-context-new-conversation').click()
    const rwQueuedWarning = page.getByTestId('new-conversation-queued-warning')
    await rwQueuedWarning.waitFor({ timeout: 5_000 })
    expect(await rwQueuedWarning.textContent()).toContain('1 pending queued prompt')
    await page.getByTestId('confirm-ok').click()
    await expect.poll(() => queuedRwRow.getAttribute('data-queued-count'), { timeout: 5_000 }).toBe('0')

    // 5. CLI bot on Remote Web: turn 1 -> New conversation via bot list context menu -> fresh CLI process without `--conversation`!
    const cliRow = page.locator(`[data-testid="bot-row"][data-bot-id="${cliBot.id}"]`)
    await cliRow.locator('.rw-bot-row__btn').click()
    await page.getByTestId('bot-input').fill('First RW CLI turn')
    await page.getByTestId('bot-send').click()
    await page.getByTestId('bot-transcript-list').getByText('RW CLI turn 1 before clear.').waitFor({ timeout: 10_000 })

    await cliRow.click({ button: 'right' })
    await page.getByTestId('bot-context-new-conversation').click()
    await page.getByTestId('confirm-ok').click()
    await page.getByTestId('bot-new-conversation-empty-state').waitFor({ timeout: 10_000 })

    await page.getByTestId('bot-input').fill('Second RW CLI turn')
    await page.getByTestId('bot-send').click()
    await page.getByTestId('bot-transcript-list').getByText('RW CLI turn 2 fresh conversation.').waitFor({ timeout: 10_000 })

    const procs = await fakeCli.readProcesses()
    expect(procs).toHaveLength(2)
    expect(procs[1].conversationArg).toBeNull()
  })
})
