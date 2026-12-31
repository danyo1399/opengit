/**
 * End-to-end tests for collapsing long bot chat message bodies to 15 visual lines
 * by default (Issue #195):
 * - Desktop Electron E2E:
 *   - Bot chat (`BotsPane`) and read-only Team participant transcript drawer (`BotTeamView`)
 *   - All 6 eligible message kinds (assistant, incoming bot-origin, outgoing direct bot,
 *     human user including wrapped single-paragraph with zero newlines, non-routine system-origin,
 *     notification card)
 *   - Short (<= 15 lines) and exact 15-line messages render unchanged with no toggle/fade
 *   - Excluded items (tool, routine trigger, notice, quote block) are never clamped
 *   - Keyboard toggle (Enter/Space), aria-expanded/aria-controls, focus-visible, hidden clipped
 *     focusables (links & code copy buttons below 15 lines not tabbable until expanded)
 *   - Copy/Pin/Quote preserve full untruncated text while collapsed
 *   - Search jump and Quote jump auto-expand collapsed messages and keep them expanded after highlight fades
 *   - Streaming assistant messages stay expanded, then collapse on completion
 *   - Explicit expansion preserved across background updates; resets on bot switch and New conversation
 * - Remote Web Playwright E2E:
 *   - Desktop (1280x800), narrow mobile (390x844), and Display Zoom (100% -> 150% -> 100%) dynamic
 *     overflow re-evaluation on wrapped prose
 *   - All 6 eligible kinds + excluded kinds, keyboard toggle, ARIA, hidden focusables, full Copy,
 *     Quote/Search jump auto-expand, streaming -> settled collapse, bot switch reset
 *   - Zero horizontal overflow, zero non-vlist inline styles, zero CSP violations
 */
import { existsSync, promises as fs, readdirSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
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
import { defaultBotSettings } from '../src/shared/bots'
import { DEFAULT_BOTS_SETTINGS } from '../src/shared/settings'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, buildDir, launchApp, openBotsWindow, releaseDataFolder, type LaunchedApp } from './harness'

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

const REMOTE_MODEL: AgentModelInfo = {
  provider: 'openai',
  id: 'gpt-4o',
  name: 'GPT-4o',
  reasoning: false,
  images: true,
}

function makeNumberedLines(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, idx) => `${prefix} line ${idx + 1}`).join('\n')
}

function makeLongMarkdownWithLinks(prefix: string, itemCount = 34): string {
  const middle = Array.from(
    { length: itemCount },
    (_, idx) => `- ${prefix} body item ${idx + 1}: verified layout line for collapse threshold`,
  ).join('\n')
  return [
    `Top link: [${prefix} Top](https://example.com/${prefix.toLowerCase()}-top)`,
    '',
    middle,
    '',
    `Bottom link: [${prefix} Bottom](https://example.com/${prefix.toLowerCase()}-bottom)`,
    '',
    '```ts',
    `export const marker = "${prefix}_BOTTOM_CODE_MARKER"`,
    '```',
    '',
    `TAIL_MARKER_${prefix}`,
  ].join('\n')
}

function makeWrappedSingleParagraph(prefix: string, repeats: number): string {
  return `${prefix}: ` + Array.from(
    { length: repeats },
    (_, i) => `segment-${i + 1} wrapping continuously across narrow and zoomed viewports without literal newlines`,
  ).join(' ')
}

function makeVeryTallMarkdown(prefix: string, lineCount = 68): string {
  return [
    `${prefix}_TOP_ANCHOR`,
    '',
    ...Array.from(
      { length: lineCount },
      (_, idx) => `- ${prefix} detail line ${idx + 1}: verifying scroll preservation on Show more and Show less`,
    ),
    '',
    `${prefix}_BOTTOM_TAIL`,
  ].join('\n')
}

function resolveOptionalWebKitExecutable(): string | null {
  const envPath = process.env.REMOTE_WEB_E2E_WEBKIT_EXECUTABLE?.trim()
  if (envPath && existsSync(envPath)) return envPath
  const defaultPath = webkit.executablePath()
  if (defaultPath && existsSync(defaultPath)) return defaultPath
  const cacheDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH?.trim(),
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ].filter((dir): dir is string => Boolean(dir))
  for (const cacheDir of cacheDirs) {
    if (!existsSync(cacheDir)) continue
    const webkitDirs = readdirSync(cacheDir)
      .filter((entry) => /^webkit-\d+$/.test(entry))
      .sort((a, b) => Number.parseInt(b.slice('webkit-'.length), 10) - Number.parseInt(a.slice('webkit-'.length), 10))
    for (const dir of webkitDirs) {
      const candidate = path.join(cacheDir, dir, 'pw_run.sh')
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

async function startControlledDesktopStreamServer(): Promise<{
  url: string
  waitForStreamStarted: () => Promise<void>
  releaseStreamFinish: () => void
  close: () => Promise<void>
}> {
  let startedResolve!: () => void
  const streamStarted = new Promise<void>((resolve) => {
    startedResolve = resolve
  })
  let releaseResolve!: () => void
  const releaseFinish = new Promise<void>((resolve) => {
    releaseResolve = resolve
  })

  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => {
      raw += String(c)
    })
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'collapse-stream' }] }))
          return
        }
        const parsed = JSON.parse(raw) as { stream?: boolean }
        const firstHalf = Array.from(
          { length: 34 },
          (_, i) => `- Desktop streamed item ${i + 1}: live streaming output`,
        ).join('\n')
        const secondHalf = Array.from(
          { length: 34 },
          (_, i) => `- Desktop streamed item ${i + 35}: settled streaming output`,
        ).join('\n')
        if (parsed.stream) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          })
          res.write(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: `${firstHalf}\n` }, finish_reason: null }] })}\n\n`,
          )
          startedResolve()
          await releaseFinish
          res.write(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `${secondHalf}\n\nDESKTOP_STREAM_FINAL_MARKER` }, finish_reason: null }] })}\n\n`,
          )
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl-collapse-stream',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: `${firstHalf}\n${secondHalf}\n\nDESKTOP_STREAM_FINAL_MARKER` },
                finish_reason: 'stop',
              },
            ],
          }),
        )
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    waitForStreamStarted: () => streamStarted,
    releaseStreamFinish: () => releaseResolve(),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function createControlledRemoteStreamBackend(): {
  backend: AiBackend
  waitForStreamStarted: () => Promise<void>
  releaseStreamFinish: () => void
} {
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
    async createChatSession(sessionOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      let streaming = false
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of [...listeners]) listener(event)
      }
      return {
        get model() {
          return REMOTE_MODEL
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
        async prepareAttachments() {
          return { images: [], text: '', shown: [] }
        },
        async prompt() {
          streaming = true
          const firstHalf = Array.from({ length: 32 }, (_, i) => `- Streamed item ${i + 1}: live delta output`).join('\n')
          emit({ type: 'text', delta: `${firstHalf}\n` })
          startedResolve()
          await releaseFinish
          const secondHalf = Array.from({ length: 14 }, (_, i) => `- Streamed item ${i + 33}: final delta output`).join('\n')
          emit({ type: 'text', delta: `${secondHalf}\n\nSTREAM_FINAL_MARKER` })
          emit({ type: 'message_end' })
          streaming = false
          emit({ type: 'settled', aborted: false })
        },
        async steer() {},
        async abort() {
          streaming = false
          emit({ type: 'settled', aborted: true })
        },
        async setModel() {
          return REMOTE_MODEL
        },
        async syncModel() {},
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

describe('Collapsible long bot chat messages E2E (Issues #195, #229, #242)', () => {
  test(
    'Desktop E2E: collapses >30-line messages across Bot chat and Channel participant drawer with keyboard/ARIA, clipped focusables, full copy/pin/quote, jump auto-expand, and reset',
    async () => {
      const fixture = await createFixture(async (f) => {
        await f.write('README.md', '# issue 195 e2e\n')
        f.commit('Initial', '2026-12-29T00:00:00Z')
      })
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-collapse-desktop-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      app = await launchApp({ openPath: fixture.dir, userDataDir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()

      const createdMain = (await page.evaluate(() =>
        window.opengit.invoke('bots.create', [{ name: 'Main Bot', about: 'Primary bot.' }]),
      )) as { ok: boolean; value: { id: string } }
      expect(createdMain.ok).toBe(true)
      const mainId = createdMain.value.id

      const createdSecond = (await page.evaluate(() =>
        window.opengit.invoke('bots.create', [{ name: 'Second Bot', about: 'Second bot.' }]),
      )) as { ok: boolean; value: { id: string } }
      expect(createdSecond.ok).toBe(true)
      const secondId = createdSecond.value.id

      const createdSub = (await page.evaluate(
        (parentBotId: string) =>
          window.opengit.invoke('bots.create', [{ name: 'Sub Analyst', about: 'Direct sub-bot.', parentBotId }]),
        mainId,
      )) as { ok: boolean; value: { id: string } }
      expect(createdSub.ok).toBe(true)
      const subId = createdSub.value.id

      const shortUserText = makeNumberedLines('ShortUser', 30)
      const wrappedUserText = makeWrappedSingleParagraph('WRAPPED_NO_NEWLINES', 48)
      const longAssistantText = makeLongMarkdownWithLinks('ASSISTANT')
      const longOriginBotText = makeLongMarkdownWithLinks('ORIGINBOT')
      const longOutgoingText = makeLongMarkdownWithLinks('OUTGOING')
      const longSystemText = makeLongMarkdownWithLinks('SYSTEM')
      const longNotificationText = makeLongMarkdownWithLinks('NOTIFICATION')
      const longToolOutput = makeNumberedLines('ToolOutput', 40)
      const longRoutineText = makeNumberedLines('RoutineTrigger', 40)
      const longNoticeText = makeNumberedLines('NoticeText', 40)

      const db = openBotsDb(path.join(userDataDir, 'bots.sqlite'))
      const baseTs = 1_700_000_000_000
      let shortUserId: number
      let wrappedUserId: number
      let longAssistantId: number
      let longOriginBotId: number
      let longOutgoingId: number
      let longSystemId: number
      let longNotifId: number
      let quoteReplyId: number
      let subLongAssistantId: number
      try {
        shortUserId = db.insertMessage(
          mainId,
          { kind: 'user', text: shortUserText, origin: { kind: 'user' } },
          baseTs + 1000,
        )
        wrappedUserId = db.insertMessage(
          mainId,
          { kind: 'user', text: wrappedUserText, origin: { kind: 'user' } },
          baseTs + 2000,
        )
        longAssistantId = db.insertMessage(
          mainId,
          { kind: 'assistant', text: longAssistantText, thinking: '', streaming: false },
          baseTs + 3000,
        )
        longOriginBotId = db.insertMessage(
          mainId,
          {
            kind: 'user',
            text: longOriginBotText,
            origin: { kind: 'bot', botId: subId, botName: 'Sub Analyst' },
            quote: { messageId: String(shortUserId), author: 'user', excerpt: 'ShortUser line 1' },
          },
          baseTs + 4000,
        )
        longOutgoingId = db.insertMessage(
          mainId,
          {
            kind: 'outgoing_bot_message',
            toolCallId: 'tc-out-195',
            toolName: 'message_bot',
            targetBotId: subId,
            targetBotName: 'Sub Analyst',
            targetRole: 'sub-bot',
            deliveryStatus: 'delivered',
            text: longOutgoingText,
            quote: { messageId: String(shortUserId), author: 'user', excerpt: 'ShortUser line 1' },
          },
          baseTs + 5000,
        )
        longSystemId = db.insertMessage(
          mainId,
          {
            kind: 'user',
            text: longSystemText,
            origin: { kind: 'system', source: 'cli-agent-watch', label: 'CLI agent: build' },
          },
          baseTs + 6000,
        )
        longNotifId = db.insertMessage(
          mainId,
          {
            kind: 'notification',
            notificationId: 'notif-195',
            botId: mainId,
            botName: 'Main Bot',
            title: 'Long Alert',
            message: longNotificationText,
          },
          baseTs + 7000,
        )
        // Excluded kinds (> 15 lines)
        db.insertMessage(
          mainId,
          {
            kind: 'tool',
            id: 'tc-excl-195',
            name: 'bash',
            summary: 'cat long.log',
            input: 'cat long.log',
            output: longToolOutput,
            status: 'done',
          },
          baseTs + 8000,
        )
        db.insertMessage(
          mainId,
          {
            kind: 'user',
            text: longRoutineText,
            origin: {
              kind: 'system',
              source: 'routine',
              routineId: 'rt-195',
              routineName: 'Long Routine',
              triggerKind: 'manual',
            },
          },
          baseTs + 9000,
        )
        db.insertMessage(mainId, { kind: 'notice', tone: 'info', text: longNoticeText }, baseTs + 10_000)
        // Message quoting the long outgoing message (for quote-jump auto-expand verification)
        quoteReplyId = db.insertMessage(
          mainId,
          {
            kind: 'user',
            text: 'Replying to long outgoing message',
            origin: { kind: 'user' },
            quote: {
              messageId: String(longOutgoingId),
              author: 'bot',
              excerpt: 'Top link: OUTGOING Top',
            },
          },
          baseTs + 11_000,
        )

        // Seed sub-bot with a long assistant message for the read-only Channel participant drawer
        subLongAssistantId = db.insertMessage(
          subId,
          { kind: 'assistant', text: makeLongMarkdownWithLinks('SUBDRAWER'), thinking: '', streaming: false },
          baseTs + 12_000,
        )
        // Seed second bot with a short message
        db.insertMessage(
          secondId,
          { kind: 'assistant', text: 'Short hello from Second Bot', thinking: '', streaming: false },
          baseTs + 13_000,
        )
      } finally {
        db.close()
      }

      // Open Bots window and Main Bot
      const botsPage = await openBotsWindow(app)
      // Stub clipboard write so Copy verification works deterministically in headless Electron.
      await botsPage.evaluate(() => {
        ;(window as unknown as { __copiedTexts?: string[] }).__copiedTexts = []
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async (text: string) => {
              ;(window as unknown as { __copiedTexts: string[] }).__copiedTexts.push(text)
            },
          },
        })
      })
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${mainId}"] button.og-bots__row-btn`).click()
      await botsPage.getByTestId('bot-transcript-list').waitFor()

      // Reveal thinking & tools so we can also assert tool rows are never clamped
      await botsPage.getByTestId('bot-toggle-traces').click()

      // 1. Exact 30-line message is NOT collapsed and has no toggle
      const shortRow = botsPage.locator(`[data-message-id="${shortUserId}"]`)
      await shortRow.scrollIntoViewIfNeeded()
      await expect
        .poll(() => shortRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      expect(await shortRow.getByTestId('bot-message-collapse-toggle').count()).toBe(0)

      // 2. All 6 overflow kinds (including wrapped single-paragraph with 0 newlines) collapse by default
      const overflowIds = [
        wrappedUserId,
        longAssistantId,
        longOriginBotId,
        longOutgoingId,
        longSystemId,
        longNotifId,
      ]
      for (const msgId of overflowIds) {
        const row = botsPage.locator(`[data-message-id="${msgId}"]`)
        await row.scrollIntoViewIfNeeded()
        await expect
          .poll(() => row.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
          .toBe('true')
        const toggle = row.getByTestId('bot-message-collapse-toggle')
        expect(await toggle.isVisible()).toBe(true)
        expect(await toggle.textContent()).toContain('Show more')
        expect(await toggle.getAttribute('aria-expanded')).toBe('false')
        const controlsId = await toggle.getAttribute('aria-controls')
        expect(controlsId).toBeTruthy()
        expect(await row.locator(`[id="${controlsId}"]`).count()).toBe(1)

        // Verify visual height cap (~30 lines), mask fade applied, and footer/timestamp visible
        const metrics = await row.evaluate((el) => {
          const vp = el.querySelector<HTMLElement>('.og-msg-collapse__viewport')
          const content = el.querySelector<HTMLElement>('.og-msg-collapse__content')
          const meta = el.querySelector<HTMLElement>('.og-bots__bubble-meta')
          const toggleEl = el.querySelector<HTMLElement>('[data-testid="bot-message-collapse-toggle"]')
          if (!vp || !content) return null
          const cs = getComputedStyle(vp)
          const lh = parseFloat(cs.lineHeight)
          const vpRect = vp.getBoundingClientRect()
          const metaRect = meta?.getBoundingClientRect()
          const toggleRect = toggleEl?.getBoundingClientRect()
          return {
            lh,
            vpHeight: vpRect.height,
            contentHeight: content.scrollHeight,
            maskImage: cs.maskImage || (cs as CSSStyleDeclaration & { webkitMaskImage?: string }).webkitMaskImage || '',
            metaVisible: Boolean(metaRect && metaRect.height > 0 && (!toggleRect || metaRect.top >= toggleRect.bottom - 1)),
          }
        })
        expect(metrics).not.toBeNull()
        expect(metrics!.vpHeight).toBeLessThanOrEqual(30 * metrics!.lh + 4)
        expect(metrics!.contentHeight).toBeGreaterThan(metrics!.vpHeight + 10)
        expect(metrics!.maskImage).not.toBe('none')
        expect(metrics!.maskImage).toContain('gradient')
        expect(metrics!.metaVisible).toBe(true)
      }

      // 3. Excluded kinds (tool, routine trigger, notice) have NO collapsible body
      const toolRow = botsPage.getByTestId('bot-tool').first()
      await toolRow.scrollIntoViewIfNeeded()
      await toolRow.locator('button.og-chat__tool-head').click()
      expect(await toolRow.locator('[data-collapsible="true"]').count()).toBe(0)

      const routineRow = botsPage.getByTestId('bot-routine-trigger').first()
      await routineRow.scrollIntoViewIfNeeded()
      await routineRow.locator('summary').click()
      expect(await routineRow.locator('[data-collapsible="true"]').count()).toBe(0)

      const noticeRow = botsPage.getByTestId('bot-notice').first()
      await noticeRow.scrollIntoViewIfNeeded()
      expect(await noticeRow.locator('[data-collapsible="true"]').count()).toBe(0)

      // 4. Hidden focusables & keyboard toggle (Enter / Space) on collapsed assistant message
      const assistantRow = botsPage.locator(`[data-message-id="${longAssistantId}"]`)
      await assistantRow.scrollIntoViewIfNeeded()
      const focusableStateCollapsed = await assistantRow.evaluate((el) => {
        const topLink = el.querySelector<HTMLAnchorElement>('a[href*="assistant-top"]')
        const bottomLink = el.querySelector<HTMLAnchorElement>('a[href*="assistant-bottom"]')
        const codeCopy = el.querySelector<HTMLButtonElement>('[data-testid="markdown-code-copy"]')
        return {
          topTabIndex: topLink?.getAttribute('tabindex'),
          topAriaHidden: topLink?.getAttribute('aria-hidden'),
          bottomTabIndex: bottomLink?.getAttribute('tabindex'),
          bottomAriaHidden: bottomLink?.getAttribute('aria-hidden'),
          copyTabIndex: codeCopy?.getAttribute('tabindex'),
          copyAriaHidden: codeCopy?.getAttribute('aria-hidden'),
        }
      })
      expect(focusableStateCollapsed.topTabIndex).toBeNull()
      expect(focusableStateCollapsed.topAriaHidden).toBeNull()
      expect(focusableStateCollapsed.bottomTabIndex).toBe('-1')
      expect(focusableStateCollapsed.bottomAriaHidden).toBe('true')
      expect(focusableStateCollapsed.copyTabIndex).toBe('-1')
      expect(focusableStateCollapsed.copyAriaHidden).toBe('true')

      // Copy while collapsed copies FULL untruncated text
      await assistantRow.hover()
      await assistantRow.getByTestId('bot-copy-btn').click({ force: true })
      const copiedText = await botsPage.evaluate(
        () => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(-1) ?? '',
      )
      expect(copiedText).toBe(longAssistantText)
      expect(copiedText).toContain('TAIL_MARKER_ASSISTANT')

      // Expand via keyboard Enter
      const assistantToggle = assistantRow.getByTestId('bot-message-collapse-toggle')
      await assistantToggle.focus()
      await botsPage.keyboard.press('Enter')
      await expect
        .poll(() => assistantRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      expect(await assistantToggle.getAttribute('aria-expanded')).toBe('true')
      expect(await assistantToggle.textContent()).toContain('Show less')

      // Clipped links & code copy button are restored to full keyboard/screen-reader interactivity
      const focusableStateExpanded = await assistantRow.evaluate((el) => {
        const bottomLink = el.querySelector<HTMLAnchorElement>('a[href*="assistant-bottom"]')
        const codeCopy = el.querySelector<HTMLButtonElement>('[data-testid="markdown-code-copy"]')
        return {
          bottomTabIndex: bottomLink?.getAttribute('tabindex'),
          bottomAriaHidden: bottomLink?.getAttribute('aria-hidden'),
          copyTabIndex: codeCopy?.getAttribute('tabindex'),
          copyAriaHidden: codeCopy?.getAttribute('aria-hidden'),
        }
      })
      expect(focusableStateExpanded.bottomTabIndex).toBeNull()
      expect(focusableStateExpanded.bottomAriaHidden).toBeNull()
      expect(focusableStateExpanded.copyTabIndex).toBeNull()
      expect(focusableStateExpanded.copyAriaHidden).toBeNull()

      // Background update (pinning this message) preserves explicit expansion
      await assistantRow.hover()
      await assistantRow.getByTestId('bot-pin-btn').click({ force: true })
      await expect.poll(() => assistantRow.getAttribute('data-pinned')).toBe('true')
      expect(await assistantRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed')).toBe('false')

      // Collapse back via keyboard Space
      await assistantToggle.focus()
      await botsPage.keyboard.press('Space')
      await expect
        .poll(() => assistantRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      expect(await assistantToggle.getAttribute('aria-expanded')).toBe('false')

      // 5. Auto-expand on Quote jump
      const outgoingRow = botsPage.locator(`[data-message-id="${longOutgoingId}"]`)
      const quoteReplyRow = botsPage.locator(`[data-message-id="${quoteReplyId}"]`)
      await quoteReplyRow.scrollIntoViewIfNeeded()
      await quoteReplyRow.getByTestId('bot-message-quote').click()
      await expect
        .poll(() => outgoingRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      expect(await outgoingRow.getByTestId('bot-message-collapse-toggle').textContent()).toContain('Show less')

      // 6. Auto-expand on Search jump (searching marker in clipped tail of incoming bot-origin message)
      const originBotRow = botsPage.locator(`[data-message-id="${longOriginBotId}"]`)
      await botsPage.getByTestId('bot-search-toggle').click()
      await botsPage.getByTestId('bot-search-input').fill('TAIL_MARKER_ORIGINBOT')
      await botsPage.getByTestId('bot-search-result').first().waitFor()
      await botsPage.getByTestId('bot-search-result').first().click()
      await expect
        .poll(() => originBotRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')

      // 7. Switching bots and returning resets expansion to collapsed default
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${secondId}"] button.og-bots__row-btn`).click()
      await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Second Bot' }).waitFor()
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${mainId}"] button.og-bots__row-btn`).click()
      await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Main Bot' }).waitFor()
      await expect
        .poll(() => originBotRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')

      // 8. Desktop read-only Members participant transcript drawer parity
      await botsPage.getByTestId('bot-members-toggle').click()
      await botsPage.getByTestId('bot-members-view').waitFor()
      await botsPage
        .locator(`[data-testid="bot-team-participant"][data-bot-id="${subId}"]`)
        .getByTestId('team-member-transcript')
        .click()
      const drawer = botsPage.getByTestId('bot-team-transcript-drawer')
      await drawer.waitFor()
      const drawerMsg = drawer.locator(`[data-message-id="${subLongAssistantId}"]`)
      await drawerMsg.waitFor()
      await expect
        .poll(() => drawerMsg.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      const drawerToggle = drawerMsg.getByTestId('bot-message-collapse-toggle')
      await drawerToggle.click()
      await expect
        .poll(() => drawerMsg.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      expect(await drawerToggle.textContent()).toContain('Show less')
      // Still read-only (no pin/quote buttons)
      expect(await drawerMsg.getByTestId('bot-pin-btn').count()).toBe(0)
      expect(await drawerMsg.getByTestId('bot-quote-btn').count()).toBe(0)
    },
    120_000,
  )

  test(
    'Remote Web E2E: collapses >30-line messages with responsive/Display Zoom re-evaluation, streaming -> settled collapse, jump auto-expand, keyboard/ARIA/hidden-focusables, zero inline styles, and zero CSP violations',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-collapse-remote-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const controlled = createControlledRemoteStreamBackend()
      const dbPath = path.join(dataDir, 'bots.sqlite')
      const seed = openBotsDb(dbPath)
      const baseTs = 1_700_000_000_000
      let shortId: number
      let borderlineId: number
      let longAssistantId: number
      let longOriginBotId: number
      let longOutgoingId: number
      let longSystemId: number
      let longNotifId: number
      let quoteJumpId: number
      try {
        seed.insertBot({
          id: 'bot-rw-195',
          name: 'Remote Collapse Bot',
          parentBotId: null,
          createdAt: baseTs,
          updatedAt: baseTs,
          about: 'Remote collapse test bot.',
          model: { provider: REMOTE_MODEL.provider, id: REMOTE_MODEL.id },
          reasoningEffort: null,
          settings: defaultBotSettings(),
          piSessionFile: null,
          greeted: true,
          lastMessage: 'Ready',
          lastMessageAt: baseTs + 20_000,
          unread: 0,
        })
        seed.insertBot({
          id: 'bot-rw-peer',
          name: 'Peer Bot',
          parentBotId: null,
          createdAt: baseTs,
          updatedAt: baseTs,
          about: 'Peer bot.',
          model: { provider: REMOTE_MODEL.provider, id: REMOTE_MODEL.id },
          reasoningEffort: null,
          settings: defaultBotSettings(),
          piSessionFile: null,
          greeted: true,
          lastMessage: 'Hi',
          lastMessageAt: baseTs + 1000,
          unread: 0,
        })

        shortId = seed.insertMessage(
          'bot-rw-195',
          { kind: 'user', text: makeNumberedLines('RwShort', 30), origin: { kind: 'user' } },
          baseTs + 1000,
        )
        // Borderline single wrapped paragraph: <=30 lines at 1280px desktop bubble width, >30 lines at 390px mobile or 150% zoom
        borderlineId = seed.insertMessage(
          'bot-rw-195',
          { kind: 'assistant', text: makeWrappedSingleParagraph('BORDERLINE_WRAP', 26), thinking: '', streaming: false },
          baseTs + 2000,
        )
        longAssistantId = seed.insertMessage(
          'bot-rw-195',
          { kind: 'assistant', text: makeLongMarkdownWithLinks('RWASSIST'), thinking: '', streaming: false },
          baseTs + 3000,
        )
        longOriginBotId = seed.insertMessage(
          'bot-rw-195',
          {
            kind: 'user',
            text: makeLongMarkdownWithLinks('RWORIGIN'),
            origin: { kind: 'bot', botId: 'bot-rw-peer', botName: 'Peer Bot' },
          },
          baseTs + 4000,
        )
        longOutgoingId = seed.insertMessage(
          'bot-rw-195',
          {
            kind: 'outgoing_bot_message',
            toolCallId: 'tc-rw-out-195',
            toolName: 'message_bot',
            targetBotId: 'bot-rw-peer',
            targetBotName: 'Peer Bot',
            targetRole: 'peer',
            deliveryStatus: 'delivered',
            text: makeLongMarkdownWithLinks('RWOUT'),
          },
          baseTs + 5000,
        )
        longSystemId = seed.insertMessage(
          'bot-rw-195',
          {
            kind: 'user',
            text: makeLongMarkdownWithLinks('RWSYS'),
            origin: { kind: 'system', source: 'background-job', label: 'Background job' },
          },
          baseTs + 6000,
        )
        longNotifId = seed.insertMessage(
          'bot-rw-195',
          {
            kind: 'notification',
            notificationId: 'notif-rw-195',
            botId: 'bot-rw-195',
            botName: 'Remote Collapse Bot',
            title: 'Remote Alert',
            message: makeLongMarkdownWithLinks('RWNOTIF'),
          },
          baseTs + 7000,
        )
        // Excluded kinds
        seed.insertMessage(
          'bot-rw-195',
          {
            kind: 'user',
            text: makeNumberedLines('RwRoutine', 38),
            origin: {
              kind: 'system',
              source: 'routine',
              routineId: 'rt-rw-195',
              routineName: 'Rw Routine',
              triggerKind: 'manual',
            },
          },
          baseTs + 8000,
        )
        seed.insertMessage(
          'bot-rw-195',
          { kind: 'notice', tone: 'info', text: makeNumberedLines('RwNotice', 38) },
          baseTs + 9000,
        )
        quoteJumpId = seed.insertMessage(
          'bot-rw-195',
          {
            kind: 'user',
            text: 'Jump to collapsed assistant message',
            origin: { kind: 'user' },
            quote: { messageId: String(longAssistantId), author: 'bot', excerpt: 'Top link: RWASSIST Top' },
          },
          baseTs + 10_000,
        )
      } finally {
        seed.close()
      }

      const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
      const eventBus = createEventBus({ sharedDb })
      const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })
      const bots = createBotsApi({
        dataDir: () => dataDir,
        backend: controlled.backend,
        eventBus,
        queues,
        emitEvent: () => undefined,
      })

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        webDistDir: path.join(buildDir, 'remote-web'),
        bots: bots.api,
        getBotHomeDir: (botId) => bots.getBotContext(botId)?.homeDir ?? null,
        getMessageCollapseMaxLines: () => bots.getMessageCollapseMaxLines(),
        eventBus,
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
      const { apiKey: key } = await server.api.generateApiKey()
      expect(status.running).toBe(true)
      const baseUrl = `http://127.0.0.1:${status.port}`

      browser = await chromium.launch()
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const page = await context.newPage()

      const cspErrors: string[] = []
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
          cspErrors.push(msg.text())
        }
      })
      await page.addInitScript(() => {
        ;(window as unknown as { __cspViolations: string[] }).__cspViolations = []
        window.addEventListener('securitypolicyviolation', (ev) => {
          ;(window as unknown as { __cspViolations: string[] }).__cspViolations.push(
            `${ev.violatedDirective}:${ev.blockedURI}`,
          )
        })
      })

      await page.goto(baseUrl)
      await page.getByTestId('remote-login-key').fill(key)
      await page.getByTestId('remote-login-submit').click()
      await page.locator('[data-testid="bot-row"][data-bot-id="bot-rw-195"]').waitFor()
      await page.locator('[data-testid="bot-row"][data-bot-id="bot-rw-195"] button.rw-bot-row__btn').click()
      await page.getByTestId('bot-transcript-list').waitFor()

      // 1. Short (15-line) message is NOT collapsed; borderline wrapped paragraph is NOT collapsed at wide 1280px
      const shortRow = page.locator(`[data-message-id="${shortId}"]`)
      await shortRow.scrollIntoViewIfNeeded()
      expect(await shortRow.getByTestId('bot-message-collapse-toggle').count()).toBe(0)

      const borderlineRow = page.locator(`[data-message-id="${borderlineId}"]`)
      await borderlineRow.scrollIntoViewIfNeeded()
      await expect
        .poll(() => borderlineRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      expect(await borderlineRow.getByTestId('bot-message-collapse-toggle').count()).toBe(0)

      // 2. All overflow kinds collapse by default with fade, ARIA, and unclipped footer
      for (const msgId of [longAssistantId, longOriginBotId, longOutgoingId, longSystemId, longNotifId]) {
        const row = page.locator(`[data-message-id="${msgId}"]`)
        await row.scrollIntoViewIfNeeded()
        await expect
          .poll(() => row.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
          .toBe('true')
        const toggle = row.getByTestId('bot-message-collapse-toggle')
        expect(await toggle.getAttribute('aria-expanded')).toBe('false')
        const controlsId = await toggle.getAttribute('aria-controls')
        expect(controlsId).toBeTruthy()
        expect(await row.locator(`[id="${controlsId}"]`).count()).toBe(1)
        const footerBox = await row.locator('.rw-bubble__footer').boundingBox()
        expect(footerBox && footerBox.height > 0).toBe(true)
      }

      // Excluded routine trigger & notice are not clamped
      expect(await page.getByTestId('bot-routine-trigger').first().locator('[data-collapsible="true"]').count()).toBe(0)
      expect(await page.getByTestId('bot-notice').first().locator('[data-collapsible="true"]').count()).toBe(0)

      // 3. Hidden focusables on collapsed assistant message & keyboard toggle
      const assistantRow = page.locator(`[data-message-id="${longAssistantId}"]`)
      await assistantRow.scrollIntoViewIfNeeded()
      const rwFocusCollapsed = await assistantRow.evaluate((el) => ({
        topTab: el.querySelector<HTMLAnchorElement>('a[href*="rwassist-top"]')?.getAttribute('tabindex'),
        bottomTab: el.querySelector<HTMLAnchorElement>('a[href*="rwassist-bottom"]')?.getAttribute('tabindex'),
        bottomAria: el.querySelector<HTMLAnchorElement>('a[href*="rwassist-bottom"]')?.getAttribute('aria-hidden'),
        copyTab: el.querySelector<HTMLButtonElement>('[data-testid="markdown-code-copy"]')?.getAttribute('tabindex'),
      }))
      expect(rwFocusCollapsed.topTab).toBeNull()
      expect(rwFocusCollapsed.bottomTab).toBe('-1')
      expect(rwFocusCollapsed.bottomAria).toBe('true')
      expect(rwFocusCollapsed.copyTab).toBe('-1')

      // 4. Quote jump auto-expands the collapsed assistant message and restores focusables
      const quoteRow = page.locator(`[data-message-id="${quoteJumpId}"]`)
      await quoteRow.scrollIntoViewIfNeeded()
      await quoteRow.getByTestId('bot-message-quote').click()
      await expect
        .poll(() => assistantRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      expect(
        await assistantRow.evaluate((el) =>
          el.querySelector<HTMLAnchorElement>('a[href*="rwassist-bottom"]')?.getAttribute('tabindex'),
        ),
      ).toBeNull()

      // 5. Switch to Peer Bot and back -> resets expanded state to collapsed
      await page.locator('[data-testid="bot-row"][data-bot-id="bot-rw-peer"] button.rw-bot-row__btn').click()
      await page.locator('[data-testid="bot-row"][data-bot-id="bot-rw-195"] button.rw-bot-row__btn').click()
      await expect
        .poll(() => assistantRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')

      // 6. Responsive width & Display Zoom re-evaluation:
      // Narrow to mobile 390x844 -> borderline wrapped paragraph NOW exceeds 15 visual lines and collapses!
      await page.setViewportSize({ width: 390, height: 844 })
      await borderlineRow.scrollIntoViewIfNeeded()
      await expect
        .poll(() => borderlineRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      expect(await borderlineRow.getByTestId('bot-message-collapse-toggle').isVisible()).toBe(true)

      // Zero horizontal overflow on mobile
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
      ).toBe(true)

      // Return to wide desktop (1280x800) -> borderline paragraph drops back <= 15 lines and removes toggle
      await page.setViewportSize({ width: 1280, height: 800 })
      await borderlineRow.scrollIntoViewIfNeeded()
      await expect
        .poll(() => borderlineRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      expect(await borderlineRow.getByTestId('bot-message-collapse-toggle').count()).toBe(0)

      // Increase Display Zoom to 150% via Workspace & App menu (narrowing effective bubble width) -> re-evaluates!
      await page.getByTestId('remote-workspace-menu-toggle').click()
      for (let step = 0; step < 5; step++) {
        await page.getByTestId('remote-zoom-in').click()
      }
      await page.keyboard.press('Escape')
      await expect
        .poll(() => page.evaluate(() => document.documentElement.dataset.zoom))
        .toBe('150')
      await borderlineRow.scrollIntoViewIfNeeded()
      await expect
        .poll(() => borderlineRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')

      // Reset Display Zoom back to 100%
      await page.getByTestId('remote-workspace-menu-toggle').click()
      await page.getByTestId('remote-zoom-reset').click()
      await page.keyboard.press('Escape')
      await expect
        .poll(() => borderlineRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')

      // 7. Streaming stays expanded, then collapses once completed
      await page.getByTestId('bot-input').fill('Stream a long reply')
      await page.getByTestId('bot-send').click()
      await controlled.waitForStreamStarted()
      const streamingBubble = page.getByTestId('bot-message-assistant').last()
      await expect.poll(() => streamingBubble.textContent()).toContain('Streamed item 18')
      expect(await streamingBubble.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed')).toBe(
        'false',
      )
      expect(await streamingBubble.getByTestId('bot-message-collapse-toggle').count()).toBe(0)

      controlled.releaseStreamFinish()
      await expect.poll(() => streamingBubble.textContent()).toContain('STREAM_FINAL_MARKER')
      await expect
        .poll(() => streamingBubble.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      expect(await streamingBubble.getByTestId('bot-message-collapse-toggle').isVisible()).toBe(true)

      // 8. Final CSP & zero non-vlist inline style assertions
      const cspCheck = await page.evaluate(() => ({
        nonVlistInlineStyles: document.querySelector('.rw-main')?.querySelectorAll(':not(.og-vlist)[style]').length ?? 0,
        cspViolations: (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      }))
      expect(cspCheck.nonVlistInlineStyles).toBe(0)
      expect(cspCheck.cspViolations).toEqual([])
      expect(cspErrors).toEqual([])
      expect(cspCheck.overflowX).toBe(false)
    },
    120_000,
  )

  test(
    'Desktop E2E (Issue #229): preserves transcript scroll position on Show more / Show less across pinned, post-streaming grace, non-final, unpinned/tall, keyboard, round-trip, and Team drawer views',
    async () => {
      const fixture = await createFixture(async (f) => {
        await f.write('README.md', '# issue 229 desktop e2e\n')
        f.commit('Initial', '2027-01-01T00:00:00Z')
      })
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-collapse-scroll-desktop-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      const ai = await startControlledDesktopStreamServer()
      cleanups.push(() => ai.close())

      await fs.writeFile(
        path.join(userDataDir, 'settings.json'),
        JSON.stringify({
          ai: {
            providers: [
              {
                id: 'custom-collapse-stream',
                kind: 'custom',
                name: 'Collapse Stand-in',
                api: 'openai-completions',
                baseUrl: ai.url,
                apiKey: AI_KEY,
                enabled: true,
                models: [{ id: 'collapse-stream', name: 'Collapse Stream', images: false, reasoning: false }],
              },
            ],
            defaultModel: { provider: 'custom-collapse-stream', id: 'collapse-stream' },
            chatModel: { provider: 'custom-collapse-stream', id: 'collapse-stream' },
            chatDisabledModels: [],
          },
        }),
        'utf8',
      )

      app = await launchApp({ openPath: fixture.dir, userDataDir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()

      const createdMain = (await page.evaluate(() =>
        window.opengit.invoke('bots.create', [{ name: 'Scroll Anchor Bot', about: 'Primary bot.' }]),
      )) as { ok: boolean; value: { id: string } }
      expect(createdMain.ok).toBe(true)
      const mainId = createdMain.value.id

      const createdSub = (await page.evaluate(
        (parentBotId: string) =>
          window.opengit.invoke('bots.create', [{ name: 'Drawer Member', about: 'Sub-bot.', parentBotId }]),
        mainId,
      )) as { ok: boolean; value: { id: string } }
      expect(createdSub.ok).toBe(true)
      const subId = createdSub.value.id

      const db = openBotsDb(path.join(userDataDir, 'bots.sqlite'))
      const baseTs = 1_700_000_000_000
      let middleTallId: number
      let finalLongId: number
      let drawerFinalLongId: number
      try {
        // Seed >40 messages so transcript virtualization is active.
        for (let i = 1; i <= 18; i++) {
          db.insertMessage(
            mainId,
            { kind: 'user', text: `History user message #${i}`, origin: { kind: 'user' } },
            baseTs + i * 2000,
          )
          db.insertMessage(
            mainId,
            { kind: 'assistant', text: `History assistant reply #${i} with enough body text to scroll.`, thinking: '', streaming: false },
            baseTs + i * 2000 + 500,
          )
        }
        middleTallId = db.insertMessage(
          mainId,
          { kind: 'assistant', text: makeVeryTallMarkdown('MIDDLE_TALL', 72), thinking: '', streaming: false },
          baseTs + 40_000,
        )
        for (let i = 19; i <= 25; i++) {
          db.insertMessage(
            mainId,
            { kind: 'user', text: `Post-middle user #${i}`, origin: { kind: 'user' } },
            baseTs + 40_000 + i * 1000,
          )
          db.insertMessage(
            mainId,
            { kind: 'assistant', text: `Post-middle reply #${i}`, thinking: '', streaming: false },
            baseTs + 40_000 + i * 1000 + 300,
          )
        }
        db.insertMessage(
          mainId,
          { kind: 'assistant', text: makeVeryTallMarkdown('NON_FINAL_LONG', 64), thinking: '', streaming: false },
          baseTs + 90_000,
        )
        db.insertMessage(
          mainId,
          { kind: 'user', text: 'Short follow-up below non-final collapsed message', origin: { kind: 'user' } },
          baseTs + 91_000,
        )
        finalLongId = db.insertMessage(
          mainId,
          { kind: 'assistant', text: makeVeryTallMarkdown('FINAL_LONG', 68), thinking: '', streaming: false },
          baseTs + 92_000,
        )

        // Seed sub-bot transcript for the read-only Team participant drawer (scrollable + collapsed final message).
        for (let i = 1; i <= 14; i++) {
          db.insertMessage(
            subId,
            { kind: 'user', text: `Drawer history user #${i}`, origin: { kind: 'user' } },
            baseTs + i * 1000,
          )
          db.insertMessage(
            subId,
            { kind: 'assistant', text: `Drawer history reply #${i} to fill the drawer viewport.`, thinking: '', streaming: false },
            baseTs + i * 1000 + 400,
          )
        }
        drawerFinalLongId = db.insertMessage(
          subId,
          { kind: 'assistant', text: makeVeryTallMarkdown('DRAWER_FINAL', 66), thinking: '', streaming: false },
          baseTs + 50_000,
        )
      } finally {
        db.close()
      }

      const createdNonFinalBot = (await page.evaluate(() =>
        window.opengit.invoke('bots.create', [{ name: 'Non-Final Anchor Bot', about: 'Tests non-final collapsed message while pinned.' }]),
      )) as { ok: boolean; value: { id: string } }
      expect(createdNonFinalBot.ok).toBe(true)
      const nonFinalBotId = createdNonFinalBot.value.id
      const db2 = openBotsDb(path.join(userDataDir, 'bots.sqlite'))
      let visibleNonFinalId: number
      try {
        for (let i = 1; i <= 18; i++) {
          db2.insertMessage(
            nonFinalBotId,
            { kind: 'user', text: `NF history user #${i}`, origin: { kind: 'user' } },
            baseTs + i * 2000,
          )
          db2.insertMessage(
            nonFinalBotId,
            { kind: 'assistant', text: `NF history reply #${i} with body text.`, thinking: '', streaming: false },
            baseTs + i * 2000 + 500,
          )
        }
        visibleNonFinalId = db2.insertMessage(
          nonFinalBotId,
          { kind: 'assistant', text: makeVeryTallMarkdown('VISIBLE_NON_FINAL', 64), thinking: '', streaming: false },
          baseTs + 90_000,
        )
        db2.insertMessage(
          nonFinalBotId,
          { kind: 'user', text: 'Short final message below the collapsed message', origin: { kind: 'user' } },
          baseTs + 91_000,
        )
      } finally {
        db2.close()
      }

      const botsPage = await openBotsWindow(app)
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${mainId}"] button.og-bots__row-btn`).click()
      await botsPage.getByTestId('bot-transcript-list').waitFor()

      const readTranscriptMetrics = () =>
        botsPage.getByTestId('bot-transcript').evaluate((el) => ({
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          distanceFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
        }))

      // Wait until pinned at bottom with collapsed final message rendered.
      const finalRow = botsPage.locator(`[data-message-id="${finalLongId}"]`)
      await finalRow.waitFor()
      await expect
        .poll(() => finalRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      await expect.poll(async () => (await readTranscriptMetrics()).distanceFromBottom).toBeLessThanOrEqual(4)
      expect(await botsPage.getByTestId('bot-scroll-bottom').count()).toBe(0)

      // 1. Pinned at bottom -> click Show more on final collapsed message:
      //    must preserve scrollTop (never jump to bottom), extend content below, and show Scroll to latest.
      const beforeFinalExpand = await readTranscriptMetrics()
      expect(beforeFinalExpand.scrollTop).toBeGreaterThan(200)
      const finalToggle = finalRow.getByTestId('bot-message-collapse-toggle')
      await finalToggle.click()
      await expect
        .poll(() => finalRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      await botsPage.getByTestId('bot-scroll-bottom').waitFor()

      // Wait past rAF, ResizeObserver, and 220ms LAYOUT_SYNC_GRACE_MS to guarantee no delayed yank.
      await botsPage.waitForTimeout(320)
      const afterFinalExpand = await readTranscriptMetrics()
      expect(Math.abs(afterFinalExpand.scrollTop - beforeFinalExpand.scrollTop)).toBeLessThanOrEqual(2)
      expect(afterFinalExpand.scrollHeight).toBeGreaterThan(beforeFinalExpand.scrollHeight + 300)
      expect(afterFinalExpand.distanceFromBottom).toBeGreaterThan(300)
      expect(await botsPage.getByTestId('bot-scroll-bottom').isVisible()).toBe(true)

      // 2. Round-trip Show less -> Show more (via keyboard Enter & Space):
      //    Show less preserves scrollTop and re-pins since viewport lands back at bottom.
      await finalToggle.focus()
      await botsPage.keyboard.press('Space')
      await expect
        .poll(() => finalRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      expect(await finalToggle.getAttribute('aria-expanded')).toBe('false')
      await botsPage.getByTestId('bot-scroll-bottom').waitFor({ state: 'detached' })
      await botsPage.waitForTimeout(260)
      const afterFinalCollapse = await readTranscriptMetrics()
      expect(Math.abs(afterFinalCollapse.scrollTop - beforeFinalExpand.scrollTop)).toBeLessThanOrEqual(2)
      expect(afterFinalCollapse.distanceFromBottom).toBeLessThanOrEqual(4)

      // Keyboard Enter to expand again -> preserves scrollTop & shows Scroll to latest.
      await finalToggle.focus()
      await botsPage.keyboard.press('Enter')
      await expect
        .poll(() => finalRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      expect(await finalToggle.getAttribute('aria-expanded')).toBe('true')
      await botsPage.getByTestId('bot-scroll-bottom').waitFor()
      await botsPage.waitForTimeout(260)
      const afterKeyboardExpand = await readTranscriptMetrics()
      expect(Math.abs(afterKeyboardExpand.scrollTop - beforeFinalExpand.scrollTop)).toBeLessThanOrEqual(2)
      expect(afterKeyboardExpand.distanceFromBottom).toBeGreaterThan(300)

      // Collapse back so we're pinned at bottom for the non-final message test.
      await finalToggle.click()
      await botsPage.getByTestId('bot-scroll-bottom').waitFor({ state: 'detached' })
      await expect.poll(async () => (await readTranscriptMetrics()).distanceFromBottom).toBeLessThanOrEqual(4)

      // 3. Expanding a visible non-final collapsed message while pinned at bottom preserves scrollTop & no yank.
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${nonFinalBotId}"] button.og-bots__row-btn`).click()
      await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Non-Final Anchor Bot' }).waitFor()
      const nonFinalRow = botsPage.locator(`[data-message-id="${visibleNonFinalId}"]`)
      await nonFinalRow.waitFor()
      await expect
        .poll(() => nonFinalRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      await expect.poll(async () => (await readTranscriptMetrics()).distanceFromBottom).toBeLessThanOrEqual(4)
      expect(await botsPage.getByTestId('bot-scroll-bottom').count()).toBe(0)
      const nonFinalToggle = nonFinalRow.getByTestId('bot-message-collapse-toggle')
      const beforeNonFinalRect = await botsPage.evaluate((msgId) => {
        const scroller = document.querySelector<HTMLElement>('[data-testid="bot-transcript"]')!
        const row = document.querySelector<HTMLElement>(`[data-message-id="${msgId}"]`)!
        const btn = row.querySelector<HTMLElement>('[data-testid="bot-message-collapse-toggle"]')!
        const sr = scroller.getBoundingClientRect()
        const br = btn.getBoundingClientRect()
        return { visibleInViewport: br.top >= sr.top && br.bottom <= sr.bottom, rowTop: row.getBoundingClientRect().top }
      }, visibleNonFinalId)
      expect(beforeNonFinalRect.visibleInViewport).toBe(true)
      const beforeNonFinalExpand = await readTranscriptMetrics()
      await nonFinalToggle.click()
      await expect
        .poll(() => nonFinalRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      await botsPage.getByTestId('bot-scroll-bottom').waitFor()
      await botsPage.waitForTimeout(280)
      const afterNonFinalExpand = await readTranscriptMetrics()
      expect(Math.abs(afterNonFinalExpand.scrollTop - beforeNonFinalExpand.scrollTop)).toBeLessThanOrEqual(2)
      expect(afterNonFinalExpand.distanceFromBottom).toBeGreaterThan(250)
      // Collapse non-final message back -> returns cleanly to pinned bottom.
      await nonFinalToggle.click()
      await botsPage.getByTestId('bot-scroll-bottom').waitFor({ state: 'detached' })
      await expect.poll(async () => (await readTranscriptMetrics()).distanceFromBottom).toBeLessThanOrEqual(4)

      // Return to Scroll Anchor Bot for unpinned/tall, post-streaming grace, and drawer checks.
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${mainId}"] button.og-bots__row-btn`).click()
      await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Scroll Anchor Bot' }).waitFor()
      await expect.poll(async () => (await readTranscriptMetrics()).distanceFromBottom).toBeLessThanOrEqual(4)

      // 4. While scrolled up (unpinned), toggling a tall (>viewport) middle message preserves reading anchor & scrollTop.
      const middleRow = botsPage.locator(`[data-message-id="${middleTallId}"]`)
      await botsPage.getByTestId('bot-transcript').evaluate((el) => {
        el.scrollTop = Math.max(0, el.scrollHeight * 0.45)
      })
      await middleRow.scrollIntoViewIfNeeded()
      await expect
        .poll(() => middleRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      await botsPage.getByTestId('bot-scroll-bottom').waitFor()
      // Allow virtualizer overscan measurements from the jump to settle before toggling.
      await botsPage.waitForTimeout(180)
      const middleToggle = middleRow.getByTestId('bot-message-collapse-toggle')
      await middleToggle.scrollIntoViewIfNeeded()
      await botsPage.waitForTimeout(80)

      const readMiddleAnchor = () =>
        botsPage.evaluate((msgId) => {
          const scroller = document.querySelector<HTMLElement>('[data-testid="bot-transcript"]')!
          const row = document.querySelector<HTMLElement>(`[data-message-id="${msgId}"]`)!
          return {
            scrollTop: scroller.scrollTop,
            scrollHeight: scroller.scrollHeight,
            distanceFromBottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
            rowViewportTop: row.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
          }
        }, middleTallId)

      const beforeMiddleExpand = await readMiddleAnchor()
      expect(beforeMiddleExpand.distanceFromBottom).toBeGreaterThan(200)
      await middleToggle.click()
      await expect
        .poll(() => middleRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      await botsPage.waitForTimeout(260)
      const afterMiddleExpand = await readMiddleAnchor()
      expect(Math.abs(afterMiddleExpand.rowViewportTop - beforeMiddleExpand.rowViewportTop)).toBeLessThanOrEqual(2)
      expect(Math.abs(afterMiddleExpand.scrollTop - beforeMiddleExpand.scrollTop)).toBeLessThanOrEqual(2)
      expect(afterMiddleExpand.scrollHeight).toBeGreaterThan(beforeMiddleExpand.scrollHeight + 400)
      expect(await botsPage.getByTestId('bot-scroll-bottom').isVisible()).toBe(true)

      // Scroll down to the Show less button of the now-tall (>viewport) expanded message, then collapse:
      // scrollTop must be preserved (clamped only if maxScroll shrinks below scrollTop).
      await middleToggle.scrollIntoViewIfNeeded()
      await botsPage.waitForTimeout(100)
      const beforeMiddleCollapse = await readTranscriptMetrics()
      await middleToggle.click()
      await expect
        .poll(() => middleRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      await botsPage.waitForTimeout(260)
      const afterMiddleCollapse = await readTranscriptMetrics()
      const expectedMaxScrollAfter = Math.max(0, afterMiddleCollapse.scrollHeight - afterMiddleCollapse.clientHeight)
      const expectedScrollAfterCollapse = Math.min(beforeMiddleCollapse.scrollTop, expectedMaxScrollAfter)
      expect(Math.abs(afterMiddleCollapse.scrollTop - expectedScrollAfterCollapse)).toBeLessThanOrEqual(2)

      // 5. Post-streaming grace window (<220ms): stream a long reply, let streaming-completion
      //    auto-collapse keep transcript pinned at bottom, then IMMEDIATELY click Show more.
      if (await botsPage.getByTestId('bot-scroll-bottom').isVisible()) {
        await botsPage.getByTestId('bot-scroll-bottom').click()
        await botsPage.getByTestId('bot-scroll-bottom').waitFor({ state: 'detached' })
      }
      await botsPage.getByTestId('bot-input').fill('Stream a very long response now')
      await botsPage.getByTestId('bot-send').click()
      await ai.waitForStreamStarted()

      const streamingRow = botsPage.getByTestId('bot-message-assistant').last()
      await expect.poll(() => streamingRow.textContent()).toContain('Desktop streamed item 24')
      expect(await streamingRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed')).toBe(
        'false',
      )

      // Release stream finish -> automatic collapse must keep transcript pinned at bottom.
      ai.releaseStreamFinish()
      const streamedToggle = streamingRow.getByTestId('bot-message-collapse-toggle')
      await streamedToggle.waitFor()
      await expect.poll(async () => (await readTranscriptMetrics()).distanceFromBottom).toBeLessThanOrEqual(4)
      const beforeImmediateExpand = await readTranscriptMetrics()

      // Immediately activate Show more inside the 220ms LAYOUT_SYNC_GRACE_MS window!
      await streamedToggle.click()
      await expect
        .poll(() => streamingRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      await botsPage.getByTestId('bot-scroll-bottom').waitFor()
      await botsPage.waitForTimeout(340)
      const afterImmediateExpand = await readTranscriptMetrics()
      expect(Math.abs(afterImmediateExpand.scrollTop - beforeImmediateExpand.scrollTop)).toBeLessThanOrEqual(2)
      expect(afterImmediateExpand.distanceFromBottom).toBeGreaterThan(300)
      expect(await botsPage.getByTestId('bot-scroll-bottom').isVisible()).toBe(true)

      // 6. Desktop read-only Team participant transcript drawer parity (`BotMembersView.tsx`).
      await botsPage.getByTestId('bot-members-toggle').click()
      await botsPage.getByTestId('bot-members-view').waitFor()
      await botsPage
        .locator(`[data-testid="bot-team-participant"][data-bot-id="${subId}"]`)
        .getByTestId('team-member-transcript')
        .click()
      const drawer = botsPage.getByTestId('bot-team-transcript-drawer')
      await drawer.waitFor()
      const drawerMsg = drawer.locator(`[data-message-id="${drawerFinalLongId}"]`)
      await drawerMsg.waitFor()
      await expect
        .poll(() => drawerMsg.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')

      const readDrawerMetrics = () =>
        drawer.getByTestId('bot-team-drawer-messages').evaluate((el) => ({
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          distanceFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
        }))

      await expect.poll(async () => (await readDrawerMetrics()).distanceFromBottom).toBeLessThanOrEqual(4)
      expect(await drawer.getByTestId('bot-scroll-bottom').count()).toBe(0)

      const beforeDrawerExpand = await readDrawerMetrics()
      expect(beforeDrawerExpand.scrollTop).toBeGreaterThan(100)
      const drawerToggle = drawerMsg.getByTestId('bot-message-collapse-toggle')
      await drawerToggle.click()
      await expect
        .poll(() => drawerMsg.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      await drawer.getByTestId('bot-scroll-bottom').waitFor()
      await botsPage.waitForTimeout(300)

      const afterDrawerExpand = await readDrawerMetrics()
      expect(Math.abs(afterDrawerExpand.scrollTop - beforeDrawerExpand.scrollTop)).toBeLessThanOrEqual(2)
      expect(afterDrawerExpand.distanceFromBottom).toBeGreaterThan(250)
      expect(await drawer.getByTestId('bot-scroll-bottom').isVisible()).toBe(true)

      // Drawer Show less round-trip preserves scrollTop and re-pins.
      await drawerToggle.click()
      await expect
        .poll(() => drawerMsg.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      await drawer.getByTestId('bot-scroll-bottom').waitFor({ state: 'detached' })
      const afterDrawerCollapse = await readDrawerMetrics()
      expect(Math.abs(afterDrawerCollapse.scrollTop - beforeDrawerExpand.scrollTop)).toBeLessThanOrEqual(2)
      expect(afterDrawerCollapse.distanceFromBottom).toBeLessThanOrEqual(4)
    },
    120_000,
  )

  test(
    'Remote Web E2E (Issue #229): preserves transcript scroll position on Show more / Show less across desktop, mobile, and WebKit viewports including post-streaming grace window with zero CSP violations',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-collapse-scroll-rw-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const controlled = createControlledRemoteStreamBackend()
      const dbPath = path.join(dataDir, 'bots.sqlite')
      const seed = openBotsDb(dbPath)
      const baseTs = 1_700_000_000_000
      let middleLongId: number
      let finalLongId: number
      try {
        seed.insertBot({
          id: 'bot-rw-229',
          name: 'Remote Scroll Anchor Bot',
          parentBotId: null,
          createdAt: baseTs,
          updatedAt: baseTs,
          about: 'Remote Web Issue #229 scroll preservation bot.',
          model: { provider: REMOTE_MODEL.provider, id: REMOTE_MODEL.id },
          reasoningEffort: null,
          settings: defaultBotSettings(),
          piSessionFile: null,
          greeted: true,
          lastMessage: 'Ready',
          lastMessageAt: baseTs + 90_000,
          unread: 0,
        })
        for (let i = 1; i <= 18; i++) {
          seed.insertMessage(
            'bot-rw-229',
            { kind: 'user', text: `Remote history user #${i}`, origin: { kind: 'user' } },
            baseTs + i * 2000,
          )
          seed.insertMessage(
            'bot-rw-229',
            { kind: 'assistant', text: `Remote history reply #${i} with body text.`, thinking: '', streaming: false },
            baseTs + i * 2000 + 500,
          )
        }
        middleLongId = seed.insertMessage(
          'bot-rw-229',
          { kind: 'assistant', text: makeVeryTallMarkdown('RW_MIDDLE', 64), thinking: '', streaming: false },
          baseTs + 40_000,
        )
        for (let i = 19; i <= 24; i++) {
          seed.insertMessage(
            'bot-rw-229',
            { kind: 'user', text: `Remote recent user #${i}`, origin: { kind: 'user' } },
            baseTs + 40_000 + i * 1000,
          )
          seed.insertMessage(
            'bot-rw-229',
            { kind: 'assistant', text: `Remote recent reply #${i}`, thinking: '', streaming: false },
            baseTs + 40_000 + i * 1000 + 300,
          )
        }
        finalLongId = seed.insertMessage(
          'bot-rw-229',
          { kind: 'assistant', text: makeVeryTallMarkdown('RW_FINAL', 68), thinking: '', streaming: false },
          baseTs + 88_000,
        )
      } finally {
        seed.close()
      }

      const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
      const eventBus = createEventBus({ sharedDb })
      const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })
      const bots = createBotsApi({
        dataDir: () => dataDir,
        backend: controlled.backend,
        eventBus,
        queues,
        emitEvent: () => undefined,
      })

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        webDistDir: path.join(buildDir, 'remote-web'),
        bots: bots.api,
        getBotHomeDir: (botId) => bots.getBotContext(botId)?.homeDir ?? null,
        getMessageCollapseMaxLines: () => bots.getMessageCollapseMaxLines(),
        eventBus,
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
      const { apiKey: key } = await server.api.generateApiKey()
      expect(status.running).toBe(true)
      const baseUrl = `http://127.0.0.1:${status.port}`

      const verifySurface = async (
        engine: 'chromium-desktop' | 'chromium-mobile' | 'webkit-mobile',
        runStreamingGraceCheck: boolean,
      ) => {
        const isWebKit = engine === 'webkit-mobile'
        const isMobile = engine !== 'chromium-desktop'
        const viewport = isMobile ? { width: 390, height: 844 } : { width: 1280, height: 800 }

        const activeBrowser = isWebKit
          ? await webkit.launch({ executablePath: resolveOptionalWebKitExecutable()! })
          : await chromium.launch()
        try {
          const context = await activeBrowser.newContext({ viewport })
          const page = await context.newPage()
          const cspErrors: string[] = []
          page.on('console', (msg) => {
            if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
              cspErrors.push(msg.text())
            }
          })
          await page.addInitScript(() => {
            ;(window as unknown as { __cspViolations: string[] }).__cspViolations = []
            window.addEventListener('securitypolicyviolation', (ev) => {
              ;(window as unknown as { __cspViolations: string[] }).__cspViolations.push(
                `${ev.violatedDirective}:${ev.blockedURI}`,
              )
            })
          })

          await page.goto(baseUrl)
          await page.getByTestId('remote-login-key').fill(key)
          await page.getByTestId('remote-login-submit').click()
          await page.locator('[data-testid="bot-row"][data-bot-id="bot-rw-229"]').waitFor()
          await page.locator('[data-testid="bot-row"][data-bot-id="bot-rw-229"] button.rw-bot-row__btn').click()
          await page.getByTestId('bot-transcript-list').waitFor()

          const readMetrics = () =>
            page.getByTestId('bot-transcript').evaluate((el) => ({
              scrollTop: el.scrollTop,
              scrollHeight: el.scrollHeight,
              clientHeight: el.clientHeight,
              distanceFromBottom: el.scrollHeight - el.scrollTop - el.clientHeight,
            }))

          const finalRow = page.locator(`[data-message-id="${finalLongId}"]`)
          await finalRow.waitFor()
          await expect
            .poll(() => finalRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
            .toBe('true')
          await expect.poll(async () => (await readMetrics()).distanceFromBottom).toBeLessThanOrEqual(4)
          expect(await page.getByTestId('bot-scroll-bottom').count()).toBe(0)

          // 1. Pinned at bottom -> Show more preserves scrollTop and surfaces Scroll to latest.
          const beforeExpand = await readMetrics()
          expect(beforeExpand.scrollTop).toBeGreaterThan(200)
          const finalToggle = finalRow.getByTestId('bot-message-collapse-toggle')
          await finalToggle.click()
          await expect
            .poll(() => finalRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
            .toBe('false')
          await page.getByTestId('bot-scroll-bottom').waitFor()
          await page.waitForTimeout(320)
          const afterExpand = await readMetrics()
          expect(Math.abs(afterExpand.scrollTop - beforeExpand.scrollTop)).toBeLessThanOrEqual(2)
          expect(afterExpand.distanceFromBottom).toBeGreaterThan(250)

          // 2. Show less round-trip -> preserves scrollTop & re-pins.
          await finalToggle.click()
          await expect
            .poll(() => finalRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
            .toBe('true')
          await page.getByTestId('bot-scroll-bottom').waitFor({ state: 'detached' })
          await page.waitForTimeout(260)
          const afterCollapse = await readMetrics()
          expect(Math.abs(afterCollapse.scrollTop - beforeExpand.scrollTop)).toBeLessThanOrEqual(2)
          expect(afterCollapse.distanceFromBottom).toBeLessThanOrEqual(4)

          // 3. Keyboard Enter -> preserves scrollTop & shows Scroll to latest; Space collapses back.
          if (!isWebKit) {
            await finalToggle.focus()
            await page.keyboard.press('Enter')
            await expect
              .poll(() => finalRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
              .toBe('false')
            await page.getByTestId('bot-scroll-bottom').waitFor()
            await page.waitForTimeout(240)
            const afterKbExpand = await readMetrics()
            expect(Math.abs(afterKbExpand.scrollTop - beforeExpand.scrollTop)).toBeLessThanOrEqual(2)

            await finalToggle.focus()
            await page.keyboard.press('Space')
            await expect
              .poll(() => finalRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
              .toBe('true')
            await page.getByTestId('bot-scroll-bottom').waitFor({ state: 'detached' })
          }

          // 4. Unpinned toggle on middle tall message preserves visible reading anchor & scrollTop.
          const middleRow = page.locator(`[data-message-id="${middleLongId}"]`)
          await page.getByTestId('bot-transcript').evaluate((el) => {
            el.scrollTop = Math.max(0, el.scrollHeight * 0.45)
          })
          await middleRow.scrollIntoViewIfNeeded()
          await expect
            .poll(() => middleRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
            .toBe('true')
          await page.getByTestId('bot-scroll-bottom').waitFor()
          // Allow virtualizer overscan measurements from the jump to settle before toggling.
          await page.waitForTimeout(150)
          const middleToggle = middleRow.getByTestId('bot-message-collapse-toggle')
          await middleToggle.scrollIntoViewIfNeeded()
          await page.waitForTimeout(80)
          const beforeMiddleAnchor = await page.evaluate((msgId) => {
            const scroller = document.querySelector<HTMLElement>('[data-testid="bot-transcript"]')!
            const row = document.querySelector<HTMLElement>(`[data-message-id="${msgId}"]`)!
            return {
              scrollTop: scroller.scrollTop,
              rowViewportTop: row.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
            }
          }, middleLongId)
          await middleToggle.click()
          await expect
            .poll(() => middleRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
            .toBe('false')
          await page.waitForTimeout(260)
          const afterMiddleAnchor = await page.evaluate((msgId) => {
            const scroller = document.querySelector<HTMLElement>('[data-testid="bot-transcript"]')!
            const row = document.querySelector<HTMLElement>(`[data-message-id="${msgId}"]`)!
            return {
              scrollTop: scroller.scrollTop,
              rowViewportTop: row.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
            }
          }, middleLongId)
          // Visible reading anchor (row's position inside the viewport) must remain stationary!
          expect(
            Math.abs(afterMiddleAnchor.rowViewportTop - beforeMiddleAnchor.rowViewportTop),
            `middle anchor (${engine}): before=${JSON.stringify(beforeMiddleAnchor)} after=${JSON.stringify(afterMiddleAnchor)}`,
          ).toBeLessThanOrEqual(2)
          expect(
            Math.abs(afterMiddleAnchor.scrollTop - beforeMiddleAnchor.scrollTop),
            `middle scrollTop (${engine}): before=${JSON.stringify(beforeMiddleAnchor)} after=${JSON.stringify(afterMiddleAnchor)}`,
          ).toBeLessThanOrEqual(2)
          // Scroll down to Show less on the expanded tall message and collapse cleanly.
          await middleToggle.scrollIntoViewIfNeeded()
          await page.waitForTimeout(100)
          const beforeMiddleCollapse = await readMetrics()
          await middleToggle.click()
          await expect
            .poll(() => middleRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
            .toBe('true')
          await page.waitForTimeout(220)
          const afterMiddleCollapse = await readMetrics()
          const expectedMaxAfter = Math.max(0, afterMiddleCollapse.scrollHeight - afterMiddleCollapse.clientHeight)
          const expectedScrollAfter = Math.min(beforeMiddleCollapse.scrollTop, expectedMaxAfter)
          expect(Math.abs(afterMiddleCollapse.scrollTop - expectedScrollAfter)).toBeLessThanOrEqual(2)

          // 5. Post-streaming grace window (<220ms): stream a long reply, verify auto-collapse stays
          //    pinned, then immediately click Show more and verify scrollTop stays preserved.
          if (runStreamingGraceCheck) {
            if (await page.getByTestId('bot-scroll-bottom').isVisible()) {
              await page.getByTestId('bot-scroll-bottom').click()
              await page.getByTestId('bot-scroll-bottom').waitFor({ state: 'detached' })
            }
            await expect.poll(async () => (await readMetrics()).distanceFromBottom).toBeLessThanOrEqual(4)
            await page.getByTestId('bot-input').fill('Stream remote long reply for grace test')
            await page.getByTestId('bot-send').click()
            await controlled.waitForStreamStarted()
            const streamingBubble = page.getByTestId('bot-message-assistant').last()
            await expect.poll(() => streamingBubble.textContent()).toContain('Streamed item 18')

            controlled.releaseStreamFinish()
            const streamedToggle = streamingBubble.getByTestId('bot-message-collapse-toggle')
            await streamedToggle.waitFor()
            await expect.poll(async () => (await readMetrics()).distanceFromBottom).toBeLessThanOrEqual(4)
            const beforeGraceExpand = await readMetrics()

            await streamedToggle.click()
            await expect
              .poll(() => streamingBubble.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
              .toBe('false')
            await page.getByTestId('bot-scroll-bottom').waitFor()
            await page.waitForTimeout(340)
            const afterGraceExpand = await readMetrics()
            expect(Math.abs(afterGraceExpand.scrollTop - beforeGraceExpand.scrollTop)).toBeLessThanOrEqual(2)
            expect(afterGraceExpand.distanceFromBottom).toBeGreaterThan(100)
          }

          const cspCheck = await page.evaluate(() => ({
            nonVlistInlineStyles:
              document.querySelector('.rw-main')?.querySelectorAll(':not(.og-vlist)[style]').length ?? 0,
            cspViolations: (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
            overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          }))
          expect(cspCheck.nonVlistInlineStyles).toBe(0)
          expect(cspCheck.cspViolations).toEqual([])
          expect(cspErrors).toEqual([])
          expect(cspCheck.overflowX).toBe(false)
        } finally {
          await activeBrowser.close()
        }
      }

      // Verify desktop Chromium, narrow mobile Chromium, and real WebKit mobile (when installed).
      await verifySurface('chromium-desktop', false)
      await verifySurface('chromium-mobile', false)
      const webkitExe = resolveOptionalWebKitExecutable()
      expect(webkitExe).not.toBeNull()
      await verifySurface('webkit-mobile', true)
    },
    180_000,
  )

  test(
    'Desktop E2E (Issue #242): Preferences › Bots › Chat validates, saves 0/custom/Reset, persists across restart, and live-updates dedicated Bots window and Team drawer without reload',
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-collapse-prefs-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      const readStoredCollapseMaxLines = async (targetPage: LaunchedApp['page']): Promise<number> => {
        const res = (await targetPage.evaluate(() => window.opengit.invoke('app.getSettings', []))) as {
          ok: boolean
          value: { bots: { messageCollapseMaxLines: number } }
        }
        expect(res.ok).toBe(true)
        return res.value.bots.messageCollapseMaxLines
      }

      const openBotsChatTab = async (targetPage: LaunchedApp['page']) => {
        await targetPage.getByRole('button', { name: 'Preferences' }).first().click()
        await targetPage.getByTestId('preferences').waitFor()
        await targetPage.getByRole('button', { name: 'Bots', exact: true }).click()
        await targetPage.getByTestId('preferences-bots').waitFor()
        await targetPage.getByTestId('bots-tab-chat').click()
        const panel = targetPage.getByTestId('bots-tabpanel-chat')
        await panel.waitFor({ state: 'visible' })
        return panel
      }

      app = await launchApp({ userDataDir })
      let { page } = app
      await page.getByTestId('welcome-view').waitFor()

      // Fresh profile defaults to 30 visual lines.
      expect(await readStoredCollapseMaxLines(page)).toBe(30)

      // Seed a top-level bot + direct sub-bot with 20-line and 38-line messages.
      const createdMain = (await page.evaluate(() =>
        window.opengit.invoke('bots.create', [{ name: 'Prefs Bot', about: 'Collapse prefs bot.' }]),
      )) as { ok: boolean; value: { id: string } }
      expect(createdMain.ok).toBe(true)
      const mainId = createdMain.value.id

      const createdSub = (await page.evaluate(
        (parentBotId: string) =>
          window.opengit.invoke('bots.create', [{ name: 'Prefs Sub', about: 'Sub bot.', parentBotId }]),
        mainId,
      )) as { ok: boolean; value: { id: string } }
      expect(createdSub.ok).toBe(true)
      const subId = createdSub.value.id

      const db = openBotsDb(path.join(userDataDir, 'bots.sqlite'))
      const baseTs = 1_700_000_000_000
      let mediumMsgId: number
      let longMsgId: number
      let subMediumMsgId: number
      try {
        mediumMsgId = db.insertMessage(
          mainId,
          { kind: 'assistant', text: makeLongMarkdownWithLinks('MED20', 14), thinking: '', streaming: false },
          baseTs + 1000,
        )
        longMsgId = db.insertMessage(
          mainId,
          { kind: 'assistant', text: makeLongMarkdownWithLinks('LONG38', 34), thinking: '', streaming: false },
          baseTs + 2000,
        )
        subMediumMsgId = db.insertMessage(
          subId,
          { kind: 'assistant', text: makeLongMarkdownWithLinks('SUB20', 14), thinking: '', streaming: false },
          baseTs + 3000,
        )
      } finally {
        db.close()
      }

      // Open Preferences › Bots › Chat in main window.
      let panel = await openBotsChatTab(page)
      let input = page.getByTestId('bots-message-collapse-max-lines')
      let resetBtn = page.getByTestId('bots-message-collapse-max-lines-reset')

      expect(await input.inputValue()).toBe('30')
      expect(await input.getAttribute('placeholder')).toBe('30')
      expect(await panel.textContent()).toContain('0 for unlimited')
      expect(await resetBtn.isDisabled()).toBe(true)
      expect(await page.getByTestId('bots-message-collapse-max-lines-status').count()).toBe(0)

      // Inline validation rejects invalid values without mutating stored setting.
      for (const invalid of ['', '   ', '-1', '12.5', 'abc', '9007199254740992']) {
        await input.fill(invalid)
        await input.press('Enter')
        await expect.poll(() => input.getAttribute('aria-invalid')).toBe('true')
        await panel.locator('.og-error-text').waitFor({ state: 'visible' })
        expect(await readStoredCollapseMaxLines(page)).toBe(30)
      }

      // Escape reverts draft back to saved value and clears error.
      await input.focus()
      await input.press('Escape')
      expect(await input.inputValue()).toBe('30')
      expect(await input.getAttribute('aria-invalid')).toBeNull()
      expect(await panel.locator('.og-error-text').count()).toBe(0)

      // Open dedicated Bots window side-by-side.
      const botsPage = await openBotsWindow(app)
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${mainId}"] button.og-bots__row-btn`).click()
      await botsPage.getByTestId('bot-transcript-list').waitFor()

      const medRow = botsPage.locator(`[data-message-id="${mediumMsgId}"]`)
      const longRow = botsPage.locator(`[data-message-id="${longMsgId}"]`)

      // At default 30: ~20-line message is uncollapsed; ~40-line message is collapsed with bottom link clipped.
      await expect
        .poll(() => medRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      expect(await medRow.getByTestId('bot-message-collapse-toggle').count()).toBe(0)
      await expect
        .poll(() => longRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      expect(
        await longRow.evaluate((el) =>
          el.querySelector<HTMLAnchorElement>('a[href*="long38-bottom"]')?.getAttribute('tabindex'),
        ),
      ).toBe('-1')

      // Lower threshold live to 8 lines -> dedicated Bots window updates IMMEDIATELY without reload.
      await input.fill('8')
      await input.press('Enter')
      await expect.poll(() => readStoredCollapseMaxLines(page)).toBe(8)
      expect(await resetBtn.isDisabled()).toBe(false)

      await expect
        .poll(() => medRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      expect(await medRow.getByTestId('bot-message-collapse-toggle').isVisible()).toBe(true)
      const medMetricsAt8 = await medRow.evaluate((el) => {
        const vp = el.querySelector<HTMLElement>('.og-msg-collapse__viewport')!
        const cs = getComputedStyle(vp)
        return { lh: parseFloat(cs.lineHeight), vpHeight: vp.getBoundingClientRect().height }
      })
      expect(medMetricsAt8.vpHeight).toBeLessThanOrEqual(8 * medMetricsAt8.lh + 4)

      // Team participant drawer also applies the live threshold of 8 lines.
      await botsPage.getByTestId('bot-members-toggle').click()
      await botsPage.getByTestId('bot-members-view').waitFor()
      await botsPage
        .locator(`[data-testid="bot-team-participant"][data-bot-id="${subId}"]`)
        .getByTestId('team-member-transcript')
        .click()
      const drawer = botsPage.getByTestId('bot-team-transcript-drawer')
      await drawer.waitFor()
      const subMedRow = drawer.locator(`[data-message-id="${subMediumMsgId}"]`)
      await expect
        .poll(() => subMedRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')

      // Set threshold to 0 (unlimited / collapsing disabled) -> live-uncollapses drawer AND main chat, restores focusables.
      await input.fill('0')
      await input.press('Enter')
      await expect.poll(() => readStoredCollapseMaxLines(page)).toBe(0)
      await page.getByTestId('bots-message-collapse-max-lines-status').waitFor({ state: 'visible' })
      expect(await page.getByTestId('bots-message-collapse-max-lines-status').textContent()).toBe(
        'Unlimited (collapsing disabled)',
      )

      await expect
        .poll(() => subMedRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      expect(await subMedRow.getByTestId('bot-message-collapse-toggle').count()).toBe(0)

      // Close drawer and return to chat view -> both messages uncollapsed, zero toggles, bottom link restored.
      await botsPage.keyboard.press('Escape')
      await botsPage.getByTestId('bot-members-toggle').click()
      await botsPage.getByTestId('bot-transcript-list').waitFor()
      await expect
        .poll(() => medRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      await expect
        .poll(() => longRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      expect(await botsPage.getByTestId('bot-message-collapse-toggle').count()).toBe(0)
      const restoredFocusables = await longRow.evaluate((el) => ({
        bottomTab: el.querySelector<HTMLAnchorElement>('a[href*="long38-bottom"]')?.getAttribute('tabindex'),
        bottomAria: el.querySelector<HTMLAnchorElement>('a[href*="long38-bottom"]')?.getAttribute('aria-hidden'),
        copyTab: el.querySelector<HTMLButtonElement>('[data-testid="markdown-code-copy"]')?.getAttribute('tabindex'),
      }))
      expect(restoredFocusables).toEqual({ bottomTab: null, bottomAria: null, copyTab: null })

      // Restart Electron app and verify 0 persists in settings.json, API, and Preferences UI.
      await app.close()
      app = null
      await releaseDataFolder(userDataDir)

      const storedUnlimited = JSON.parse(await fs.readFile(path.join(userDataDir, 'settings.json'), 'utf8')) as {
        bots?: { messageCollapseMaxLines?: number }
      }
      expect(storedUnlimited.bots?.messageCollapseMaxLines).toBe(0)

      app = await launchApp({ userDataDir })
      page = app.page
      await page.getByTestId('welcome-view').waitFor()
      expect(await readStoredCollapseMaxLines(page)).toBe(0)

      panel = await openBotsChatTab(page)
      input = page.getByTestId('bots-message-collapse-max-lines')
      resetBtn = page.getByTestId('bots-message-collapse-max-lines-reset')
      expect(await input.inputValue()).toBe('0')
      await page.getByTestId('bots-message-collapse-max-lines-status').waitFor({ state: 'visible' })
      expect(await resetBtn.isDisabled()).toBe(false)

      // Open Bots window -> still 0 (zero toggles), then Reset restores 30 live!
      const botsPage2 = await openBotsWindow(app)
      await botsPage2.locator(`[data-testid="bot-row"][data-bot-id="${mainId}"] button.og-bots__row-btn`).click()
      await botsPage2.getByTestId('bot-transcript-list').waitFor()
      expect(await botsPage2.getByTestId('bot-message-collapse-toggle').count()).toBe(0)

      await resetBtn.click()
      await expect.poll(() => readStoredCollapseMaxLines(page)).toBe(30)
      expect(await input.inputValue()).toBe('30')
      expect(await page.getByTestId('bots-message-collapse-max-lines-status').count()).toBe(0)
      expect(await resetBtn.isDisabled()).toBe(true)

      const medRow2 = botsPage2.locator(`[data-message-id="${mediumMsgId}"]`)
      const longRow2 = botsPage2.locator(`[data-message-id="${longMsgId}"]`)
      await expect
        .poll(() => longRow2.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      await expect
        .poll(() => medRow2.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      expect(await medRow2.getByTestId('bot-message-collapse-toggle').count()).toBe(0)
    },
    120_000,
  )

  test(
    'Remote Web E2E (Issue #242): applies initial configured threshold from GET /api/bots and live SSE bots:settings updates (custom N -> 0 unlimited -> 30) without reload or CSP violations',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-collapse-rw-242-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const controlled = createControlledRemoteStreamBackend()
      const dbPath = path.join(dataDir, 'bots.sqlite')
      const seed = openBotsDb(dbPath)
      const baseTs = 1_700_000_000_000
      let medId: number
      let longId: number
      try {
        seed.insertBot({
          id: 'bot-rw-242',
          name: 'Remote Live Threshold Bot',
          parentBotId: null,
          createdAt: baseTs,
          updatedAt: baseTs,
          about: 'Remote live collapse threshold test bot.',
          model: { provider: REMOTE_MODEL.provider, id: REMOTE_MODEL.id },
          reasoningEffort: null,
          settings: defaultBotSettings(),
          piSessionFile: null,
          greeted: true,
          lastMessage: 'Ready',
          lastMessageAt: baseTs + 10_000,
          unread: 0,
        })
        medId = seed.insertMessage(
          'bot-rw-242',
          { kind: 'assistant', text: makeLongMarkdownWithLinks('RWMED', 14), thinking: '', streaming: false },
          baseTs + 1000,
        )
        longId = seed.insertMessage(
          'bot-rw-242',
          { kind: 'assistant', text: makeLongMarkdownWithLinks('RWLONG', 34), thinking: '', streaming: false },
          baseTs + 2000,
        )
      } finally {
        seed.close()
      }

      const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
      const eventBus = createEventBus({ sharedDb })
      const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })
      const bots = createBotsApi({
        dataDir: () => dataDir,
        backend: controlled.backend,
        eventBus,
        queues,
        initialBotsSettings: { ...DEFAULT_BOTS_SETTINGS, messageCollapseMaxLines: 10 },
        emitEvent: () => undefined,
      })

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        webDistDir: path.join(buildDir, 'remote-web'),
        bots: bots.api,
        getBotHomeDir: (botId) => bots.getBotContext(botId)?.homeDir ?? null,
        getMessageCollapseMaxLines: () => bots.getMessageCollapseMaxLines(),
        eventBus,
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
      const { apiKey: key } = await server.api.generateApiKey()
      const baseUrl = `http://127.0.0.1:${status.port}`

      browser = await chromium.launch()
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const page = await context.newPage()

      const cspErrors: string[] = []
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
          cspErrors.push(msg.text())
        }
      })
      await page.addInitScript(() => {
        ;(window as unknown as { __cspViolations: string[] }).__cspViolations = []
        window.addEventListener('securitypolicyviolation', (ev) => {
          ;(window as unknown as { __cspViolations: string[] }).__cspViolations.push(
            `${ev.violatedDirective}:${ev.blockedURI}`,
          )
        })
      })

      await page.goto(baseUrl)
      await page.getByTestId('remote-login-key').fill(key)
      await page.getByTestId('remote-login-submit').click()
      await page.locator('[data-testid="bot-row"][data-bot-id="bot-rw-242"] button.rw-bot-row__btn').click()
      await page.getByTestId('bot-transcript-list').waitFor()

      const medRow = page.locator(`[data-message-id="${medId}"]`)
      const longRow = page.locator(`[data-message-id="${longId}"]`)

      // 1. Initial load uses configured 10-line threshold from GET /api/bots -> both messages collapse to <=10lh.
      await expect
        .poll(() => medRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      await expect
        .poll(() => longRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      const medMetricsAt10 = await medRow.evaluate((el) => {
        const vp = el.querySelector<HTMLElement>('.og-msg-collapse__viewport')!
        const cs = getComputedStyle(vp)
        return {
          lh: parseFloat(cs.lineHeight),
          vpHeight: vp.getBoundingClientRect().height,
          cssVar: document.documentElement.style.getPropertyValue('--og-msg-collapse-max-height'),
          bottomTab: el.querySelector<HTMLAnchorElement>('a[href*="rwmed-bottom"]')?.getAttribute('tabindex'),
        }
      })
      expect(medMetricsAt10.cssVar).toBe('10lh')
      expect(medMetricsAt10.vpHeight).toBeLessThanOrEqual(10 * medMetricsAt10.lh + 4)
      expect(medMetricsAt10.bottomTab).toBe('-1')

      // 2. Live SSE update to 0 (unlimited) -> immediately uncollapses both messages and restores focusables without reload.
      bots.syncBotsSettings({ ...DEFAULT_BOTS_SETTINGS, messageCollapseMaxLines: 0 })
      await expect
        .poll(() => medRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      await expect
        .poll(() => longRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      expect(await page.getByTestId('bot-message-collapse-toggle').count()).toBe(0)
      const afterUnlimited = await medRow.evaluate((el) => ({
        cssVar: document.documentElement.style.getPropertyValue('--og-msg-collapse-max-height'),
        bottomTab: el.querySelector<HTMLAnchorElement>('a[href*="rwmed-bottom"]')?.getAttribute('tabindex'),
        bottomAria: el.querySelector<HTMLAnchorElement>('a[href*="rwmed-bottom"]')?.getAttribute('aria-hidden'),
      }))
      expect(afterUnlimited).toEqual({ cssVar: '', bottomTab: null, bottomAria: null })

      // 3. Live SSE update back to 30 -> ~20-line stays uncollapsed, ~40-line re-collapses at <=30lh.
      bots.syncBotsSettings({ ...DEFAULT_BOTS_SETTINGS, messageCollapseMaxLines: 30 })
      await expect
        .poll(() => longRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('true')
      await expect
        .poll(() => medRow.locator('[data-testid="bot-message-body"]').getAttribute('data-collapsed'))
        .toBe('false')
      expect(await medRow.getByTestId('bot-message-collapse-toggle').count()).toBe(0)
      expect(await longRow.getByTestId('bot-message-collapse-toggle').isVisible()).toBe(true)

      const cspCheck = await page.evaluate(() => ({
        nonVlistInlineStyles:
          document.querySelector('.rw-main')?.querySelectorAll(':not(.og-vlist)[style]').length ?? 0,
        cspViolations: (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      }))
      expect(cspCheck.nonVlistInlineStyles).toBe(0)
      expect(cspCheck.cspViolations).toEqual([])
      expect(cspErrors).toEqual([])
      expect(cspCheck.overflowX).toBe(false)
    },
    120_000,
  )
})
