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
import { openBotsDb } from '../src/main/botsDb'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import type { AgentModelInfo } from '../src/shared/agentChat'
import { BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE, defaultBotSettings } from '../src/shared/bots'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const buildDir = path.resolve(__dirname, '../out')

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
  images: false,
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
        for (const listener of [...listeners]) listener(event)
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
          emit({ type: 'text', delta: `Remote streamed reply: ${message}` })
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

describe('Remote Web paginated transcript hydration E2E (issue #144)', () => {
  test('hydrates only latest page over HTTP, prepends older pages preserving scroll & keys, jumps to unloaded search/pin targets, streams live replies, and passes strict CSP on mobile & desktop', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-pagination-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

    const TOTAL_MESSAGES = 520
    const dbPath = path.join(dataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    const ids: number[] = []
    try {
      seed.insertBot({
        id: 'bot-remote-large',
        name: 'Remote Archive Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Remote pagination bot.',
        model: { provider: MODEL.provider, id: MODEL.id },
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: true,
        lastMessage: `Assistant turn #${TOTAL_MESSAGES}`,
        lastMessageAt: 1_700_000_000_000 + TOTAL_MESSAGES * 1000,
        unread: 0,
      })
      for (let i = 1; i <= TOTAL_MESSAGES; i++) {
        const at = 1_700_000_000_000 + i * 1000
        if (i === 12) {
          ids.push(
            seed.insertMessage(
              'bot-remote-large',
              { kind: 'assistant', text: 'Remote milestone RW_SEARCH_NEEDLE_ALPHA here.', thinking: '', streaming: false, at },
              at,
            ),
          )
        } else if (i === 20) {
          ids.push(
            seed.insertMessage(
              'bot-remote-large',
              { kind: 'assistant', text: 'Remote pinned RW_PINNED_NEEDLE_OMEGA here.', thinking: '', streaming: false, at },
              at,
            ),
          )
        } else if (i % 2 === 1) {
          ids.push(seed.insertMessage('bot-remote-large', { kind: 'user', text: `User turn #${i}`, at }, at))
        } else {
          ids.push(
            seed.insertMessage(
              'bot-remote-large',
              { kind: 'assistant', text: `Assistant turn #${i}`, thinking: '', streaming: false, at },
              at,
            ),
          )
        }
      }
      seed.pinMessage('bot-remote-large', ids[19], { kind: 'user' }, 1_700_000_025_000)
    } finally {
      seed.close()
    }

    const searchTargetId = String(ids[11])
    const pinnedTargetId = String(ids[19])
    const firstInitialId = String(ids[TOTAL_MESSAGES - BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE])
    const latestInitialId = String(ids[TOTAL_MESSAGES - 1])

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })
    const bots = createBotsApi({
      backend: createFakeBackend(),
      dataDir: () => dataDir,
      queues,
      eventBus,
    })
    queues.start()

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

    // Run full flow on mobile viewport (390x844), then verify desktop split-pane (1280x800) with zero CSP violations.
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const page = await context.newPage()

    const consoleCspErrors: string[] = []
    page.on('console', (msg) => {
      if (/content security policy/i.test(msg.text())) {
        consoleCspErrors.push(msg.text())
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

    let initialDetailItemCount = -1
    let initialDetailHasMore: boolean | undefined
    page.on('response', async (res) => {
      const url = new URL(res.url())
      if (url.pathname === '/api/bots/bot-remote-large' && res.request().method() === 'GET' && res.status() === 200) {
        const body = (await res.json().catch(() => null)) as {
          transcript?: { items?: unknown[] }
          transcriptPage?: { hasMore?: boolean }
        } | null
        if (body?.transcript?.items) {
          initialDetailItemCount = body.transcript.items.length
          initialDetailHasMore = body.transcriptPage?.hasMore
        }
      }
    })

    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()
    await page.getByTestId('bot-row').filter({ hasText: 'Remote Archive Bot' }).click()

    const transcript = page.getByTestId('bot-transcript')
    await transcript.locator(`[data-message-id="${latestInitialId}"]`).waitFor({ state: 'visible' })

    // Verify HTTP payload hydrated only the latest page (100 items) AND virtualization keeps DOM bounded.
    expect(initialDetailItemCount).toBe(BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE)
    expect(initialDetailHasMore).toBe(true)
    expect(await transcript.getAttribute('data-loaded-count')).toBe(String(BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE))
    const initialRenderedCount = await transcript.locator('[data-message-id]').count()
    expect(initialRenderedCount).toBeGreaterThan(0)
    expect(initialRenderedCount).toBeLessThan(BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE)
    expect(await transcript.locator(`[data-message-id="${searchTargetId}"]`).count()).toBe(0)

    // Scroll to top so #421 enters the virtualized window, record DOM node reference, click Load older.
    await transcript.evaluate((el) => {
      el.scrollTop = 0
    })
    await transcript.locator(`[data-message-id="${firstInitialId}"]`).waitFor({ state: 'visible' })
    await transcript.evaluate((el, anchorId) => {
      const node = el.querySelector(`[data-message-id="${anchorId}"]`)
      ;(window as unknown as { __rwAnchorNode?: Element | null }).__rwAnchorNode = node
    }, firstInitialId)

    await page.getByTestId('bot-load-older-btn').click()
    await expect.poll(() => transcript.getAttribute('data-loaded-count')).toBe('200')

    const afterPrepend = await transcript.evaluate((el, anchorId) => {
      const nodes = Array.from(el.querySelectorAll<HTMLElement>('[data-message-id]'))
      const renderedIds = nodes.map((n) => n.dataset.messageId ?? '')
      const currentNode = el.querySelector(`[data-message-id="${anchorId}"]`)
      const sameNode =
        currentNode !== null &&
        currentNode === (window as unknown as { __rwAnchorNode?: Element | null }).__rwAnchorNode
      return {
        totalRendered: renderedIds.length,
        uniqueCount: new Set(renderedIds).size,
        sameNode,
        scrollTop: el.scrollTop,
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      }
    }, firstInitialId)
    expect(afterPrepend.totalRendered).toBeGreaterThan(0)
    expect(afterPrepend.totalRendered).toBeLessThan(BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE)
    expect(afterPrepend.uniqueCount).toBe(afterPrepend.totalRendered)
    expect(afterPrepend.sameNode).toBe(true)
    expect(afterPrepend.scrollTop).toBeGreaterThan(200)
    expect(afterPrepend.overflowX).toBe(false)

    // Search for unloaded older message (#12) and jump to it.
    await page.getByTestId('bot-search-toggle').click()
    await page.getByTestId('bot-search-input').fill('RW_SEARCH_NEEDLE_ALPHA')
    const hit = page.getByTestId('bot-search-result').first()
    await hit.waitFor({ state: 'visible' })
    await hit.click()

    const jumpedSearch = transcript.locator(`[data-message-id="${searchTargetId}"]`)
    await jumpedSearch.waitFor({ state: 'visible' })
    await expect
      .poll(async () => (await jumpedSearch.getAttribute('class')) ?? '')
      .toContain('rw-msg-row--highlight')
    await page.getByTestId('bot-jump-to-latest-banner').waitFor({ state: 'visible' })

    // Jump back to latest page.
    await page.getByTestId('bot-jump-to-latest-btn').click()
    await page.getByTestId('bot-jump-to-latest-banner').waitFor({ state: 'hidden' })
    await transcript.locator(`[data-message-id="${latestInitialId}"]`).waitFor({ state: 'visible' })

    // Jump to unloaded older pinned message (#20).
    await page.getByTestId('bot-pinned-bar').click()
    await page.getByTestId('bot-pinned-item-jump').first().click()
    const jumpedPin = transcript.locator(`[data-message-id="${pinnedTargetId}"]`)
    await jumpedPin.waitFor({ state: 'visible' })
    await expect
      .poll(async () => (await jumpedPin.getAttribute('class')) ?? '')
      .toContain('rw-msg-row--highlight')
    await page.getByTestId('bot-jump-to-latest-banner').waitFor({ state: 'visible' })

    // Return to latest and send a live prompt to verify SSE streaming appends cleanly without full resend.
    await page.getByTestId('bot-jump-to-latest-btn').click()
    await page.getByTestId('bot-jump-to-latest-banner').waitFor({ state: 'hidden' })

    await page.getByTestId('bot-input').fill('Hello after paging')
    await page.getByTestId('bot-send').click()
    await expect.poll(async () => (await transcript.textContent()) ?? '').toContain('Remote streamed reply: Hello after paging')

    // Switch to desktop viewport (1280x800) and verify Load older + layout + zero CSP violations.
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.getByTestId('bot-load-older-btn').waitFor({ state: 'visible' })
    const cspEvents = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    )
    expect(cspEvents).toEqual([])
    expect(consoleCspErrors).toEqual([])
  })
})
