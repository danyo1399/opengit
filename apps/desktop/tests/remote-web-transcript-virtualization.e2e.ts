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

function createControlledStreamBackend(): {
  backend: AiBackend
  waitForStreamStarted: () => Promise<void>
  releaseStreamFinish: () => void
} {
  let turnCount = 0
  let startedResolve!: () => void
  const streamStarted = new Promise<void>((resolve) => {
    startedResolve = resolve
  })
  let releaseResolve!: () => void
  const releaseFinish = new Promise<void>((resolve) => {
    releaseResolve = resolve
  })

  const backend: AiBackend = {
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
          turnCount++
          streaming = true
          if (turnCount === 1) {
            emit({ type: 'text', delta: '## Remote Stream\n\nPart one ' })
            startedResolve()
            await releaseFinish
            // Emit many rapid token deltas to verify coalescing & exactness.
            const chunks = [
              'with **bold text** ',
              'and code:\n\n```ts\nconst rwVirt = 145\n```\n\n',
              'RW_STREAM_DONE_MARKER',
            ]
            for (const c of chunks) {
              emit({ type: 'text', delta: c })
            }
            emit({ type: 'message_end' })
            streaming = false
            emit({ type: 'settled', aborted: false })
            return
          }
          emit({ type: 'text', delta: `Queued reply: ${message}` })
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

  return {
    backend,
    waitForStreamStarted: () => streamStarted,
    releaseStreamFinish: () => releaseResolve(),
  }
}

describe('Remote Web transcript virtualization & streaming optimization E2E (issue #145)', () => {
  test('virtualizes 1,200-message transcript on mobile and desktop with bounded DOM, scroll anchor preservation, non-yanking SSE streaming settling to Markdown, queued dock, virtualized search/pin jump, and zero CSP violations', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-virtual-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

    const TOTAL_MESSAGES = 1200
    const dbPath = path.join(dataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    const ids: number[] = []
    const secondBotIds: number[] = []
    try {
      seed.insertBot({
        id: 'bot-rw-virtual-1200',
        name: 'Remote Virtual Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Remote Web virtualization test bot.',
        model: { provider: MODEL.provider, id: MODEL.id },
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: true,
        lastMessage: `Assistant turn #${TOTAL_MESSAGES}`,
        lastMessageAt: 1_700_000_000_000 + TOTAL_MESSAGES * 1000,
        unread: 0,
      })
      seed.insertBot({
        id: 'bot-rw-virtual-tall',
        name: 'Tall Bottom Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Tests direct bot switching and tall bottom item scroll pinning.',
        model: { provider: MODEL.provider, id: MODEL.id },
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: true,
        lastMessage: 'Tall Bot turn #120',
        lastMessageAt: 1_700_000_000_000 + 500_000,
        unread: 0,
      })
      for (let i = 1; i <= 120; i++) {
        const at = 1_700_000_000_000 + i * 1000
        if (i >= 110 && i % 2 === 0) {
          const paragraphs = Array.from(
            { length: 6 },
            (_, p) =>
              `Tall bot message #${i} paragraph ${p + 1}: Deliberately tall multi-paragraph block exceeding estimated item height.`,
          ).join('\n\n')
          secondBotIds.push(
            seed.insertMessage(
              'bot-rw-virtual-tall',
              { kind: 'assistant', text: `### Tall Bot #${i}\n\n${paragraphs}`, thinking: '', streaming: false, at },
              at,
            ),
          )
        } else {
          secondBotIds.push(
            seed.insertMessage(
              'bot-rw-virtual-tall',
              i % 2 === 1
                ? { kind: 'user', text: `Tall Bot user #${i}`, at }
                : { kind: 'assistant', text: `Tall Bot turn #${i}`, thinking: '', streaming: false, at },
              at,
            ),
          )
        }
      }
      for (let i = 1; i <= TOTAL_MESSAGES; i++) {
        const at = 1_700_000_000_000 + i * 1000
        if (i === 15) {
          ids.push(
            seed.insertMessage(
              'bot-rw-virtual-1200',
              { kind: 'assistant', text: 'Remote unloaded RW_VIRT_OLD_15 marker.', thinking: '', streaming: false, at },
              at,
            ),
          )
        } else if (i === 25) {
          ids.push(
            seed.insertMessage(
              'bot-rw-virtual-1200',
              { kind: 'assistant', text: 'Remote pinned RW_VIRT_PIN_25 marker.', thinking: '', streaming: false, at },
              at,
            ),
          )
        } else if (i === 950) {
          ids.push(
            seed.insertMessage(
              'bot-rw-virtual-1200',
              { kind: 'assistant', text: 'Remote loaded-unmounted RW_VIRT_LOADED_950 marker.', thinking: '', streaming: false, at },
              at,
            ),
          )
        } else if (i % 10 === 0) {
          ids.push(
            seed.insertMessage(
              'bot-rw-virtual-1200',
              {
                kind: 'assistant',
                text: `### Remote Section #${i}\n\n| Key | Value |\n| --- | --- |\n| turn | ${i} |\n\n\`\`\`ts\nconst n = ${i}\n\`\`\``,
                thinking: `Hidden thought ${i}`,
                streaming: false,
                at,
              },
              at,
            ),
          )
        } else if (i % 2 === 1) {
          ids.push(seed.insertMessage('bot-rw-virtual-1200', { kind: 'user', text: `User turn #${i}`, at }, at))
        } else {
          ids.push(
            seed.insertMessage(
              'bot-rw-virtual-1200',
              { kind: 'assistant', text: `Assistant turn #${i}`, thinking: '', streaming: false, at },
              at,
            ),
          )
        }
      }
      seed.pinMessage('bot-rw-virtual-1200', ids[24], { kind: 'user' }, 1_700_000_030_000)
    } finally {
      seed.close()
    }

    const oldSearchId = String(ids[14])
    const oldPinId = String(ids[24])
    const loadedUnmountedSearchId = String(ids[949])
    const firstInitialId = String(ids[TOTAL_MESSAGES - BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE])
    const latestInitialId = String(ids[TOTAL_MESSAGES - 1])
    const secondBotLatestId = String(secondBotIds[secondBotIds.length - 1])

    const controlled = createControlledStreamBackend()
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })
    const bots = createBotsApi({
      backend: controlled.backend,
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
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const page = await context.newPage()

    const consoleCspErrors: string[] = []
    page.on('console', (msg) => {
      if (/content security policy/i.test(msg.text())) consoleCspErrors.push(msg.text())
    })
    await page.addInitScript(() => {
      ;(window as unknown as { __cspViolations: string[] }).__cspViolations = []
      window.addEventListener('securitypolicyviolation', (event) => {
        ;(window as unknown as { __cspViolations: string[] }).__cspViolations.push(
          `${event.violatedDirective}: ${event.blockedURI}`,
        )
      })
    })

    let detailGetCount = 0
    page.on('request', (req) => {
      const url = new URL(req.url())
      if (url.pathname === '/api/bots/bot-rw-virtual-1200' && req.method() === 'GET') {
        detailGetCount++
      }
    })

    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()
    await page.getByTestId('bot-row').filter({ hasText: 'Remote Virtual Bot' }).click()

    const transcript = page.getByTestId('bot-transcript')
    await transcript.locator(`[data-message-id="${latestInitialId}"]`).waitFor({ state: 'visible' })
    expect(detailGetCount).toBe(1)

    // 1. Bounded DOM on initial 100-item page.
    const initialRendered = await transcript.locator('[data-message-id]').count()
    expect(initialRendered).toBeGreaterThan(0)
    expect(initialRendered).toBeLessThan(50)

    // 2. Scroll to top, tag #1101, load 3 older pages (400 loaded items), verify prepend anchor & bounded DOM.
    await transcript.evaluate((el) => {
      el.scrollTop = 0
    })
    await transcript.locator(`[data-message-id="${firstInitialId}"]`).waitFor({ state: 'visible' })
    await transcript.evaluate((el, anchorId) => {
      ;(window as unknown as { __rwVirtAnchor?: Element | null }).__rwVirtAnchor = el.querySelector(
        `[data-message-id="${anchorId}"]`,
      )
    }, firstInitialId)

    await page.getByTestId('bot-load-older-btn').click()
    await expect.poll(() => transcript.getAttribute('data-loaded-count')).toBe('200')

    const afterPrepend = await transcript.evaluate((el, anchorId) => {
      const cur = el.querySelector(`[data-message-id="${anchorId}"]`)
      return {
        sameNode: cur !== null && cur === (window as unknown as { __rwVirtAnchor?: Element | null }).__rwVirtAnchor,
        scrollTop: el.scrollTop,
        renderedCount: el.querySelectorAll('[data-message-id]').length,
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      }
    }, firstInitialId)
    expect(afterPrepend.sameNode).toBe(true)
    expect(afterPrepend.scrollTop).toBeGreaterThan(200)
    expect(afterPrepend.renderedCount).toBeLessThan(50)
    expect(afterPrepend.overflowX).toBe(false)

    for (const expectedTotal of ['300', '400']) {
      await transcript.evaluate((el) => {
        el.scrollTop = 0
      })
      await page.getByTestId('bot-load-older-btn').click()
      await expect.poll(() => transcript.getAttribute('data-loaded-count')).toBe(expectedTotal)
    }
    expect(await transcript.locator('[data-message-id]').count()).toBeLessThan(50)

    // Scroll to bottom -> #1200 mounts and DOM stays bounded.
    await page.getByTestId('bot-scroll-bottom').click()
    await transcript.locator(`[data-message-id="${latestInitialId}"]`).waitFor({ state: 'visible' })
    expect(await transcript.locator('[data-message-id]').count()).toBeLessThan(50)

    // 3. Search jump to LOADED-BUT-UNMOUNTED message (#950) inside the 400-item virtualized list.
    expect(await transcript.locator(`[data-message-id="${loadedUnmountedSearchId}"]`).count()).toBe(0)
    await page.getByTestId('bot-search-toggle').click()
    await page.getByTestId('bot-search-input').fill('RW_VIRT_LOADED_950')
    await page.getByTestId('bot-search-result').first().click()
    const jumpedLoaded = transcript.locator(`[data-message-id="${loadedUnmountedSearchId}"]`)
    await jumpedLoaded.waitFor({ state: 'visible' })
    await expect
      .poll(async () => (await jumpedLoaded.getAttribute('class')) ?? '')
      .toContain('rw-msg-row--highlight')

    // 4. Controlled SSE streaming: verify no full transcript refetch, no remount, no scroll-yank, queued dock intact, exact settled Markdown!
    await page.getByTestId('bot-scroll-bottom').click()
    await transcript.locator(`[data-message-id="${latestInitialId}"]`).waitFor({ state: 'visible' })
    await transcript.evaluate((el, id) => {
      ;(window as unknown as { __rwExisting?: Element | null }).__rwExisting = el.querySelector(
        `[data-message-id="${id}"]`,
      )
    }, latestInitialId)

    const detailGetsBeforeStream = detailGetCount
    await page.getByTestId('bot-input').fill('Stream over SSE')
    await page.getByTestId('bot-send').click()
    await controlled.waitForStreamStarted()

    await transcript.getByTestId('markdown-streaming').waitFor({ state: 'visible' })
    const sameDuringStream = await transcript.evaluate((el, id) => {
      const cur = el.querySelector(`[data-message-id="${id}"]`)
      return cur !== null && cur === (window as unknown as { __rwExisting?: Element | null }).__rwExisting
    }, latestInitialId)
    expect(sameDuringStream).toBe(true)

    // Queue follow-up while streaming -> queued dock & mobile composer intact!
    await page.getByTestId('bot-input').fill('Queued mobile message')
    await page.getByTestId('bot-send').click()
    await page.getByTestId('bot-queued').waitFor({ state: 'visible' })

    // Scroll up mid-stream -> finishing stream must NOT yank user back to bottom!
    const scrolledUpTop = await transcript.evaluate((el) => {
      const target = Math.max(0, el.scrollTop - 1200)
      el.scrollTop = target
      return el.scrollTop
    })
    await page.getByTestId('bot-scroll-bottom').waitFor({ state: 'visible' })

    controlled.releaseStreamFinish()
    await expect.poll(() => page.getByTestId('bot-queued').count()).toBe(0)

    // Zero full-transcript HTTP refetches occurred during SSE streaming.
    expect(detailGetCount).toBe(detailGetsBeforeStream)

    const scrollAfterStream = await transcript.evaluate((el) => ({
      scrollTop: el.scrollTop,
      distanceFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
    }))
    expect(Math.abs(scrollAfterStream.scrollTop - scrolledUpTop)).toBeLessThan(150)
    expect(scrollAfterStream.distanceFromBottom).toBeGreaterThan(400)

    // Jump to bottom -> verify exact settled Markdown output!
    await page.getByTestId('bot-scroll-bottom').click()
    const settledBubble = transcript
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'RW_STREAM_DONE_MARKER' })
    await settledBubble.waitFor({ state: 'visible' })
    expect(await settledBubble.locator('h2').textContent()).toBe('Remote Stream')
    expect(await settledBubble.locator('strong').textContent()).toBe('bold text')
    expect(await settledBubble.getByTestId('markdown-code-copy').count()).toBe(1)

    // 5. Search & pin jump to unloaded far-older messages (#15 and #25).
    await page.getByTestId('bot-search-toggle').click()
    await page.getByTestId('bot-search-input').fill('RW_VIRT_OLD_15')
    await page.getByTestId('bot-search-result').first().click()
    const jumpedOldSearch = transcript.locator(`[data-message-id="${oldSearchId}"]`)
    await jumpedOldSearch.waitFor({ state: 'visible' })
    await expect
      .poll(async () => (await jumpedOldSearch.getAttribute('class')) ?? '')
      .toContain('rw-msg-row--highlight')

    await page.getByTestId('bot-pinned-bar').click()
    await page.getByTestId('bot-pinned-item-jump').first().click()
    const jumpedOldPin = transcript.locator(`[data-message-id="${oldPinId}"]`)
    await jumpedOldPin.waitFor({ state: 'visible' })
    await expect
      .poll(async () => (await jumpedOldPin.getAttribute('class')) ?? '')
      .toContain('rw-msg-row--highlight')

    // 6. Verify desktop split-pane layout (1280x800), direct bot-to-bot switch from scrolled-up Bot A -> Bot B,
    // tall bottom item scroll-to-bottom pinning, zero horizontal overflow, and zero CSP violations!
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.getByTestId('bot-jump-to-latest-btn').click()
    await transcript.locator(`[data-message-id="${latestInitialId}"]`).waitFor({ state: 'visible' })

    // Scroll Bot A to top (unpinned), then switch directly to Tall Bottom Bot in the split-pane sidebar.
    await transcript.evaluate((el) => {
      el.scrollTop = 0
    })
    await page.getByTestId('bot-scroll-bottom').waitFor({ state: 'visible' })

    await page.getByTestId('bot-row').filter({ hasText: 'Tall Bottom Bot' }).locator('.rw-bot-row__btn').click()
    await transcript.locator(`[data-message-id="${secondBotLatestId}"]`).waitFor({ state: 'visible' })
    await expect
      .poll(() =>
        transcript.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
      )
      .toBeLessThanOrEqual(4)

    // Scroll Tall Bottom Bot to top, then click scroll-to-bottom -> tall bottom items measure and land at true bottom.
    await transcript.evaluate((el) => {
      el.scrollTop = 0
    })
    await page.getByTestId('bot-scroll-bottom').waitFor({ state: 'visible' })
    await page.getByTestId('bot-scroll-bottom').click()
    await transcript.locator(`[data-message-id="${secondBotLatestId}"]`).waitFor({ state: 'visible' })
    await expect
      .poll(() =>
        transcript.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
      )
      .toBeLessThanOrEqual(4)

    const finalChecks = await page.evaluate(() => ({
      cspViolations: (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      renderedCount: document.querySelectorAll('[data-testid="bot-transcript"] [data-message-id]').length,
      mainInlineStyles: document.querySelector('.rw-main')?.querySelectorAll('[style]').length ?? 0,
    }))
    expect(finalChecks.cspViolations).toEqual([])
    expect(consoleCspErrors).toEqual([])
    expect(finalChecks.overflowX).toBe(false)
    expect(finalChecks.renderedCount).toBeLessThan(60)
    expect(finalChecks.mainInlineStyles).toBe(0)
  })
})
