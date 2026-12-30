import { existsSync, promises as fs, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { webkit, type Browser, type BrowserContext, type Page } from 'playwright-core'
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
import { defaultBotSettings } from '../src/shared/bots'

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

const IOS_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'

/**
 * Resolve an explicit real Playwright WebKit executable path.
 * Never falls back to Chromium.
 */
function resolveRealWebKitExecutable(): string {
  const envPath = process.env.REMOTE_WEB_E2E_WEBKIT_EXECUTABLE?.trim()
  if (envPath) {
    if (!existsSync(envPath)) {
      throw new Error(`REMOTE_WEB_E2E_WEBKIT_EXECUTABLE does not exist: ${envPath}`)
    }
    return envPath
  }

  const defaultPath = webkit.executablePath()
  if (defaultPath && existsSync(defaultPath)) {
    return defaultPath
  }

  const cacheDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH?.trim(),
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ].filter((dir): dir is string => Boolean(dir))

  for (const cacheDir of cacheDirs) {
    if (!existsSync(cacheDir)) continue
    const webkitDirs = readdirSync(cacheDir)
      .filter((entry) => /^webkit-\d+$/.test(entry))
      .sort((a, b) => {
        const revA = Number.parseInt(a.slice('webkit-'.length), 10)
        const revB = Number.parseInt(b.slice('webkit-'.length), 10)
        return revB - revA
      })
    for (const dir of webkitDirs) {
      const candidate = path.join(cacheDir, dir, 'pw_run.sh')
      if (existsSync(candidate)) return candidate
    }
  }

  throw new Error(
    'Real Playwright WebKit executable not found. Set REMOTE_WEB_E2E_WEBKIT_EXECUTABLE or install Playwright WebKit.',
  )
}

async function launchMobileSafariContext(viewport = { width: 390, height: 844 }): Promise<{
  context: BrowserContext
  page: Page
  consoleCspErrors: string[]
}> {
  const executablePath = resolveRealWebKitExecutable()
  browser = await webkit.launch({ headless: true, executablePath })
  const context = await browser.newContext({
    viewport,
    hasTouch: true,
    isMobile: true,
    userAgent: IOS_SAFARI_UA,
  })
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

  // Confirm we are genuinely running WebKit, never Chromium.
  const isRealWebKit = await page.evaluate(
    () => !('chrome' in window) && /AppleWebKit/i.test(navigator.userAgent),
  )
  expect(isRealWebKit).toBe(true)

  return { context, page, consoleCspErrors }
}

interface ScriptedTurn {
  run: (emit: (event: AgentChatSessionEvent) => void, message: string) => Promise<void>
}

function createScriptedStreamBackend(turns: readonly ScriptedTurn[]): {
  backend: AiBackend
  emitExternal: (event: AgentChatSessionEvent) => void
  waitForSession: () => Promise<void>
} {
  let turnIdx = 0
  let emitLive: ((event: AgentChatSessionEvent) => void) | null = null
  let sessionReadyResolve!: () => void
  const sessionReady = new Promise<void>((resolve) => {
    sessionReadyResolve = resolve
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
      emitLive = emit
      sessionReadyResolve()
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
          const scripted = turns[turnIdx]
          turnIdx++
          if (scripted) {
            await scripted.run(emit, message)
          } else {
            emit({ type: 'text', delta: `Default reply: ${message}` })
            emit({ type: 'message_end' })
          }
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
    emitExternal: (event) => emitLive?.(event),
    waitForSession: () => sessionReady,
  }
}

async function waitFrames(page: Page, count = 3): Promise<void> {
  await page.evaluate(
    (n) =>
      new Promise<void>((resolve) => {
        let remaining = n
        const step = () => {
          remaining--
          if (remaining <= 0) resolve()
          else requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      }),
    count,
  )
}

async function readTranscriptScrollMetrics(page: Page) {
  return page.getByTestId('bot-transcript').evaluate((el) => {
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
    const clampedTop = Math.max(0, Math.min(el.scrollTop, maxScroll))
    return {
      scrollTop: el.scrollTop,
      clampedTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      maxScroll,
      distanceFromBottom: maxScroll - clampedTop,
      pinnedAttr: el.getAttribute('data-pinned'),
      scrollBottomBtnVisible: document.querySelector('[data-testid="bot-scroll-bottom"]') !== null,
    }
  })
}

describe('Remote Web iOS Safari / WebKit bottom-anchor auto-scroll E2E (issue #220)', () => {
  test('stays anchored to bottom when a long streaming reply collapses via CollapsibleMessageBody and follow-up messages arrive (real WebKit)', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-wk-collapse-220-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

    const dbPath = path.join(dataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    let initialLatestId = ''
    try {
      seed.insertBot({
        id: 'bot-wk-collapse',
        name: 'Collapse Anchor Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Tests bottom pinning through long streaming reply collapse.',
        model: { provider: MODEL.provider, id: MODEL.id },
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: true,
        lastMessage: 'Seeded assistant #20',
        lastMessageAt: 1_700_000_020_000,
        unread: 0,
      })
      for (let i = 1; i <= 20; i++) {
        const at = 1_700_000_000_000 + i * 1000
        const id = seed.insertMessage(
          'bot-wk-collapse',
          i % 2 === 1
            ? { kind: 'user', text: `Seeded user #${i}`, at }
            : { kind: 'assistant', text: `Seeded assistant #${i}`, thinking: '', streaming: false, at },
          at,
        )
        initialLatestId = String(id)
      }
    } finally {
      seed.close()
    }

    let releaseFirstStream!: () => void
    const firstStreamGate = new Promise<void>((resolve) => {
      releaseFirstStream = resolve
    })
    let firstStreamStartedResolve!: () => void
    const firstStreamStarted = new Promise<void>((resolve) => {
      firstStreamStartedResolve = resolve
    })

    const longReplyLines = Array.from(
      { length: 48 },
      (_, idx) => `Line ${idx + 1}: Long streamed diagnostic output verifying collapse anchoring on iOS Safari.`,
    ).join('\n')

    const scripted = createScriptedStreamBackend([
      {
        async run(emit) {
          emit({ type: 'text', delta: `${longReplyLines.slice(0, 900)}\n` })
          firstStreamStartedResolve()
          await firstStreamGate
          emit({ type: 'text', delta: `${longReplyLines.slice(900)}\nCOLLAPSE_TURN_END` })
          emit({ type: 'message_end' })
        },
      },
      {
        async run(emit) {
          emit({
            type: 'text',
            delta: 'FOLLOWUP_AFTER_COLLAPSE_MARKER — this follow-up reply must stay visible at the bottom!',
          })
          emit({ type: 'message_end' })
        },
      },
    ])

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })
    const bots = createBotsApi({ backend: scripted.backend, dataDir: () => dataDir, queues, eventBus })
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
    const { page, consoleCspErrors } = await launchMobileSafariContext()

    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()
    await page.getByTestId('bot-row').filter({ hasText: 'Collapse Anchor Bot' }).click()

    const transcript = page.getByTestId('bot-transcript')
    await transcript.locator(`[data-message-id="${initialLatestId}"]`).waitFor({ state: 'visible' })
    await expect.poll(async () => (await readTranscriptScrollMetrics(page)).distanceFromBottom).toBeLessThanOrEqual(4)

    // Send turn 1 -> streams a very long (>40 line) unclamped reply while pinned.
    await page.getByTestId('bot-input').fill('Generate a long streaming reply')
    await page.getByTestId('bot-send').click()
    await firstStreamStarted

    await transcript.getByTestId('markdown-streaming').waitFor({ state: 'visible' })
    await expect.poll(async () => (await readTranscriptScrollMetrics(page)).distanceFromBottom).toBeLessThanOrEqual(4)
    expect(await page.getByTestId('bot-scroll-bottom').count()).toBe(0)

    // Finish turn 1 -> CollapsibleMessageBody collapses it to 15 lines and activity row unmounts!
    // Immediately queue/send turn 2 right as turn 1 completes to stress the shrink -> regrow race.
    releaseFirstStream()

    const collapseToggle = transcript.getByTestId('bot-message-collapse-toggle').last()
    await collapseToggle.waitFor({ state: 'visible' })
    await waitFrames(page, 4)

    // Must STILL be pinned at the bottom after collapsing!
    const metricsAfterCollapse = await readTranscriptScrollMetrics(page)
    expect(metricsAfterCollapse.distanceFromBottom).toBeLessThanOrEqual(4)
    expect(metricsAfterCollapse.scrollBottomBtnVisible).toBe(false)
    expect(metricsAfterCollapse.pinnedAttr).toBe('true')

    // Send follow-up message immediately -> must remain pinned and keep follow-up reply visible at bottom!
    await page.getByTestId('bot-input').fill('Follow-up after collapse')
    await page.getByTestId('bot-send').click()

    const followUpBubble = transcript
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'FOLLOWUP_AFTER_COLLAPSE_MARKER' })
    await followUpBubble.waitFor({ state: 'visible' })
    await waitFrames(page, 4)

    const metricsAfterFollowUp = await readTranscriptScrollMetrics(page)
    expect(metricsAfterFollowUp.distanceFromBottom).toBeLessThanOrEqual(4)
    expect(metricsAfterFollowUp.scrollBottomBtnVisible).toBe(false)
    expect(metricsAfterFollowUp.pinnedAttr).toBe('true')

    // Verify follow-up bubble is actually inside the visible transcript viewport!
    const followUpVisibleInViewport = await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-testid="bot-transcript"]')
      const bubbles = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="bot-message-assistant"]'))
      const target = bubbles.find((b) => b.textContent?.includes('FOLLOWUP_AFTER_COLLAPSE_MARKER'))
      if (!scroller || !target) return false
      const sRect = scroller.getBoundingClientRect()
      const tRect = target.getBoundingClientRect()
      return tRect.top >= sRect.top - 2 && tRect.bottom <= sRect.bottom + 4
    })
    expect(followUpVisibleInViewport).toBe(true)

    const cspViolations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    )
    expect(cspViolations).toEqual([])
    expect(consoleCspErrors).toEqual([])
  })

  test('ignores iOS rubber-band bottom overshoot bounce-back and follows subsequent appends while pinned (real WebKit)', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-wk-bounce-220-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

    const dbPath = path.join(dataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    let latestId = ''
    try {
      seed.insertBot({
        id: 'bot-wk-bounce',
        name: 'Rubber Band Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Tests rubber-band overshoot resilience.',
        model: { provider: MODEL.provider, id: MODEL.id },
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: true,
        lastMessage: 'Assistant #24',
        lastMessageAt: 1_700_000_024_000,
        unread: 0,
      })
      for (let i = 1; i <= 24; i++) {
        const at = 1_700_000_000_000 + i * 1000
        const id = seed.insertMessage(
          'bot-wk-bounce',
          i % 2 === 1
            ? { kind: 'user', text: `User turn #${i}`, at }
            : { kind: 'assistant', text: `Assistant turn #${i} with extra lines.\nSecond line.`, thinking: '', streaming: false, at },
          at,
        )
        latestId = String(id)
      }
    } finally {
      seed.close()
    }

    const scripted = createScriptedStreamBackend([
      {
        async run(emit) {
          emit({ type: 'text', delta: 'POST_BOUNCE_REPLY_MARKER — anchored at bottom after rubber-band!' })
          emit({ type: 'message_end' })
        },
      },
    ])

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })
    const bots = createBotsApi({ backend: scripted.backend, dataDir: () => dataDir, queues, eventBus })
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
    const { page, consoleCspErrors } = await launchMobileSafariContext()

    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()
    await page.getByTestId('bot-row').filter({ hasText: 'Rubber Band Bot' }).click()

    const transcript = page.getByTestId('bot-transcript')
    await transcript.locator(`[data-message-id="${latestId}"]`).waitFor({ state: 'visible' })
    await expect.poll(async () => (await readTranscriptScrollMetrics(page)).distanceFromBottom).toBeLessThanOrEqual(4)

    // Verify overscroll-behavior-y is set to contain on the transcript scroller.
    const overscrollY = await transcript.evaluate((el) => getComputedStyle(el).overscrollBehaviorY)
    expect(overscrollY).toBe('contain')

    // Simulate iOS Safari bottom elastic overshoot + spring-back while content height grows:
    // 1. User drags finger UP at bottom (downward scroll intent -> overscroll past maxScroll)
    // 2. Scroll event fires with overscrolled scrollTop (> maxScroll)
    // 3. Content grows slightly, then UIScrollView springs back (scrollTop decreases by 18px)
    await transcript.evaluate((el) => {
      const realDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!
      const baseMax = Math.max(0, el.scrollHeight - el.clientHeight)
      let syntheticScrollTop: number | null = baseMax + 44
      Object.defineProperty(el, 'scrollTop', {
        configurable: true,
        get() {
          return syntheticScrollTop !== null ? syntheticScrollTop : realDesc.get!.call(this)
        },
        set(v: number) {
          syntheticScrollTop = null
          realDesc.set!.call(this, v)
        },
      })
      el.dispatchEvent(new Event('scroll'))
      // Simulate spring-back slightly below new bottom while a new block is appended
      syntheticScrollTop = Math.max(0, baseMax - 18)
      el.dispatchEvent(new Event('scroll'))
      delete (el as unknown as Record<string, unknown>).scrollTop
    })

    await waitFrames(page, 4)

    // Must NOT have unpinned on rubber-band bounce-back!
    const afterBounce = await readTranscriptScrollMetrics(page)
    expect(afterBounce.scrollBottomBtnVisible).toBe(false)
    expect(afterBounce.distanceFromBottom).toBeLessThanOrEqual(4)

    // Appending a new message must still auto-scroll to the bottom!
    await page.getByTestId('bot-input').fill('Message right after rubber-band')
    await page.getByTestId('bot-send').click()

    await transcript
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'POST_BOUNCE_REPLY_MARKER' })
      .waitFor({ state: 'visible' })
    await waitFrames(page, 4)

    const afterAppend = await readTranscriptScrollMetrics(page)
    expect(afterAppend.distanceFromBottom).toBeLessThanOrEqual(4)
    expect(afterAppend.scrollBottomBtnVisible).toBe(false)

    const cspViolations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    )
    expect(cspViolations).toEqual([])
    expect(consoleCspErrors).toEqual([])
  })

  test('re-anchors bottom when clientHeight shrinks/grows (keyboard/100dvh/composer) on both small (<=32) and virtualized (>32) transcripts (real WebKit)', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-wk-resize-220-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

    const dbPath = path.join(dataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    let smallLatestId = ''
    let largeLatestId = ''
    try {
      seed.insertBot({
        id: 'bot-wk-small',
        name: 'Small Resize Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Small non-virtualized transcript (<= 32 items).',
        model: { provider: MODEL.provider, id: MODEL.id },
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: true,
        lastMessage: 'Small assistant #18',
        lastMessageAt: 1_700_000_018_000,
        unread: 0,
      })
      for (let i = 1; i <= 18; i++) {
        const at = 1_700_000_000_000 + i * 1000
        const id = seed.insertMessage(
          'bot-wk-small',
          i % 2 === 1
            ? { kind: 'user', text: `Small user #${i}`, at }
            : { kind: 'assistant', text: `Small assistant #${i}\nDetail line ${i}`, thinking: '', streaming: false, at },
          at,
        )
        smallLatestId = String(id)
      }

      seed.insertBot({
        id: 'bot-wk-large',
        name: 'Large Resize Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Virtualized transcript (> 32 items).',
        model: { provider: MODEL.provider, id: MODEL.id },
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: true,
        lastMessage: 'Large assistant #64',
        lastMessageAt: 1_700_000_064_000,
        unread: 0,
      })
      for (let i = 1; i <= 64; i++) {
        const at = 1_700_000_000_000 + i * 1000
        const id = seed.insertMessage(
          'bot-wk-large',
          i % 2 === 1
            ? { kind: 'user', text: `Large user #${i}`, at }
            : { kind: 'assistant', text: `Large assistant #${i}\nDetail line ${i}`, thinking: '', streaming: false, at },
          at,
        )
        largeLatestId = String(id)
      }
    } finally {
      seed.close()
    }

    const scripted = createScriptedStreamBackend([])
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })
    const bots = createBotsApi({ backend: scripted.backend, dataDir: () => dataDir, queues, eventBus })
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
    const { page, consoleCspErrors } = await launchMobileSafariContext()

    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()

    const transcript = page.getByTestId('bot-transcript')

    // 1. Small (<= 32 items, unchanged virtual range): open keyboard (shrink --rw-viewport-height),
    //    grow composer height, then close keyboard (grow --rw-viewport-height).
    await page.getByTestId('bot-row').filter({ hasText: 'Small Resize Bot' }).click()
    await transcript.locator(`[data-message-id="${smallLatestId}"]`).waitFor({ state: 'visible' })
    await expect.poll(async () => (await readTranscriptScrollMetrics(page)).distanceFromBottom).toBeLessThanOrEqual(4)

    const smallBefore = await readTranscriptScrollMetrics(page)
    // Simulate iOS keyboard opening via --rw-viewport-height shrink (844 -> 520px).
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--rw-viewport-height', '520px')
      document.documentElement.setAttribute('data-keyboard-open', 'true')
    })
    await expect
      .poll(async () => (await readTranscriptScrollMetrics(page)).clientHeight)
      .toBeLessThan(smallBefore.clientHeight - 200)
    await expect
      .poll(async () => (await readTranscriptScrollMetrics(page)).distanceFromBottom)
      .toBeLessThanOrEqual(4)
    expect((await readTranscriptScrollMetrics(page)).scrollBottomBtnVisible).toBe(false)

    // Simulate multi-line composer growth while keyboard is open.
    await page.getByTestId('bot-input').fill('Line 1\nLine 2\nLine 3\nLine 4')
    await waitFrames(page, 4)
    expect((await readTranscriptScrollMetrics(page)).distanceFromBottom).toBeLessThanOrEqual(4)
    expect((await readTranscriptScrollMetrics(page)).scrollBottomBtnVisible).toBe(false)

    // Close keyboard (restore viewport height -> clientHeight grows, maxScroll shrinks -> clamp must NOT unpin!).
    await page.evaluate(() => {
      document.documentElement.style.removeProperty('--rw-viewport-height')
      document.documentElement.removeAttribute('data-keyboard-open')
    })
    await waitFrames(page, 4)
    expect((await readTranscriptScrollMetrics(page)).distanceFromBottom).toBeLessThanOrEqual(4)
    expect((await readTranscriptScrollMetrics(page)).scrollBottomBtnVisible).toBe(false)

    // 2. Large (> 32 items, virtualized): repeat viewport shrink & restore!
    await page.getByLabel('Back to bots').click()
    await page.getByTestId('bot-row').filter({ hasText: 'Large Resize Bot' }).click()
    await transcript.locator(`[data-message-id="${largeLatestId}"]`).waitFor({ state: 'visible' })
    await expect.poll(async () => (await readTranscriptScrollMetrics(page)).distanceFromBottom).toBeLessThanOrEqual(4)

    const largeBefore = await readTranscriptScrollMetrics(page)
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--rw-viewport-height', '500px')
      document.documentElement.setAttribute('data-keyboard-open', 'true')
    })
    await expect
      .poll(async () => (await readTranscriptScrollMetrics(page)).clientHeight)
      .toBeLessThan(largeBefore.clientHeight - 200)
    await expect
      .poll(async () => (await readTranscriptScrollMetrics(page)).distanceFromBottom)
      .toBeLessThanOrEqual(4)
    expect((await readTranscriptScrollMetrics(page)).scrollBottomBtnVisible).toBe(false)

    await page.evaluate(() => {
      document.documentElement.style.removeProperty('--rw-viewport-height')
      document.documentElement.removeAttribute('data-keyboard-open')
    })
    await waitFrames(page, 4)
    expect((await readTranscriptScrollMetrics(page)).distanceFromBottom).toBeLessThanOrEqual(4)
    expect((await readTranscriptScrollMetrics(page)).scrollBottomBtnVisible).toBe(false)

    const cspViolations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    )
    expect(cspViolations).toEqual([])
    expect(consoleCspErrors).toEqual([])
  })

  test('maintains bottom pinning across >32-message virtualized streaming at 100% and non-100% CSS zoom, preserves user scroll-up unpinning, and re-pins via Scroll to latest (real WebKit)', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-wk-zoom-220-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

    const dbPath = path.join(dataDir, 'bots.sqlite')
    const seed = openBotsDb(dbPath)
    let latestId = ''
    try {
      seed.insertBot({
        id: 'bot-wk-zoom',
        name: 'Zoom Virtual Bot',
        parentBotId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        about: 'Tests virtualized bottom pinning under 100% and non-100% CSS zoom.',
        model: { provider: MODEL.provider, id: MODEL.id },
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: true,
        lastMessage: 'Assistant #60',
        lastMessageAt: 1_700_000_060_000,
        unread: 0,
      })
      for (let i = 1; i <= 60; i++) {
        const at = 1_700_000_000_000 + i * 1000
        const id = seed.insertMessage(
          'bot-wk-zoom',
          i % 2 === 1
            ? { kind: 'user', text: `Zoom user #${i}`, at }
            : {
                kind: 'assistant',
                text:
                  i % 6 === 0
                    ? `### Zoom section #${i}\n\nParagraph 1 for zoom measurement stability.\n\nParagraph 2 with \`code_${i}\`.\n\nParagraph 3.`
                    : `Zoom assistant #${i}`,
                thinking: '',
                streaming: false,
                at,
              },
          at,
        )
        latestId = String(id)
      }
    } finally {
      seed.close()
    }

    let releaseTurn3Mid!: () => void
    const turn3MidGate = new Promise<void>((resolve) => {
      releaseTurn3Mid = resolve
    })
    let releaseTurn3Final!: () => void
    const turn3FinalGate = new Promise<void>((resolve) => {
      releaseTurn3Final = resolve
    })
    let turn3StartedResolve!: () => void
    const turn3Started = new Promise<void>((resolve) => {
      turn3StartedResolve = resolve
    })
    let turn3MidEmittedResolve!: () => void
    const turn3MidEmitted = new Promise<void>((resolve) => {
      turn3MidEmittedResolve = resolve
    })

    const scripted = createScriptedStreamBackend([
      {
        async run(emit) {
          for (let i = 1; i <= 8; i++) {
            emit({ type: 'text', delta: `Zoom100 chunk ${i}\n` })
            await new Promise((r) => setTimeout(r, 15))
          }
          emit({ type: 'text', delta: 'ZOOM_100_STREAM_DONE' })
          emit({ type: 'message_end' })
        },
      },
      {
        async run(emit) {
          for (let i = 1; i <= 8; i++) {
            emit({ type: 'text', delta: `Zoom130 chunk ${i} with wider text to test height scaling\n` })
            await new Promise((r) => setTimeout(r, 15))
          }
          emit({ type: 'text', delta: 'ZOOM_130_STREAM_DONE' })
          emit({ type: 'message_end' })
        },
      },
      {
        async run(emit) {
          emit({ type: 'text', delta: 'UNPIN_STREAM_PART_1\n' })
          turn3StartedResolve()
          await turn3MidGate
          for (let i = 1; i <= 8; i++) {
            emit({ type: 'text', delta: `Unpin mid-stream chunk ${i} arriving while user is scrolled up\n` })
            await new Promise((r) => setTimeout(r, 10))
          }
          emit({ type: 'text', delta: 'UNPIN_STREAM_MID_MARKER\n' })
          turn3MidEmittedResolve()
          await turn3FinalGate
          emit({
            type: 'text',
            delta: Array.from({ length: 12 }, (_, i) => `Unpin stream extra line ${i + 1}`).join('\n') + '\nUNPIN_STREAM_DONE',
          })
          emit({ type: 'message_end' })
        },
      },
    ])

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })
    const bots = createBotsApi({ backend: scripted.backend, dataDir: () => dataDir, queues, eventBus })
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
    const { page, consoleCspErrors } = await launchMobileSafariContext()

    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByTestId('remote-login-submit').click()
    await page.getByTestId('bot-row').filter({ hasText: 'Zoom Virtual Bot' }).click()

    const transcript = page.getByTestId('bot-transcript')
    await transcript.locator(`[data-message-id="${latestId}"]`).waitFor({ state: 'visible' })
    await expect.poll(async () => (await readTranscriptScrollMetrics(page)).distanceFromBottom).toBeLessThanOrEqual(4)

    // 1. Stream at 100% zoom -> stays pinned at bottom throughout and after completion.
    await page.getByTestId('bot-input').fill('Stream at 100% zoom')
    await page.getByTestId('bot-send').click()
    await transcript.getByTestId('bot-message-assistant').filter({ hasText: 'ZOOM_100_STREAM_DONE' }).waitFor({ state: 'visible' })
    await waitFrames(page, 4)
    expect((await readTranscriptScrollMetrics(page)).distanceFromBottom).toBeLessThanOrEqual(4)
    expect((await readTranscriptScrollMetrics(page)).scrollBottomBtnVisible).toBe(false)

    // 2. Increase Display Zoom to 130% via the bot overflow menu, verify zero spacer oscillation
    //    and bottom pinning during streaming at non-100% CSS zoom!
    await page.getByTestId('bot-menu').click()
    const zoomIn = page.getByTestId('remote-zoom-in')
    await zoomIn.click()
    await zoomIn.click()
    await zoomIn.click()
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.zoom)).toBe('130')
    await page.keyboard.press('Escape')
    await waitFrames(page, 4)

    // Sample top spacer height across several frames to ensure no zoom-induced spacer oscillation.
    const spacerSamples = await page.evaluate(
      () =>
        new Promise<string[]>((resolve) => {
          const samples: string[] = []
          const sample = () => {
            const vlist = document.querySelector<HTMLElement>('[data-testid="bot-transcript-list"]')
            samples.push(vlist?.style.getPropertyValue('--og-vlist-rw-top') ?? '')
            if (samples.length >= 5) resolve(samples)
            else requestAnimationFrame(sample)
          }
          requestAnimationFrame(sample)
        }),
    )
    expect(new Set(spacerSamples).size).toBe(1)

    await page.getByTestId('bot-input').fill('Stream at 130% zoom')
    await page.getByTestId('bot-send').click()
    await transcript.getByTestId('bot-message-assistant').filter({ hasText: 'ZOOM_130_STREAM_DONE' }).waitFor({ state: 'visible' })
    await waitFrames(page, 4)
    const afterZoom130 = await readTranscriptScrollMetrics(page)
    expect(afterZoom130.distanceFromBottom).toBeLessThanOrEqual(6)
    expect(afterZoom130.scrollBottomBtnVisible).toBe(false)
    expect(afterZoom130.pinnedAttr).toBe('true')

    // 3. User scroll-up during streaming must unpin and NOT yank user back to bottom;
    //    clicking "Scroll to latest" while content is still updating must reach the true bottom and re-pin!
    await page.getByTestId('bot-input').fill('Stream while user scrolls up')
    await page.getByTestId('bot-send').click()
    await turn3Started
    await transcript.getByTestId('markdown-streaming').waitFor({ state: 'visible' })

    const scrolledUpTop = await transcript.evaluate((el) => {
      const target = Math.max(0, el.scrollTop - 900)
      el.scrollTop = target
      return el.scrollTop
    })
    await page.getByTestId('bot-scroll-bottom').waitFor({ state: 'visible' })

    // Emit live streaming chunks while scrolled up and assert the viewport is NOT yanked back!
    const heightBeforeMidChunks = (await readTranscriptScrollMetrics(page)).scrollHeight
    releaseTurn3Mid()
    await turn3MidEmitted
    await expect
      .poll(async () => (await readTranscriptScrollMetrics(page)).scrollHeight)
      .toBeGreaterThan(heightBeforeMidChunks + 80)
    await waitFrames(page, 4)

    const midStreamUnpinned = await readTranscriptScrollMetrics(page)
    expect(midStreamUnpinned.scrollBottomBtnVisible).toBe(true)
    expect(midStreamUnpinned.pinnedAttr).toBe('false')
    expect(Math.abs(midStreamUnpinned.scrollTop - scrolledUpTop)).toBeLessThan(150)
    expect(midStreamUnpinned.distanceFromBottom).toBeGreaterThan(300)

    // Click "Scroll to latest" WHILE streaming is still active, then release remaining chunks!
    await page.getByTestId('bot-scroll-bottom').click()
    releaseTurn3Final()
    await transcript.getByTestId('bot-message-assistant').filter({ hasText: 'UNPIN_STREAM_DONE' }).waitFor({ state: 'visible' })
    await expect.poll(() => transcript.getByTestId('markdown-streaming').count()).toBe(0)
    await expect.poll(async () => (await readTranscriptScrollMetrics(page)).distanceFromBottom).toBeLessThanOrEqual(6)
    const finalMetrics = await readTranscriptScrollMetrics(page)
    expect(finalMetrics.scrollBottomBtnVisible).toBe(false)
    expect(finalMetrics.pinnedAttr).toBe('true')

    const cspViolations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    )
    expect(cspViolations).toEqual([])
    expect(consoleCspErrors).toEqual([])
  })
})
