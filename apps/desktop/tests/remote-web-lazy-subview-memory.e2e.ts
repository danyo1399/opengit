import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { createRoutineService, type RoutineService } from '../src/main/botRoutines'
import { openBotsDb } from '../src/main/botsDb'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import type { AgentModelInfo } from '../src/shared/agentChat'
import { defaultBotSettings } from '../src/shared/bots'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const buildDir = path.resolve(__dirname, '../out')

// Valid 1x1 red PNG bytes (68 bytes).
const PNG_1X1_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
)

const cleanups: Array<() => Promise<void> | void> = []
let browser: Browser | null = null

afterEach(async () => {
  await browser?.close()
  browser = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const MODEL: AgentModelInfo = {
  provider: 'openai',
  id: 'gpt-4o',
  name: 'GPT-4o',
  reasoning: false,
  images: true,
}

function createFakeBackend(): AiBackend {
  return {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [MODEL]
    },
    async listChatModels() {
      return [MODEL]
    },
    async resolveModel() {
      return MODEL
    },
    async complete() {
      return { text: '', model: MODEL }
    },
    async runReadOnlyTask() {
      return { text: '', model: MODEL }
    },
    async syncSettings() {
      // no-op
    },
    shutdown() {
      // no-op
    },
    async createChatSession(sessionOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      let streaming = false
      const emit = (event: AgentChatSessionEvent) => {
        for (const l of [...listeners]) l(event)
      }
      return {
        get model() {
          return MODEL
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
        async setModel() {
          return MODEL
        },
        async syncModel() {
          // no-op
        },
        async prepareAttachments() {
          return { images: [], text: '', shown: [] }
        },
        async prompt(message) {
          streaming = true
          emit({ type: 'text', delta: `Remote reply: ${message}` })
          emit({ type: 'message_end' })
          streaming = false
          emit({ type: 'settled', aborted: false })
        },
        async steer() {
          // no-op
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
}

describe('Remote Web slim initial payload, lazy subviews, media thumbnails, on-demand tool outputs, and strict CSP E2E (issue #146)', () => {
  test('verifies bounded initial payload, zero eager subview fetches, lazy thumbnails + lightbox full media, on-demand tool output expansion, subview caching & retry, and strict CSP on mobile and desktop', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-lazy-e2e-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

    const botId = 'bot-rw-lazy'
    const botHome = path.join(dataDir, 'bots', botId)
    const attDir = path.join(botHome, 'attachments')
    await fs.mkdir(attDir, { recursive: true })
    const imgPath = path.join(attDir, 'diagram.png')
    await fs.writeFile(imgPath, PNG_1X1_BYTES)

    const TOTAL_MESSAGES = 1_050
    const TOOL_TAIL = 'REMOTE_WEB_FULL_TOOL_OUTPUT_TAIL_146'
    const LARGE_TOOL_OUTPUT = `${'Z'.repeat(9_000)}\n${TOOL_TAIL}`

    const seed = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    let pinnedMessageId = 0
    try {
      seed.insertBot({
        id: botId,
        name: 'Remote Scale Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Remote Web lazy loading verification.',
        model: null,
        reasoningEffort: null,
        settings: { ...defaultBotSettings(), showThinkingAndTools: true },
        piSessionFile: null,
        greeted: true,
        lastMessage: 'Remote scale check ready.',
        lastMessageAt: 1_700_000_000_000 + TOTAL_MESSAGES * 1000,
        unread: 0,
      })

      seed.insertAttachment({
        id: 'att-rw-img',
        botId,
        messageId: null,
        knowledgeId: null,
        kind: 'image',
        originalName: 'diagram.png',
        storedName: 'diagram.png',
        storedPath: imgPath,
        originalPath: imgPath,
        mimeType: 'image/png',
        sizeBytes: PNG_1X1_BYTES.length,
        extractionStatus: 'done',
        extractedText: '',
        imageDescription: 'System architecture diagram',
        extractionError: null,
        thumbnailPath: null,
        mediaDurationMs: null,
        mediaWidth: 1,
        mediaHeight: 1,
        createdAt: 1_700_000_000_100,
      })
      seed.upsertKnowledge(botId, {
        kind: 'rule',
        content: 'Keep Remote Web payloads slim.',
        now: 1_700_000_000_200,
      })
      seed.createRoutine({
        id: 'rtn-rw-1',
        botId,
        name: 'Morning Standup',
        instructions: 'Post morning summary.',
        scheduleKind: 'cron',
        runAt: null,
        cronExpression: '0 9 * * *',
        enabled: true,
        nextRunAt: Date.now() + 3_600_000,
        createdAt: 1_700_000_000_300,
        updatedAt: 1_700_000_000_300,
      })

      for (let i = 1; i <= TOTAL_MESSAGES; i++) {
        const at = 1_700_000_000_000 + i * 1000
        if (i === TOTAL_MESSAGES - 3) {
          seed.insertMessage(
            botId,
            {
              kind: 'user',
              text: 'Review diagram and deleted report',
              attachments: [
                {
                  name: 'diagram.png',
                  attachmentId: 'att-rw-img',
                  attachmentKind: 'image',
                  image: `data:image/png;base64,${PNG_1X1_BYTES.toString('base64')}`,
                  sizeBytes: PNG_1X1_BYTES.length,
                },
                {
                  name: 'old-removed.pdf',
                  attachmentId: 'att-rw-deleted',
                  attachmentKind: 'document',
                  sizeBytes: 1500,
                },
              ],
              at,
            },
            at,
          )
        } else if (i === TOTAL_MESSAGES - 2) {
          seed.insertMessage(
            botId,
            {
              kind: 'tool',
              id: 'tc-rw-large',
              name: 'bash',
              summary: 'cat huge-output.log',
              input: 'cat huge-output.log',
              output: LARGE_TOOL_OUTPUT,
              status: 'done',
            },
            at,
          )
        } else if (i === TOTAL_MESSAGES - 1) {
          pinnedMessageId = seed.insertMessage(
            botId,
            {
              kind: 'assistant',
              text: 'RW_PINNED_NOTE: lazy loading verified.',
              thinking: '',
              streaming: false,
              at,
            },
            at,
          )
        } else if (i === TOTAL_MESSAGES) {
          seed.insertMessage(
            botId,
            {
              kind: 'assistant',
              text: 'Remote scale check ready.',
              thinking: '',
              streaming: false,
              at,
            },
            at,
          )
        } else if (i % 2 === 1) {
          seed.insertMessage(botId, { kind: 'user', text: `History user #${i}`, at }, at)
        } else {
          seed.insertMessage(
            botId,
            { kind: 'assistant', text: `History assistant #${i}`, thinking: '', streaming: false, at },
            at,
          )
        }
      }
      seed.pinMessage(botId, pinnedMessageId, { kind: 'user' }, 1_700_002_000_000)
    } finally {
      seed.close()
    }

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })
    const jobs = createJobsService({ sharedDb, eventBus })
    let routineServiceRef: RoutineService | null = null
    const bots = createBotsApi({
      backend: createFakeBackend(),
      dataDir: () => dataDir,
      queues,
      eventBus,
      getRoutineService: () => routineServiceRef,
    })
    const routineService = createRoutineService({
      getDb: () => bots.getDb(),
      jobs,
      bots: {
        deliverRoutineTrigger: (input) => bots.deliverRoutineTrigger(input),
        hasQueuedRoutinePrompt: (id, routineId) => bots.hasQueuedRoutinePrompt(id, routineId),
        hasPendingRoutineRun: (runId) => bots.hasPendingRoutineRun(runId),
        cancelQueuedRoutinePrompts: (id, routineId) => bots.cancelQueuedRoutinePrompts(id, routineId),
        getBotName: (id) => bots.getBotContext(id)?.botName ?? null,
      },
      getTimezone: () => 'UTC',
      eventBus,
    })
    routineServiceRef = routineService
    queues.start()

    const server = createRemoteWebServer({
      dataDir: () => dataDir,
      bots: bots.api,
      getBotHomeDir: (id) => bots.getBotContext(id)?.homeDir ?? null,
      eventBus,
      webDistDir: path.join(buildDir, 'remote-web'),
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    cleanups.push(async () => {
      await server.close()
      jobs.shutdown()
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
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (ev) => {
        ;(window as unknown as { __cspViolations?: string[] }).__cspViolations = [
          ...((window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []),
          `${ev.violatedDirective}:${ev.blockedURI}`,
        ]
      })
    })
    const pageErrors: string[] = []
    page.on('pageerror', (err) => {
      pageErrors.push(err.message)
    })
    page.on('console', (msg) => {
      if (/content security policy/i.test(msg.text())) {
        cspViolations.push(msg.text())
      }
    })

    const apiCalls: string[] = []
    let initialDetailBytes = 0
    let initialDetailBody = ''
    page.on('request', (req) => {
      const url = new URL(req.url())
      if (url.pathname.startsWith('/api/bots/')) {
        apiCalls.push(`${req.method()} ${url.pathname}${url.search}`)
      }
    })
    page.on('response', async (res) => {
      const url = new URL(res.url())
      if (res.request().method() === 'GET' && url.pathname === `/api/bots/${botId}`) {
        const text = await res.text()
        initialDetailBody = text
        initialDetailBytes = Buffer.byteLength(text, 'utf8')
      }
    })

    // Fail the first GET /routines request to test error + Retry state cleanly.
    let failFirstRoutines = true
    await page.route(`**/api/bots/${botId}/routines`, async (route) => {
      if (route.request().method() === 'GET' && failFirstRoutines) {
        failFirstRoutines = false
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Simulated transient routines failure' }),
        })
        return
      }
      await route.continue()
    })

    // Sign in and open the bot.
    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()
    const botRow = page.getByTestId('bot-row').filter({ hasText: 'Remote Scale Bot' })
    await botRow.waitFor({ state: 'visible', timeout: 15_000 })
    await botRow.locator('button').first().click()
    await page.getByTestId('bot-transcript').waitFor({ state: 'visible', timeout: 15_000 })

    // Wait for initial detail hydration to finish before asserting payload stats.
    await page.getByTestId('bot-pinned-bar').waitFor({ state: 'visible', timeout: 10_000 })
    await vi.waitFor(() => expect(initialDetailBytes).toBeGreaterThan(0), { timeout: 5_000 })

    // 1. Assert slim initial detail payload size, zero base64 blobs, and ZERO eager subview requests!
    expect(initialDetailBytes).toBeLessThan(128 * 1024)
    expect(initialDetailBody).not.toContain('data:image/')
    expect(initialDetailBody).not.toContain(TOOL_TAIL)
    const parsedDetail = JSON.parse(initialDetailBody) as Record<string, unknown>
    expect(parsedDetail.attachments).toBeUndefined()
    expect(parsedDetail.knowledge).toBeUndefined()
    expect(parsedDetail.pins).toBeUndefined()
    expect(parsedDetail.routines).toBeUndefined()

    expect(apiCalls.some((c) => c.includes(`/api/bots/${botId}/attachments` ) && !c.includes('/content'))).toBe(false)
    expect(apiCalls.some((c) => c.includes(`/api/bots/${botId}/knowledge`))).toBe(false)
    expect(apiCalls.some((c) => c.includes(`/api/bots/${botId}/pins`))).toBe(false)
    expect(apiCalls.some((c) => c.includes(`/api/bots/${botId}/routines`))).toBe(false)

    // 2. Pinned bar + deleted attachment chip render accurately before any subview loads.
    await page.getByTestId('bot-pinned-bar').waitFor({ state: 'visible', timeout: 10_000 })
    expect(await page.getByTestId('bot-pinned-count').textContent()).toBe('1')
    expect(await page.getByTestId('bot-pinned-bar-excerpt').textContent()).toContain('RW_PINNED_NOTE')
    await page.getByTestId('chat-attachment-deleted').waitFor({ state: 'visible', timeout: 10_000 })
    expect(await page.getByTestId('chat-attachment-deleted').textContent()).toContain('old-removed.pdf')

    // 3. Transcript image uses lazy thumbnail (?thumbnail=1) and full-size content loads ONLY when opening lightbox.
    const imgBtn = page.getByTestId('chat-message-image-preview')
    await imgBtn.waitFor({ state: 'visible', timeout: 10_000 })
    const thumbImg = imgBtn.locator('img')
    expect(await thumbImg.getAttribute('loading')).toBe('lazy')
    expect(await thumbImg.getAttribute('src')).toContain('/content?thumbnail=1')
    expect(
      apiCalls.some((c) => c === `GET /api/bots/${botId}/attachments/att-rw-img/content`),
    ).toBe(false)

    await imgBtn.click()
    await vi.waitFor(
      () => {
        expect(
          apiCalls.some((c) => c === `GET /api/bots/${botId}/attachments/att-rw-img/content`),
        ).toBe(true)
      },
      { timeout: 10_000 },
    )
    await page.keyboard.press('Escape')

    // 4. Expanding truncated tool card fetches /messages/:id/output on demand and caches it.
    const toolCard = page.getByTestId('bot-tool').first()
    await toolCard.waitFor({ state: 'visible', timeout: 10_000 })
    await toolCard.locator('.rw-tool__head').click()
    await vi.waitFor(
      async () => {
        expect(await toolCard.getByTestId('bot-tool-output').textContent()).toContain(TOOL_TAIL)
      },
      { timeout: 10_000 },
    )
    const toolOutputFetches = apiCalls.filter((c) => c.includes('/output'))
    expect(toolOutputFetches).toHaveLength(1)
    // Collapse & re-expand -> cached, no second fetch.
    await toolCard.locator('.rw-tool__head').click()
    await toolCard.locator('.rw-tool__head').click()
    await toolCard.getByTestId('bot-tool-output').waitFor({ state: 'visible', timeout: 5_000 })
    expect(await toolCard.getByTestId('bot-tool-output').textContent()).toContain(TOOL_TAIL)
    expect(apiCalls.filter((c) => c.includes('/output'))).toHaveLength(1)

    // 5. Lazy load Pins -> opens, fetches once, revisits from cache.
    await page.getByTestId('bot-pinned-bar').click()
    await vi.waitFor(async () => expect(await page.getByTestId('bot-pinned-item').count()).toBe(1))
    await page.getByTestId('bot-pinned-popover-close').click()
    await page.getByTestId('bot-pinned-bar').click()
    await vi.waitFor(async () => expect(await page.getByTestId('bot-pinned-item').count()).toBe(1))
    await page.getByTestId('bot-pinned-popover-close').click()
    expect(apiCalls.filter((c) => c === `GET /api/bots/${botId}/pins`)).toHaveLength(1)

    // 6. Lazy load Attachments -> fetches once, uses ?thumbnail=1 + loading="lazy", cached on revisit.
    await page.getByTestId('bot-attachments-toggle').click()
    await vi.waitFor(async () => expect(await page.getByTestId('bot-attachment-item').count()).toBe(1))
    expect(await page.locator('img.rw-att-thumb').getAttribute('loading')).toBe('lazy')
    expect(await page.locator('img.rw-att-thumb').getAttribute('src')).toContain('/content?thumbnail=1')
    await page.getByTestId('bot-attachments-back').click()
    await page.getByTestId('bot-attachments-toggle').click()
    await vi.waitFor(async () => expect(await page.getByTestId('bot-attachment-item').count()).toBe(1))
    await page.getByTestId('bot-attachments-back').click()
    expect(apiCalls.filter((c) => c === `GET /api/bots/${botId}/attachments`)).toHaveLength(1)

    // 7. Lazy load Knowledge -> fetches once, cached on revisit.
    await page.getByTestId('bot-knowledge-toggle').click()
    await vi.waitFor(async () => expect(await page.getByTestId('bot-knowledge-item').count()).toBe(1))
    await page.getByTestId('bot-knowledge-back').click()
    await page.getByTestId('bot-knowledge-toggle').click()
    await vi.waitFor(async () => expect(await page.getByTestId('bot-knowledge-item').count()).toBe(1))
    await page.getByTestId('bot-knowledge-back').click()
    expect(apiCalls.filter((c) => c === `GET /api/bots/${botId}/knowledge`)).toHaveLength(1)

    // 8. Lazy load Routines -> first call fails -> renders error + Retry -> Retry succeeds and caches!
    await page.getByTestId('bot-routines-toggle').click()
    await page.getByTestId('bot-routines-error').waitFor({ state: 'visible', timeout: 10_000 })
    await page.getByTestId('bot-routines-retry').click()
    await vi.waitFor(async () => expect(await page.getByTestId('bot-routine-row').count()).toBe(1))
    expect(await page.getByTestId('bot-routine-name').textContent()).toBe('Morning Standup')
    await page.getByTestId('bot-routines-back').click()
    await page.getByTestId('bot-routines-toggle').click()
    await vi.waitFor(async () => expect(await page.getByTestId('bot-routine-row').count()).toBe(1))
    await page.getByTestId('bot-routines-back').click()
    // 1 failed + 1 retry = 2 total calls (revisit did NOT make a 3rd call).
    expect(apiCalls.filter((c) => c === `GET /api/bots/${botId}/routines`)).toHaveLength(2)

    // 9. SSE reconnect while a lazy sub-view (Knowledge) is open must auto-refetch fresh state
    //    instead of getting stuck on "Loading …", preserve local subview filter state, AND refresh
    //    referencedPins on reconnect so a message unpinned while disconnected no longer renders pinned.
    await page.getByTestId('bot-knowledge-toggle').click()
    await vi.waitFor(async () => expect(await page.getByTestId('bot-knowledge-item').count()).toBe(1))
    await page.getByTestId('bot-knowledge-filter-rule').click()
    expect(await page.getByTestId('bot-knowledge-filter-rule').getAttribute('aria-selected')).toBe('true')

    const knowledgeCallsBeforeReconnect = apiCalls.filter((c) => c === `GET /api/bots/${botId}/knowledge`).length
    const activePort = status.port!

    // Drop the server briefly to force an SSE disconnect, mutate SQLite directly while offline
    // (add a second rule + unpin the pinned message), then restart on the same port to trigger SSE reconnect.
    await server.applySettings({ enabled: false, port: activePort })
    const dbWhileOffline = bots.getDb()!
    dbWhileOffline.upsertKnowledge(botId, {
      kind: 'rule',
      content: 'Added while SSE was disconnected.',
      now: Date.now(),
    })
    expect(dbWhileOffline.unpinMessage(botId, pinnedMessageId, { unpinUserPin: true }).removed).toBe(true)
    await server.applySettings({ enabled: true, port: activePort })

    // Open Knowledge sub-view must recover automatically on SSE reconnect and show both rules
    // (never stuck on "Loading knowledge…"), while preserving the active "Rules" filter tab.
    await vi.waitFor(
      async () => {
        expect(await page.getByTestId('bot-knowledge-item').count()).toBe(2)
      },
      { timeout: 15_000 },
    )
    expect(apiCalls.filter((c) => c === `GET /api/bots/${botId}/knowledge`).length).toBeGreaterThan(
      knowledgeCallsBeforeReconnect,
    )
    expect(await page.getByTestId('bot-knowledge-filter-rule').getAttribute('aria-selected')).toBe('true')
    await page.getByTestId('bot-knowledge-back').click()

    // Returning to chat: message unpinned while disconnected must no longer carry stale pin badge or pinned bar.
    await vi.waitFor(async () => expect(await page.getByTestId('bot-pinned-bar').count()).toBe(0), { timeout: 10_000 })
    const unpinnedBubble = page.locator(`[data-message-id="${pinnedMessageId}"]`)
    await unpinnedBubble.waitFor({ state: 'visible', timeout: 10_000 })
    expect(await unpinnedBubble.getAttribute('data-pinned')).toBe('false')

    // 10. Verify mobile viewport (390x844) renders cleanly with zero CSP violations.
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByTestId('bot-transcript').waitFor({ state: 'visible', timeout: 10_000 })
    const domViolations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    )
    expect(cspViolations).toEqual([])
    expect(domViolations).toEqual([])
    expect(pageErrors).toEqual([])
  }, 60_000)
})
