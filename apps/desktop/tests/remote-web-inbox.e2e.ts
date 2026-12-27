import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import type { AgentModelInfo } from '../src/shared/agentChat'
import {
  BOT_INBOX_PAYLOAD_VERSION,
  BOT_INBOX_QUEUE_NAME,
  botInboxPartitionKey,
  type BotInboxItem,
} from '../src/shared/botInbox'
import { DEFAULT_SETTINGS } from '../src/shared/settings'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const buildDir = path.resolve(__dirname, '../out')

const cleanups: Array<() => Promise<void> | void> = []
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

function createFakeBackend(options: {
  models: AgentModelInfo[]
  onPrompt?: (msg: string, emit: (ev: AgentChatSessionEvent) => void) => Promise<void> | void
}) {
  const models = [...options.models]
  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return models
    },
    async listChatModels() {
      return models
    },
    async resolveModel(ref) {
      if (ref) return models.find((m) => m.provider === ref.provider && m.id === ref.id) ?? null
      return models[0] ?? null
    },
    async complete() {
      return { text: '', model: models[0] ?? MODEL }
    },
    async runReadOnlyTask() {
      return { text: '', model: models[0] ?? MODEL }
    },
    async syncSettings() {
      // No-op.
    },
    shutdown() {
      // No-op.
    },
    async createChatSession(sessionOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      let streaming = false
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of [...listeners]) listener(event)
      }
      let activeModel: AgentModelInfo | null =
        (sessionOpts.preferredModel
          ? models.find((m) => m.provider === sessionOpts.preferredModel!.provider && m.id === sessionOpts.preferredModel!.id)
          : undefined) ??
        models[0] ??
        null
      return {
        get model() {
          return activeModel
        },
        get isStreaming() {
          return streaming
        },
        get sessionFile() {
          return sessionOpts.sessionFile
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        async setModel(provider, id) {
          activeModel = models.find((m) => m.provider === provider && m.id === id) ?? null
          if (!activeModel) throw new Error(`Model ${provider}/${id} unavailable`)
          return activeModel
        },
        async syncModel(preferred) {
          activeModel =
            (preferred ? models.find((m) => m.provider === preferred.provider && m.id === preferred.id) : undefined) ??
            models[0] ??
            null
        },
        async prepareAttachments() {
          return { images: [], text: '', shown: [] }
        },
        async prompt(message) {
          streaming = true
          try {
            if (options.onPrompt) {
              await options.onPrompt(message, emit)
            } else {
              emit({ type: 'text', delta: `OK: ${message}` })
              emit({ type: 'message_end' })
              streaming = false
              emit({ type: 'settled', aborted: false })
            }
          } finally {
            streaming = false
          }
        },
        async steer() {
          // Stay steering until caller emits steer_delivered or settles.
        },
        clearQueue() {
          // No-op.
        },
        async abort() {
          streaming = false
          emit({ type: 'settled', aborted: true })
        },
        dispose() {
          streaming = false
          listeners.clear()
        },
      }
    },
  }
  return { backend }
}

describe('Remote Web durable bot inbox E2E (issue #143)', () => {
  test('hydrates durable queued dock for non-live blocked bot, shows Bots list queued badge, streams SSE updates on Remove & Steer, and produces zero CSP violations', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-inbox-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })

    let releaseLiveTurn!: () => void
    const liveTurnGate = new Promise<void>((resolve) => {
      releaseLiveTurn = resolve
    })

    // First create two bots using a model-enabled backend, then we'll test:
    // - `blockedBot`: has NO model configured (`models: []` on Launch 2) with 2 durable queued items (user + routine)
    // - `liveBot`: has a model configured, actively streaming a turn with a queued follow-up for Steer/Remove!
    const fake1 = createFakeBackend({ models: [MODEL] })
    const botsSetup = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dataDir,
      queues,
      eventBus,
    })
    const blockedBot = await botsSetup.api.create({ name: 'Blocked Remote Bot', about: 'No model configured' })
    const liveBot = await botsSetup.api.create({
      name: 'Live Remote Bot',
      about: 'Active streaming bot',
      model: { provider: MODEL.provider, id: MODEL.id },
    })

    // Seed two durable inbox items for `blockedBot` (one user, one background job).
    const now = Date.now()
    queues.push<BotInboxItem>(
      BOT_INBOX_QUEUE_NAME,
      {
        version: BOT_INBOX_PAYLOAD_VERSION,
        botId: blockedBot.id,
        kind: 'user',
        text: 'Queued while model missing',
        origin: { kind: 'user' },
        createdAt: now - 90_000,
      },
      { partitionKey: botInboxPartitionKey(blockedBot.id) },
    )
    queues.push<BotInboxItem>(
      BOT_INBOX_QUEUE_NAME,
      {
        version: BOT_INBOX_PAYLOAD_VERSION,
        botId: blockedBot.id,
        kind: 'background-job',
        text: 'Background command job `job-9` finished',
        origin: { kind: 'system', source: 'background-job', label: 'Background job' },
        createdAt: now - 30_000,
      },
      { partitionKey: botInboxPartitionKey(blockedBot.id) },
    )

    botsSetup.shutdown()

    // Launch live service where `blockedBot` has an explicit missing model (`none/missing`) so it stays blocked,
    // while `liveBot` uses `MODEL` so it can stream!
    const fake2 = createFakeBackend({
      models: [MODEL],
      onPrompt: async (msg, emit) => {
        if (msg.includes('Hold live turn')) {
          emit({ type: 'text', delta: 'Working on live turn…' })
          await liveTurnGate
        }
        emit({ type: 'text', delta: `Done: ${msg}` })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    // Override `blockedBot` to point to a missing model in a custom no-default backend:
    const customBackend: AiBackend = {
      ...fake2.backend,
      async listChatModels() {
        return [MODEL]
      },
    }
    const bots = createBotsApi({
      backend: customBackend,
      dataDir: () => dataDir,
      queues,
      eventBus,
    })
    // Wait: remove models for `blockedBot` by using a separate no-model check? Better yet: test with `models: []`
    // in a clean phase 1 for blockedBot, then add MODEL in phase 2! Let's actually use a dynamic model list!
    bots.shutdown()

    let currentModels: AgentModelInfo[] = []
    const dynamicBackend: AiBackend = {
      ...fake2.backend,
      async listAvailableModels() {
        return currentModels
      },
      async listChatModels() {
        return currentModels
      },
      async resolveModel(ref) {
        if (ref) return currentModels.find((m) => m.provider === ref.provider && m.id === ref.id) ?? null
        return currentModels[0] ?? null
      },
    }
    const liveBots = createBotsApi({
      backend: dynamicBackend,
      dataDir: () => dataDir,
      queues,
      eventBus,
    })
    queues.start()

    const server = createRemoteWebServer({
      dataDir: () => dataDir,
      bots: liveBots.api,
      getBotHomeDir: (botId) => liveBots.getBotContext(botId)?.homeDir ?? null,
      eventBus,
      webDistDir: path.join(buildDir, 'remote-web'),
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    cleanups.push(async () => {
      releaseLiveTurn()
      await server.close()
      queues.shutdown()
      liveBots.shutdown()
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
      if (/content security policy/i.test(msg.text())) {
        cspViolations.push(msg.text())
      }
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
    await expect.poll(() => page.getByTestId('bot-row').count()).toBe(2)

    // 1. Verify Remote Web Bots list row shows queued-count badge = 2 (blocked) for non-live `blockedBot`!
    const blockedRow = page.locator(`[data-testid="bot-row"][data-bot-id="${blockedBot.id}"]`)
    await expect.poll(() => blockedRow.getByTestId('bot-queued-badge').textContent()).toBe('2')
    expect(await blockedRow.getByTestId('bot-queued-badge').getAttribute('data-blocked')).toBe('true')

    // 2. Open `blockedBot` -> Queued dock hydrates from durable inbox with origin labels, age, blocked explanation, NO Steer!
    await blockedRow.locator('.rw-bot-row__btn').click()
    await expect.poll(() => page.getByTestId('bot-queued-item').count()).toBe(2)
    const items = page.getByTestId('bot-queued-item')
    expect(await items.nth(0).getByTestId('bot-queued-origin').textContent()).toBe('You')
    expect(await items.nth(1).getByTestId('bot-queued-origin').textContent()).toBe('Background job')
    expect((await items.nth(0).getByTestId('bot-queued-age').textContent())?.trim()).toBeTruthy()
    expect(await items.nth(0).getByTestId('bot-queued-blocked').textContent()).toMatch(/no ai model/i)
    expect(await items.nth(0).getByTestId('bot-queued-steer').count()).toBe(0)

    // 3. Reload page -> reconnect/refresh hydrates the exact durable queue!
    await page.reload()
    await expect.poll(() => page.getByTestId('bot-queued-item').count()).toBe(2)

    // 4. Remove one queued item -> live SSE updates both the Queued dock AND Bots list badge to 1!
    await page.getByTestId('bot-queued-item').nth(0).getByTestId('bot-queued-remove').click()
    await expect.poll(() => page.getByTestId('bot-queued-item').count()).toBe(1)
    await expect.poll(() => blockedRow.getByTestId('bot-queued-badge').textContent()).toBe('1')

    // Remove the second blocked item before enabling the model so `blockedBot` stays clean.
    await page.getByTestId('bot-queued-item').nth(0).getByTestId('bot-queued-remove').click()
    await expect.poll(() => page.getByTestId('bot-queued-item').count()).toBe(0)
    await expect.poll(() => blockedRow.getByTestId('bot-queued-badge').count()).toBe(0)

    // 5. Enable MODEL, switch to `liveBot`, start a streaming turn, queue a follow-up, verify badge + Steer!
    currentModels = [MODEL]
    await liveBots.syncSettings({
      ...DEFAULT_SETTINGS.ai,
      defaultModel: { provider: MODEL.provider, id: MODEL.id },
    })

    const liveRow = page.locator(`[data-testid="bot-row"][data-bot-id="${liveBot.id}"]`)
    await liveRow.locator('.rw-bot-row__btn').click()
    await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe('Live Remote Bot')
    await expect.poll(() => page.getByTestId('bot-transcript').textContent()).toContain('Send a message')

    await page.getByTestId('bot-input').fill('Hold live turn')
    await page.getByTestId('bot-send').click()
    await expect.poll(() => page.getByTestId('bot-transcript').textContent()).toContain('Working on live turn')

    await page.getByTestId('bot-input').fill('Follow-up while streaming')
    await page.getByTestId('bot-send').click()
    await expect.poll(() => page.getByTestId('bot-queued-item').count()).toBe(1)
    await expect.poll(() => liveRow.getByTestId('bot-queued-badge').textContent()).toBe('1')
    expect(await page.getByTestId('bot-queued-steer').isVisible()).toBe(true)

    // Click Steer -> enters steering state cleanly over SSE!
    await page.getByTestId('bot-queued-steer').click()
    await expect.poll(() => page.getByTestId('bot-queued-item').getAttribute('data-steering')).toBe('true')

    releaseLiveTurn()
    await expect.poll(() => page.getByTestId('bot-queued-item').count()).toBe(0)
    await expect.poll(() => liveRow.getByTestId('bot-queued-badge').count()).toBe(0)

    const domCsp = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    )
    expect([...cspViolations, ...domCsp]).toEqual([])
  })
})
