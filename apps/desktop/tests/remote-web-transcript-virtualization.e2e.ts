import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, webkit, type Browser } from 'playwright-core'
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

    const webkitExecutable = process.env.REMOTE_WEB_E2E_WEBKIT_EXECUTABLE?.trim()
    browser = webkitExecutable
      ? await webkit.launch({ headless: true, executablePath: webkitExecutable })
      : await chromium.launch({ headless: true })
    const context = await browser.newContext(
      webkitExecutable
        ? {
            viewport: { width: 390, height: 844 },
            hasTouch: true,
            isMobile: true,
            userAgent:
              'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
          }
        : { viewport: { width: 390, height: 844 } },
    )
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

    const finalChecks = await page.evaluate(() => {
      const vlist = document.querySelector<HTMLElement>('[data-testid="bot-transcript-list"]')
      const vlistStyleProps = vlist ? Array.from(vlist.style) : []
      return {
        cspViolations: (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        renderedCount: document.querySelectorAll('[data-testid="bot-transcript"] [data-message-id]').length,
        nonVlistInlineStyles: document.querySelector('.rw-main')?.querySelectorAll(':not(.og-vlist)[style]').length ?? 0,
        docRootSpacerTop: document.documentElement.style.getPropertyValue('--og-vlist-rw-top'),
        docRootSpacerBottom: document.documentElement.style.getPropertyValue('--og-vlist-rw-bottom'),
        vlistNonSpacerStyleProps: vlistStyleProps.filter((prop) => !prop.startsWith('--og-vlist-rw-')),
      }
    })
    expect(finalChecks.cspViolations).toEqual([])
    expect(consoleCspErrors).toEqual([])
    expect(finalChecks.overflowX).toBe(false)
    expect(finalChecks.renderedCount).toBeLessThan(60)
    expect(finalChecks.nonVlistInlineStyles).toBe(0)
    expect(finalChecks.docRootSpacerTop).toBe('')
    expect(finalChecks.docRootSpacerBottom).toBe('')
    expect(finalChecks.vlistNonSpacerStyleProps).toEqual([])
  })

  test('stabilizes upward and bidirectional mobile scrolling through tall multi-screen unmeasured assistant Markdown messages without viewport jumps or snapping (issue #170)', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-tall-scroll-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

    const makeTallMarkdown = (label: string, sections: number) => {
      const parts: string[] = [`## ${label} Detailed Technical Report`]
      for (let s = 1; s <= sections; s++) {
        parts.push(
          `### ${label}_SECTION_${String(s).padStart(2, '0')}\n\n` +
            `This is section ${s} of ${label} explaining multi-screen virtualized scroll anchoring behavior on narrow mobile viewports with rich Markdown paragraphs, bulleted checklists, and fenced code blocks.\n\n` +
            `- Verification point ${s}.1 for ${label} keeping visible viewport content anchored before paint\n` +
            `- Verification point ${s}.2 for ${label} measuring newly mounted rows synchronously\n\n` +
            '```ts\n' +
            `export const ${label.toLowerCase()}_sec_${s} = { index: ${s}, stable: true }\n` +
            '```',
        )
      }
      return parts.join('\n\n')
    }

    const TOTAL_MESSAGES = 100
    const TALL_OLDER_IDX = 70
    const TALL_PRIMARY_IDX = 76
    const dbPath = path.join(dataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    const ids: number[] = []
    try {
      seed.insertBot({
        id: 'bot-rw-tall-scroll',
        name: 'Tall Scroll Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Tests upward and bidirectional scrolling through tall unmeasured Markdown messages.',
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
        if (i === TALL_OLDER_IDX) {
          ids.push(
            seed.insertMessage(
              'bot-rw-tall-scroll',
              { kind: 'assistant', text: makeTallMarkdown('OLDER_TALL', 10), thinking: '', streaming: false, at },
              at,
            ),
          )
        } else if (i === TALL_PRIMARY_IDX) {
          ids.push(
            seed.insertMessage(
              'bot-rw-tall-scroll',
              { kind: 'assistant', text: makeTallMarkdown('PRIMARY_TALL', 14), thinking: '', streaming: false, at },
              at,
            ),
          )
        } else if (i % 2 === 1) {
          ids.push(seed.insertMessage('bot-rw-tall-scroll', { kind: 'user', text: `User turn #${i}`, at }, at))
        } else {
          ids.push(
            seed.insertMessage(
              'bot-rw-tall-scroll',
              { kind: 'assistant', text: `Short assistant reply #${i}`, thinking: '', streaming: false, at },
              at,
            ),
          )
        }
      }
    } finally {
      seed.close()
    }

    const tallPrimaryId = String(ids[TALL_PRIMARY_IDX - 1])
    const tallOlderId = String(ids[TALL_OLDER_IDX - 1])
    const latestId = String(ids[TOTAL_MESSAGES - 1])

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

    const webkitExecutable = process.env.REMOTE_WEB_E2E_WEBKIT_EXECUTABLE?.trim()
    browser = webkitExecutable
      ? await webkit.launch({ headless: true, executablePath: webkitExecutable })
      : await chromium.launch({ headless: true })
    const context = await browser.newContext(
      webkitExecutable
        ? {
            viewport: { width: 390, height: 844 },
            hasTouch: true,
            isMobile: true,
            userAgent:
              'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
          }
        : { viewport: { width: 390, height: 844 } },
    )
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

    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()
    await page.getByTestId('bot-row').filter({ hasText: 'Tall Scroll Bot' }).click()

    const transcript = page.getByTestId('bot-transcript')
    await transcript.locator(`[data-message-id="${latestId}"]`).waitFor({ state: 'visible' })

    // Confirm native scroll anchoring is disabled and the tall target rows start unmounted (unmeasured).
    const initialState = await transcript.evaluate(
      (el, [primaryId, olderId]) => ({
        overflowAnchor: getComputedStyle(el).overflowAnchor,
        primaryMounted: el.querySelector(`[data-message-id="${primaryId}"]`) !== null,
        olderMounted: el.querySelector(`[data-message-id="${olderId}"]`) !== null,
        viewportHeight: el.clientHeight,
      }),
      [tallPrimaryId, tallOlderId] as const,
    )
    if (!webkitExecutable) {
      expect(initialState.overflowAnchor).toBe('none')
    }
    expect(initialState.primaryMounted).toBe(false)
    expect(initialState.olderMounted).toBe(false)

    // Scroll upward step-by-step from bottom until BOTH tall multi-screen messages have mounted
    // and we have scrolled all the way through PRIMARY_TALL into OLDER_TALL.
    // On every single step, assert that the visible anchor row moves smoothly by the exact
    // requested scroll delta — zero multi-thousand-px jump when unmeasured tall rows mount in top overscan!
    const STEP_PX = 180
    let primaryFirstMounted = false
    let olderFirstMounted = false
    let tallPrimaryHeight = 0
    let maxFrame1Drift = 0
    let maxFrame2Drift = 0
    let maxFrameSnap = 0

    for (let step = 0; step < 60; step++) {
      const result = await transcript.evaluate(
        async (el, { stepPx, primaryId, olderId }) => {
          const scrollerRect = el.getBoundingClientRect()
          const rows = Array.from(el.querySelectorAll<HTMLElement>('[data-message-id]'))
          let anchorRow: HTMLElement | null = null
          for (const row of rows) {
            const rect = row.getBoundingClientRect()
            if (rect.bottom > scrollerRect.top + 4 && rect.top < scrollerRect.bottom - 4) {
              anchorRow = row
              break
            }
          }
          const anchorId = anchorRow?.dataset.messageId ?? null
          const offsetBefore = anchorRow ? anchorRow.getBoundingClientRect().top - scrollerRect.top : null
          const scrollTopBefore = el.scrollTop
          const targetScrollTop = Math.max(0, scrollTopBefore - stepPx)
          const actualDelta = scrollTopBefore - targetScrollTop
          if (actualDelta <= 0) {
            return {
              done: true,
              anchorId,
              anchorStillMounted: true,
              frame1Drift: 0,
              frame2Drift: 0,
              frameSnap: 0,
              primaryMounted: false,
              olderMounted: false,
              primaryHeight: 0,
              primaryTop: 0,
            }
          }

          el.scrollTop = targetScrollTop
          // Sample on Frame 1 (immediately after pre-paint layout effects) AND Frame 2
          // (after any async ResizeObserver pass) to verify zero 1-frame jump and zero post-paint snap.
          const offsetFrame1 = await new Promise<number | null>((resolve) =>
            requestAnimationFrame(() => {
              const a = anchorId ? el.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`) : null
              resolve(a ? a.getBoundingClientRect().top - el.getBoundingClientRect().top : null)
            }),
          )
          const offsetFrame2 = await new Promise<number | null>((resolve) =>
            requestAnimationFrame(() => {
              const a = anchorId ? el.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`) : null
              resolve(a ? a.getBoundingClientRect().top - el.getBoundingClientRect().top : null)
            }),
          )

          const scrollerRectAfter = el.getBoundingClientRect()
          const anchorAfter = anchorId
            ? el.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`)
            : null
          // Scrolling UP by `actualDelta` moves visible content DOWN by `+actualDelta`.
          const frame1Drift =
            offsetBefore !== null && offsetFrame1 !== null
              ? Math.abs(offsetFrame1 - offsetBefore - actualDelta)
              : Number.POSITIVE_INFINITY
          const frame2Drift =
            offsetBefore !== null && offsetFrame2 !== null
              ? Math.abs(offsetFrame2 - offsetBefore - actualDelta)
              : Number.POSITIVE_INFINITY
          const frameSnap =
            offsetFrame1 !== null && offsetFrame2 !== null
              ? Math.abs(offsetFrame2 - offsetFrame1)
              : Number.POSITIVE_INFINITY

          const primaryEl = el.querySelector<HTMLElement>(`[data-message-id="${primaryId}"]`)
          const olderEl = el.querySelector<HTMLElement>(`[data-message-id="${olderId}"]`)
          return {
            done: false,
            anchorId,
            anchorStillMounted: anchorAfter !== null,
            frame1Drift,
            frame2Drift,
            frameSnap,
            primaryMounted: primaryEl !== null,
            olderMounted: olderEl !== null,
            primaryHeight: primaryEl?.offsetHeight ?? 0,
            primaryTop: primaryEl ? primaryEl.getBoundingClientRect().top - scrollerRectAfter.top : Number.POSITIVE_INFINITY,
          }
        },
        { stepPx: STEP_PX, primaryId: tallPrimaryId, olderId: tallOlderId },
      )

      if (result.done) break
      expect(result.anchorStillMounted).toBe(true)
      maxFrame1Drift = Math.max(maxFrame1Drift, result.frame1Drift)
      maxFrame2Drift = Math.max(maxFrame2Drift, result.frame2Drift)
      maxFrameSnap = Math.max(maxFrameSnap, result.frameSnap)
      expect(result.frame1Drift).toBeLessThan(20)
      expect(result.frame2Drift).toBeLessThan(20)
      expect(result.frameSnap).toBeLessThan(5)

      if (result.primaryMounted) {
        primaryFirstMounted = true
        tallPrimaryHeight = Math.max(tallPrimaryHeight, result.primaryHeight)
      }
      if (result.olderMounted) {
        olderFirstMounted = true
      }
      // Stop once we have scrolled past the top of PRIMARY_TALL and OLDER_TALL is mounted too.
      if (primaryFirstMounted && olderFirstMounted && result.primaryTop > initialState.viewportHeight * 0.25) {
        break
      }
    }

    expect(primaryFirstMounted).toBe(true)
    expect(olderFirstMounted).toBe(true)
    expect(maxFrame1Drift).toBeLessThan(20)
    expect(maxFrame2Drift).toBeLessThan(20)
    expect(maxFrameSnap).toBeLessThan(5)

    // Issue #195 collapses >15-line messages by default; expand PRIMARY_TALL so we also verify
    // smooth bidirectional scrolling through a true multi-screen (> 3x viewport height) message.
    const primaryToggle = transcript
      .locator(`[data-message-id="${tallPrimaryId}"]`)
      .getByTestId('bot-message-collapse-toggle')
    if (await primaryToggle.count()) {
      await primaryToggle.click()
      await expect
        .poll(() =>
          transcript.evaluate(
            (el, id) => el.querySelector<HTMLElement>(`[data-message-id="${id}"]`)?.offsetHeight ?? 0,
            tallPrimaryId,
          ),
        )
        .toBeGreaterThan(initialState.viewportHeight * 3)
    } else {
      expect(tallPrimaryHeight).toBeGreaterThan(initialState.viewportHeight * 3)
    }

    // Scroll back and forth inside PRIMARY_TALL: verify smooth bidirectional motion with zero snapping/jitter
    // and that the "Scroll to bottom" button stays visible (unpinned).
    await page.getByTestId('bot-scroll-bottom').waitFor({ state: 'visible' })
    const backAndForthSteps = [220, 220, -180, -180, 260, -140, 200]
    for (const deltaY of backAndForthSteps) {
      const check = await transcript.evaluate(
        async (el, { delta, primaryId }) => {
          const primaryEl = el.querySelector<HTMLElement>(`[data-message-id="${primaryId}"]`)
          if (!primaryEl) return { mounted: false, drift: Number.POSITIVE_INFINITY }
          const scrollerRect = el.getBoundingClientRect()
          const offsetBefore = primaryEl.getBoundingClientRect().top - scrollerRect.top
          const beforeTop = el.scrollTop
          const nextTop = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, beforeTop + delta))
          const appliedDelta = nextTop - beforeTop
          el.scrollTop = nextTop
          await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
          const primaryAfter = el.querySelector<HTMLElement>(`[data-message-id="${primaryId}"]`)
          if (!primaryAfter) return { mounted: false, drift: Number.POSITIVE_INFINITY }
          const offsetAfter = primaryAfter.getBoundingClientRect().top - el.getBoundingClientRect().top
          // Scrolling scrollTop by `+appliedDelta` moves content top by `-appliedDelta`.
          return {
            mounted: true,
            drift: Math.abs(offsetAfter - offsetBefore + appliedDelta),
          }
        },
        { delta: deltaY, primaryId: tallPrimaryId },
      )
      expect(check.mounted).toBe(true)
      expect(check.drift).toBeLessThan(10)
    }
    expect(await page.getByTestId('bot-scroll-bottom').isVisible()).toBe(true)

    const finalChecks = await page.evaluate(() => {
      const vlist = document.querySelector<HTMLElement>('[data-testid="bot-transcript-list"]')
      const vlistStyleProps = vlist ? Array.from(vlist.style) : []
      return {
        cspViolations: (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        renderedCount: document.querySelectorAll('[data-testid="bot-transcript"] [data-message-id]').length,
        nonVlistInlineStyles: document.querySelector('.rw-main')?.querySelectorAll(':not(.og-vlist)[style]').length ?? 0,
        docRootSpacerTop: document.documentElement.style.getPropertyValue('--og-vlist-rw-top'),
        docRootSpacerBottom: document.documentElement.style.getPropertyValue('--og-vlist-rw-bottom'),
        vlistNonSpacerStyleProps: vlistStyleProps.filter((prop) => !prop.startsWith('--og-vlist-rw-')),
      }
    })
    expect(finalChecks.cspViolations).toEqual([])
    expect(consoleCspErrors).toEqual([])
    expect(finalChecks.overflowX).toBe(false)
    expect(finalChecks.renderedCount).toBeLessThan(60)
    expect(finalChecks.nonVlistInlineStyles).toBe(0)
    expect(finalChecks.docRootSpacerTop).toBe('')
    expect(finalChecks.docRootSpacerBottom).toBe('')
    expect(finalChecks.vlistNonSpacerStyleProps).toEqual([])
  })

  test('scopes virtualizer spacers to .og-vlist, isolates .rw-controls-bar above clipped transcript layers, and prevents scroll glitching when Show tool calls activates virtualization (issue #177)', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-tool-virt-177-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

    const dbPath = path.join(dataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    let latestMsgId = ''
    try {
      seed.insertBot({
        id: 'bot-rw-tool-virt-177',
        name: 'Tool Calls Virt Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Tests virtualization activation when Show tool calls pushes visible count past 32.',
        model: { provider: MODEL.provider, id: MODEL.id },
        reasoningEffort: null,
        settings: { ...defaultBotSettings(), showThinkingAndTools: false },
        piSessionFile: null,
        greeted: true,
        lastMessage: 'Final summary after tool runs.',
        lastMessageAt: 1_700_000_200_000,
        unread: 0,
      })

      // 18 user/assistant messages (<= 32 threshold when tool calls are hidden) +
      // 36 tool calls (54 visible items > 32 threshold once Show tool calls is enabled).
      let ts = 1_700_000_001_000
      for (let turn = 1; turn <= 9; turn++) {
        seed.insertMessage(
          'bot-rw-tool-virt-177',
          { kind: 'user', text: `Run inspection batch #${turn} across the workspace.`, at: ts++ },
          ts,
        )
        for (let t = 1; t <= 4; t++) {
          const toolIdx = (turn - 1) * 4 + t
          seed.insertMessage(
            'bot-rw-tool-virt-177',
            {
              kind: 'tool',
              id: `tool-177-${toolIdx}`,
              name: t % 2 === 0 ? 'bash' : 'read',
              summary: `step-${toolIdx}: inspect module-${turn}-${t}.ts`,
              status: 'done',
              output: `Checked module-${turn}-${t}.ts\nLine 1: OK\nLine 2: OK\nLine 3: verified invariants`,
              at: ts++,
            },
            ts,
          )
        }
        const assistantId = seed.insertMessage(
          'bot-rw-tool-virt-177',
          {
            kind: 'assistant',
            text:
              turn === 9
                ? 'Final summary after tool runs.'
                : `### Batch #${turn} complete\n\nAll 4 tool checks for batch #${turn} succeeded.\n\n- Verified layout isolation\n- Verified spacer scoping\n- Verified momentum scroll stability`,
            thinking: '',
            streaming: false,
            at: ts++,
          },
          ts,
        )
        latestMsgId = String(assistantId)
      }
    } finally {
      seed.close()
    }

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

    const webkitExecutable = process.env.REMOTE_WEB_E2E_WEBKIT_EXECUTABLE?.trim()
    browser = webkitExecutable
      ? await webkit.launch({ headless: true, executablePath: webkitExecutable })
      : await chromium.launch({ headless: true })
    const context = await browser.newContext(
      webkitExecutable
        ? {
            viewport: { width: 390, height: 844 },
            hasTouch: true,
            isMobile: true,
            userAgent:
              'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
          }
        : { viewport: { width: 390, height: 844 } },
    )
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

    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()
    await page.getByTestId('bot-row').filter({ hasText: 'Tool Calls Virt Bot' }).click()

    const transcript = page.getByTestId('bot-transcript')
    await transcript.locator(`[data-message-id="${latestMsgId}"]`).waitFor({ state: 'visible' })

    // 1. Verify clip & stacking isolation boundaries and absence of deprecated -webkit-overflow-scrolling: touch.
    const cssBoundaries = await page.evaluate(() => {
      const controlsBar = document.querySelector<HTMLElement>('.rw-controls-bar')
      const chatBody = document.querySelector<HTMLElement>('.rw-chat__body')
      const transcriptWrap = document.querySelector<HTMLElement>('.rw-transcript-wrap')
      const scroller = document.querySelector<HTMLElement>('.rw-transcript')
      const vlist = document.querySelector<HTMLElement>('[data-testid="bot-transcript-list"]')
      if (!controlsBar || !chatBody || !transcriptWrap || !scroller || !vlist) {
        return null
      }
      const controlsStyle = getComputedStyle(controlsBar)
      const bodyStyle = getComputedStyle(chatBody)
      const wrapStyle = getComputedStyle(transcriptWrap)
      const scrollerStyle = getComputedStyle(scroller)

      let transcriptHasLegacyTouchScroll = false
      for (const sheet of Array.from(document.styleSheets)) {
        let rules: CSSRuleList | null = null
        try {
          rules = sheet.cssRules
        } catch {
          continue
        }
        for (const rule of Array.from(rules)) {
          if (
            rule instanceof CSSStyleRule &&
            rule.selectorText === '.rw-transcript' &&
            /-webkit-overflow-scrolling\s*:\s*touch/i.test(rule.cssText)
          ) {
            transcriptHasLegacyTouchScroll = true
          }
        }
      }

      return {
        controlsPosition: controlsStyle.position,
        controlsZIndex: Number(controlsStyle.zIndex),
        controlsIsolation: controlsStyle.isolation,
        bodyPosition: bodyStyle.position,
        bodyZIndex: Number(bodyStyle.zIndex),
        bodyOverflowX: bodyStyle.overflowX,
        bodyOverflowY: bodyStyle.overflowY,
        bodyContain: bodyStyle.contain,
        wrapPosition: wrapStyle.position,
        wrapOverflowX: wrapStyle.overflowX,
        wrapOverflowY: wrapStyle.overflowY,
        wrapContain: wrapStyle.contain,
        scrollerLegacyTouchComputed: scrollerStyle.getPropertyValue('-webkit-overflow-scrolling').trim(),
        transcriptHasLegacyTouchScroll,
        loadedCountBefore: scroller.getAttribute('data-loaded-count'),
        vlistHasStyleAttrBefore: vlist.hasAttribute('style'),
        docRootTopBefore: document.documentElement.style.getPropertyValue('--og-vlist-rw-top'),
        docRootBottomBefore: document.documentElement.style.getPropertyValue('--og-vlist-rw-bottom'),
      }
    })
    expect(cssBoundaries).not.toBeNull()
    expect(cssBoundaries!.controlsPosition).toBe('relative')
    expect(cssBoundaries!.controlsZIndex).toBeGreaterThan(cssBoundaries!.bodyZIndex)
    expect(cssBoundaries!.controlsIsolation).toBe('isolate')
    expect(cssBoundaries!.bodyPosition).toBe('relative')
    expect(cssBoundaries!.bodyZIndex).toBe(0)
    expect(cssBoundaries!.bodyOverflowX).toBe('hidden')
    expect(cssBoundaries!.bodyOverflowY).toBe('hidden')
    expect(cssBoundaries!.bodyContain).toContain('paint')
    expect(cssBoundaries!.wrapPosition).toBe('relative')
    expect(cssBoundaries!.wrapOverflowX).toBe('hidden')
    expect(cssBoundaries!.wrapOverflowY).toBe('hidden')
    expect(cssBoundaries!.wrapContain).toContain('paint')
    expect(cssBoundaries!.scrollerLegacyTouchComputed).not.toBe('touch')
    expect(cssBoundaries!.transcriptHasLegacyTouchScroll).toBe(false)
    expect(cssBoundaries!.loadedCountBefore).toBe('18')
    expect(cssBoundaries!.vlistHasStyleAttrBefore).toBe(false)
    expect(cssBoundaries!.docRootTopBefore).toBe('')
    expect(cssBoundaries!.docRootBottomBefore).toBe('')

    // Observe documentElement style attribute mutations — virtualized scrolling must NEVER mutate <html>!
    await page.evaluate(() => {
      ;(window as unknown as { __docRootStyleMutations: number }).__docRootStyleMutations = 0
      const mo = new MutationObserver((records) => {
        for (const rec of records) {
          if (rec.type === 'attributes' && rec.attributeName === 'style') {
            ;(window as unknown as { __docRootStyleMutations: number }).__docRootStyleMutations++
          }
        }
      })
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })
      ;(window as unknown as { __docRootObserver?: MutationObserver }).__docRootObserver = mo
    })

    // 2. Toggle Show thinking & tool calls ON -> visible items rise from 18 to 54 (> 32), activating virtualization!
    await page.getByTestId('bot-menu').click()
    await page.getByTestId('bot-toggle-traces').click()
    await expect.poll(() => transcript.getAttribute('data-loaded-count')).toBe('54')

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const vlist = document.querySelector<HTMLElement>('[data-testid="bot-transcript-list"]')
          return Number.parseInt(vlist?.style.getPropertyValue('--og-vlist-rw-top') || '0', 10)
        }),
      )
      .toBeGreaterThan(0)

    const afterToggle = await page.evaluate(() => {
      const vlist = document.querySelector<HTMLElement>('[data-testid="bot-transcript-list"]')
      const topSpacer = vlist?.querySelector<HTMLElement>('.og-vlist__spacer--top')
      return {
        renderedCount: Number.parseInt(vlist?.getAttribute('data-rendered-count') || '0', 10),
        vlistTopVar: Number.parseInt(vlist?.style.getPropertyValue('--og-vlist-rw-top') || '0', 10),
        topSpacerComputedHeight: topSpacer ? Math.round(topSpacer.getBoundingClientRect().height) : 0,
        docRootTopVar: document.documentElement.style.getPropertyValue('--og-vlist-rw-top'),
        docRootBottomVar: document.documentElement.style.getPropertyValue('--og-vlist-rw-bottom'),
      }
    })
    expect(afterToggle.renderedCount).toBeLessThan(54)
    expect(afterToggle.vlistTopVar).toBeGreaterThan(0)
    expect(afterToggle.topSpacerComputedHeight).toBe(afterToggle.vlistTopVar)
    expect(afterToggle.docRootTopVar).toBe('')
    expect(afterToggle.docRootBottomVar).toBe('')

    // 3. Scroll upward and downward across tool-call ranges:
    //    - .rw-controls-bar stays continuously visible, unmoved, and hit-testable (never overpainted)
    //    - no pre-commit top-spacer jump or post-paint snap on upward or downward range transitions
    //    - zero document.documentElement style mutations
    const controlsRectBefore = await page.evaluate(() => {
      const rect = document.querySelector<HTMLElement>('.rw-controls-bar')!.getBoundingClientRect()
      return { top: Math.round(rect.top), bottom: Math.round(rect.bottom), height: Math.round(rect.height) }
    })

    // Upward scroll steps across the full transcript, then downward scroll steps back toward the bottom
    // (downward steps exercise outgoing top-row unmounts & atomic top-spacer growth in useLayoutEffect).
    const scrollDirections = [-220, -220, -220, -220, -220, -220, -220, -220, 240, 240, 240, 240, 240, 240]
    let rangeTransitionCount = 0
    for (const deltaY of scrollDirections) {
      const stepCheck = await transcript.evaluate(async (el, delta) => {
        const scrollerRect = el.getBoundingClientRect()
        const rows = Array.from(el.querySelectorAll<HTMLElement>('.og-vlist__item[data-vlist-key]'))
        let anchorEl: HTMLElement | null = null
        for (const row of rows) {
          const rect = row.getBoundingClientRect()
          if (rect.bottom > scrollerRect.top + 4 && rect.top < scrollerRect.bottom - 4) {
            anchorEl = row
            break
          }
        }
        const anchorKey = anchorEl?.dataset.vlistKey ?? null
        const offsetBefore = anchorEl ? anchorEl.getBoundingClientRect().top - scrollerRect.top : null
        const vlist = el.querySelector<HTMLElement>('[data-testid="bot-transcript-list"]')
        const topVarBefore = vlist?.style.getPropertyValue('--og-vlist-rw-top') ?? ''
        const beforeTop = el.scrollTop
        const targetTop = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, beforeTop + delta))
        const appliedDelta = targetTop - beforeTop
        if (Math.abs(appliedDelta) < 1) {
          return { skipped: true } as const
        }

        el.scrollTop = targetTop
        const offsetFrame1 = await new Promise<number | null>((resolve) =>
          requestAnimationFrame(() => {
            const a = anchorKey
              ? el.querySelector<HTMLElement>(`.og-vlist__item[data-vlist-key="${CSS.escape(anchorKey)}"]`)
              : null
            resolve(a ? a.getBoundingClientRect().top - el.getBoundingClientRect().top : null)
          }),
        )
        const offsetFrame2 = await new Promise<number | null>((resolve) =>
          requestAnimationFrame(() => {
            const a = anchorKey
              ? el.querySelector<HTMLElement>(`.og-vlist__item[data-vlist-key="${CSS.escape(anchorKey)}"]`)
              : null
            resolve(a ? a.getBoundingClientRect().top - el.getBoundingClientRect().top : null)
          }),
        )

        const controlsBar = document.querySelector<HTMLElement>('.rw-controls-bar')!
        const barRect = controlsBar.getBoundingClientRect()
        const hitEl = document.elementFromPoint(barRect.left + barRect.width / 2, barRect.top + barRect.height / 2)
        const controlsHit = hitEl !== null && controlsBar.contains(hitEl)
        const topVarAfter = vlist?.style.getPropertyValue('--og-vlist-rw-top') ?? ''

        return {
          skipped: false,
          controlsHit,
          barTop: Math.round(barRect.top),
          barHeight: Math.round(barRect.height),
          rangeChanged: topVarAfter !== topVarBefore,
          frame1Drift:
            offsetBefore !== null && offsetFrame1 !== null
              ? Math.abs(offsetFrame1 - offsetBefore + appliedDelta)
              : Number.POSITIVE_INFINITY,
          frame2Drift:
            offsetBefore !== null && offsetFrame2 !== null
              ? Math.abs(offsetFrame2 - offsetBefore + appliedDelta)
              : Number.POSITIVE_INFINITY,
          frameSnap:
            offsetFrame1 !== null && offsetFrame2 !== null
              ? Math.abs(offsetFrame2 - offsetFrame1)
              : Number.POSITIVE_INFINITY,
        } as const
      }, deltaY)

      if (stepCheck.skipped) continue
      expect(stepCheck.controlsHit).toBe(true)
      expect(stepCheck.barTop).toBe(controlsRectBefore.top)
      expect(stepCheck.barHeight).toBe(controlsRectBefore.height)
      expect(stepCheck.frame1Drift).toBeLessThan(20)
      expect(stepCheck.frame2Drift).toBeLessThan(20)
      expect(stepCheck.frameSnap).toBeLessThan(5)
      if (stepCheck.rangeChanged) rangeTransitionCount++
    }
    expect(rangeTransitionCount).toBeGreaterThan(0)

    // 4. Return from a sub-view (Attachments -> Back): newly mounted .og-vlist must reapply scoped spacers cleanly.
    await page.getByTestId('bot-menu').click()
    await page.getByTestId('bot-menu-attachments').click()
    await page.getByTestId('bot-attachments-back').click()
    await transcript.waitFor({ state: 'visible' })
    await expect
      .poll(() =>
        page.evaluate(() => {
          const vlist = document.querySelector<HTMLElement>('[data-testid="bot-transcript-list"]')
          const topPx = Number.parseInt(vlist?.style.getPropertyValue('--og-vlist-rw-top') || '0', 10)
          const bottomPx = Number.parseInt(vlist?.style.getPropertyValue('--og-vlist-rw-bottom') || '0', 10)
          return topPx + bottomPx
        }),
      )
      .toBeGreaterThan(0)

    // 5. Final assertions: zero <html> style mutations, zero non-vlist inline styles, zero CSP violations.
    const finalChecks = await page.evaluate(() => {
      ;(window as unknown as { __docRootObserver?: MutationObserver }).__docRootObserver?.disconnect()
      const vlist = document.querySelector<HTMLElement>('[data-testid="bot-transcript-list"]')
      const vlistStyleProps = vlist ? Array.from(vlist.style) : []
      return {
        docRootStyleMutations:
          (window as unknown as { __docRootStyleMutations?: number }).__docRootStyleMutations ?? -1,
        docRootSpacerTop: document.documentElement.style.getPropertyValue('--og-vlist-rw-top'),
        docRootSpacerBottom: document.documentElement.style.getPropertyValue('--og-vlist-rw-bottom'),
        vlistNonSpacerStyleProps: vlistStyleProps.filter((prop) => !prop.startsWith('--og-vlist-rw-')),
        nonVlistInlineStyles: document.querySelector('.rw-main')?.querySelectorAll(':not(.og-vlist)[style]').length ?? 0,
        cspViolations: (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      }
    })
    expect(finalChecks.docRootStyleMutations).toBe(0)
    expect(finalChecks.docRootSpacerTop).toBe('')
    expect(finalChecks.docRootSpacerBottom).toBe('')
    expect(finalChecks.vlistNonSpacerStyleProps).toEqual([])
    expect(finalChecks.nonVlistInlineStyles).toBe(0)
    expect(finalChecks.cspViolations).toEqual([])
    expect(consoleCspErrors).toEqual([])
    expect(finalChecks.overflowX).toBe(false)
  })
})
