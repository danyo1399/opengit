/**
 * End-to-end tests for Markdown rendering in system-origin and bot-origin
 * messages (Issue #181):
 * - Desktop Electron E2E: CLI agent watch wake Markdown rendering (headings,
 *   bold, lists, code blocks, external/file/relative links + link context menu,
 *   code-block copy, raw Markdown message copy), background-job wake Markdown,
 *   bot-origin incoming message Markdown with preserved avatar/origin/hop/quote,
 *   plain human/routine/notice preservation, shared read-only Channel
 *   participant transcript drawer parity, and virtualization/layout checks.
 * - Remote Web E2E: CLI agent watch wake & background-job wake Markdown,
 *   bot-origin Markdown with origin chrome, sanitization parity (external
 *   links actionable, file:// and javascript: sanitized, raw HTML inert, zero
 *   CSP violations), raw Markdown Copy, plain human/routine/notice preservation,
 *   preserved line breaks on plain multi-line text, and narrow mobile layout
 *   without overflow or clipping.
 */
import { promises as fs, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import { formatBackgroundJobWakeMessage } from '../src/main/botBackgroundJobs'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import type { AgentModelInfo } from '../src/shared/agentChat'
import { formatCliAgentWatchWakeMessage } from '../src/shared/cliAgentWatches'
import { cleanupFixtures, createFixture } from './fixture'
import { buildDir, launchApp, openBotsWindow, type LaunchedApp } from './harness'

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

function buildWatchWakeMarkdown(fileUrl: string): string {
  return formatCliAgentWatchWakeMessage([
    {
      watchId: 'watch-106',
      botId: 'bot-root',
      cliAgentId: 'cli-106',
      harnessId: 'antigravity',
      agentName: 'Antigravity',
      sessionName: 'issue-106-refinement',
      taskPreview: 'Refine issue #106 scope',
      repoPath: '/tmp/repo',
      worktreePath: '/tmp/repo.worktrees/issue-106-refinement',
      branch: 'issue-106-refinement',
      cwd: '/tmp/repo.worktrees/issue-106-refinement',
      until: 'attention',
      outcome: 'completed',
      triggerReason: 'Turn completed',
      timedOut: false,
      timeoutSeconds: 3600,
      status: 'idle',
      lifecycle: 'idle',
      liveActivity: 'done',
      resumable: true,
      exitCode: null,
      exitReason: null,
      durationMs: 14_200,
      firedAt: 1_700_000_000_000,
      recordingEnabled: true,
      messageCount: 3,
      latestTurnCompletion: null,
      finalAssistantMessage: {
        messageId: 42,
        at: 1_700_000_000_000,
        truncated: false,
        text: [
          '### What Changed',
          '',
          '**Updated scope & metrics:** refined [#106](https://github.com/danyo/opengit/issues/106) and [local report](' +
            fileUrl +
            '#L12) and [home notes](notes.md).',
          '',
          'Unsafe link [blocked](javascript:alert(1)) and literal <script>window.__xss=1</script>.',
          '',
          '```ts',
          'export const watchStatus = "ready-to-merge-very-long-identifier-for-scroll-check-0123456789abcdef"',
          '```',
        ].join('\n'),
      },
    },
  ])
}

function buildBackgroundWakeMarkdown(): string {
  return formatBackgroundJobWakeMessage([
    {
      jobId: 'job-bg-181',
      botId: 'bot-root',
      botName: 'Coordinator',
      command: 'pnpm --filter opengit typecheck',
      cwd: '/tmp/repo',
      state: 'done',
      exitCode: 0,
      signal: null,
      timedOut: false,
      durationMs: 2100,
      finishedAt: 1_700_000_001_000,
      outputPreview: 'BG_WAKE_TYPECHECK_OK',
      outputBytes: 20,
      truncated: false,
      outputPath: null,
      error: null,
      cancelReason: null,
    },
  ])
}

describe('System-origin and bot-origin Markdown E2E (Issue #181)', () => {
  test(
    'Desktop E2E: renders system-origin and bot-origin Markdown with actionable links, raw Copy, plain human/routine/notice, channel drawer parity, and virtualization',
    async () => {
      const fixture = await createFixture(async (f) => {
        await f.write('README.md', '# issue 181 e2e\n')
        f.commit('Initial', '2026-12-29T00:00:00Z')
      })
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-md-origin-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
      const reportFile = path.join(userDataDir, 'report.md')
      writeFileSync(reportFile, '# Report\n')
      const reportFileUrl = pathToFileURL(reportFile).href

      app = await launchApp({ openPath: fixture.dir, userDataDir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()

      // Create root Coordinator bot and a direct Sub Analyst bot via IPC.
      const createdRoot = (await page.evaluate(() =>
        window.opengit.invoke('bots.create', [{ name: 'Coordinator', about: 'Coordinates watches and sub-bots.' }]),
      )) as { ok: boolean; value: { id: string; homeDir: string } }
      expect(createdRoot.ok).toBe(true)
      const rootId = createdRoot.value.id
      const rootHome = createdRoot.value.homeDir
      writeFileSync(path.join(rootHome, 'notes.md'), '# Notes\n')

      const createdSub = (await page.evaluate(
        (parentBotId: string) =>
          window.opengit.invoke('bots.create', [
            { name: 'Analyst', about: 'Direct sub-bot.', parentBotId },
          ]),
        rootId,
      )) as { ok: boolean; value: { id: string; homeDir: string } }
      expect(createdSub.ok).toBe(true)
      const subId = createdSub.value.id

      const watchWakeText = buildWatchWakeMarkdown(reportFileUrl)
      const bgWakeText = buildBackgroundWakeMarkdown()
      const botOriginMdText = [
        '### Direct Review',
        '',
        'Verified **release checks** with `pnpm test` against [#181](https://github.com/danyo/opengit/issues/181).',
        '',
        '```bash',
        'echo "BOT_ORIGIN_CODE_OK"',
        '```',
      ].join('\n')
      const plainMultilineText = 'Status: OK\nTests: 42 passed\nNext: ship'
      const humanRawText = '### Not Heading\n\n**not bold** and [not link](https://example.com)'
      const routineRawText = '### Routine Raw\n\n**not bold** in routine trigger'
      const noticeRawText = 'Compacted **not bold** notice'

      // Seed transcript rows directly in the profile's bots.sqlite (for both root and sub-bot drawer).
      const dbPath = path.join(userDataDir, 'bots.sqlite')
      const db = openBotsDb(dbPath)
      const baseTs = 1_700_000_000_000
      // Seed 24 older filler system messages to exercise transcript virtualization & scroll-to-bottom.
      for (let i = 1; i <= 24; i++) {
        db.insertMessage(
          rootId,
          {
            kind: 'user',
            text: `### Filler Batch ${i}\n\nChecked **item ${i}** with \`cmd-${i}\`.`,
            origin: { kind: 'system', source: 'cli-agent-watch', label: `CLI agent: batch-${i}` },
          },
          baseTs + i * 1000,
        )
      }
      const userMsgId = db.insertMessage(
        rootId,
        { kind: 'user', text: humanRawText, origin: { kind: 'user' } },
        baseTs + 30_000,
      )
      const routineMsgId = db.insertMessage(
        rootId,
        {
          kind: 'user',
          text: routineRawText,
          origin: {
            kind: 'system',
            source: 'routine',
            label: 'Routine: Nightly',
            routineId: 'rt-181',
            routineName: 'Nightly',
            triggerKind: 'manual',
          },
        },
        baseTs + 31_000,
      )
      db.insertMessage(rootId, { kind: 'notice', tone: 'info', text: noticeRawText }, baseTs + 32_000)
      const plainSysId = db.insertMessage(
        rootId,
        {
          kind: 'user',
          text: plainMultilineText,
          origin: { kind: 'system', source: 'channel-settle', label: 'Plain System' },
        },
        baseTs + 33_000,
      )
      const bgSysId = db.insertMessage(
        rootId,
        {
          kind: 'user',
          text: bgWakeText,
          origin: { kind: 'system', source: 'background-job', label: 'Background job' },
        },
        baseTs + 34_000,
      )
      const botOriginId = db.insertMessage(
        rootId,
        {
          kind: 'user',
          text: botOriginMdText,
          origin: { kind: 'bot', botId: subId, botName: 'Analyst' },
          chain: { chainId: 'c-181', hops: 1, path: [subId, rootId] },
          quote: {
            messageId: '77',
            author: 'bot',
            authorBotId: rootId,
            authorBotName: 'Coordinator',
            sourceBotId: subId,
            excerpt: 'Please review the release',
          },
        },
        baseTs + 35_000,
      )
      const watchSysId = db.insertMessage(
        rootId,
        {
          kind: 'user',
          text: watchWakeText,
          origin: {
            kind: 'system',
            source: 'cli-agent-watch',
            label: 'CLI agent: issue-106-refinement',
          },
        },
        baseTs + 36_000,
      )

      // Seed sub-bot transcript for the read-only Channel participant drawer!
      const subSysId = db.insertMessage(
        subId,
        {
          kind: 'user',
          text: watchWakeText,
          origin: {
            kind: 'system',
            source: 'cli-agent-watch',
            label: 'CLI agent: issue-106-refinement',
          },
        },
        baseTs + 40_000,
      )
      const subBotOriginId = db.insertMessage(
        subId,
        {
          kind: 'user',
          text: botOriginMdText,
          origin: { kind: 'bot', botId: rootId, botName: 'Coordinator', channelId: rootId, channelSeq: 2 },
          chain: { chainId: 'c-181-drawer', hops: 1, path: [rootId, subId] },
        },
        baseTs + 41_000,
      )
      db.close()

      // Open Bots window and stub navigator.clipboard.writeText in the Bots renderer so Copy assertions are 100% deterministic.
      const botsPage = await openBotsWindow(app)
      await botsPage.evaluate(() => {
        const copied: string[] = []
        ;(window as unknown as { __copied: string[] }).__copied = copied
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async (text: string) => {
              copied.push(text)
            },
          },
        })
      })

      // Open Coordinator chat.
      const rootRow = botsPage.locator(`[data-testid="bot-row"][data-bot-id="${rootId}"]`)
      await rootRow.waitFor()
      await rootRow.click()
      await botsPage.getByTestId('bot-chat-title').getByText('Coordinator').waitFor()

      // 1. CLI agent watch wake system message renders formatted Markdown DOM (no literal ### / **).
      const watchRow = botsPage.locator(`[data-testid="bot-message-system"][data-message-id="${watchSysId}"]`)
      await watchRow.waitFor()
      expect(await watchRow.getByTestId('bot-message-origin').textContent()).toContain(
        'System · CLI agent: issue-106-refinement',
      )
      expect(await watchRow.locator('h3').textContent()).toBe('What Changed')
      expect(await watchRow.locator('strong').textContent()).toBe('Updated scope & metrics:')
      expect(await watchRow.innerText()).not.toContain('### What Changed')
      expect(await watchRow.innerText()).not.toContain('**Updated scope')
      // Raw HTML/script did not execute
      expect(await botsPage.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined()
      expect(await watchRow.locator('script').count()).toBe(0)
      // Unsafe javascript: link has no href attribute
      const blockedLink = watchRow.locator('a', { hasText: 'blocked' })
      expect(await blockedLink.getAttribute('href')).toBeNull()

      // Click external, file://, and relative links and verify existing handlers receive them.
      const openedLinksFile = path.join(userDataDir, 'opened-links.txt')
      const openedPathsFile = path.join(userDataDir, 'opened-paths.txt')
      await watchRow.locator('a', { hasText: '#106' }).click()
      await expect
        .poll(() => fs.readFile(openedLinksFile, 'utf8').catch(() => ''))
        .toContain('https://github.com/danyo/opengit/issues/106')

      await watchRow.locator('a', { hasText: 'local report' }).click()
      await expect
        .poll(() => fs.readFile(openedPathsFile, 'utf8').catch(() => ''))
        .toContain(reportFile)

      await watchRow.locator('a', { hasText: 'home notes' }).click()
      await expect
        .poll(() => fs.readFile(openedPathsFile, 'utf8').catch(() => ''))
        .toContain(path.join(rootHome, 'notes.md'))

      // Right-click link context menu works cleanly above message actions.
      await watchRow.locator('a', { hasText: '#106' }).click({ button: 'right' })
      const menu = botsPage.getByRole('menu')
      await menu.waitFor()
      expect(await menu.getByRole('menuitem', { name: 'Open link in browser' }).count()).toBe(1)
      expect(await menu.getByRole('menuitem', { name: 'Copy link URL' }).count()).toBe(1)
      expect(await menu.getByRole('menuitem', { name: 'Copy message' }).count()).toBe(1)
      await botsPage.keyboard.press('Escape')

      // Code-block copy copies code; message-level Copy copies raw Markdown source!
      await watchRow.getByTestId('markdown-code-copy').click()
      await expect
        .poll(() => botsPage.evaluate(() => (window as unknown as { __copied: string[] }).__copied.at(-1)))
        .toContain('export const watchStatus')

      await watchRow.getByTestId('bot-copy-btn').click({ force: true })
      await expect
        .poll(() => botsPage.evaluate(() => (window as unknown as { __copied: string[] }).__copied.at(-1)))
        .toBe(watchWakeText)

      // 2. Bot-origin incoming message renders Markdown while preserving avatar, origin, hop, and quote.
      const botOriginRow = botsPage.locator(`[data-testid="bot-message-user"][data-message-id="${botOriginId}"]`)
      await botOriginRow.scrollIntoViewIfNeeded()
      await botOriginRow.waitFor()
      expect(await botOriginRow.getAttribute('data-origin')).toBe('bot')
      expect(await botOriginRow.getByTestId('bot-origin-avatar').count()).toBe(1)
      expect(await botOriginRow.getByTestId('bot-message-origin').textContent()).toContain('from Analyst')
      expect(await botOriginRow.getByTestId('bot-message-origin').textContent()).toContain('hop 1')
      expect(await botOriginRow.getByTestId('bot-message-quote').textContent()).toContain('Please review the release')
      expect(await botOriginRow.locator('h3').textContent()).toBe('Direct Review')
      expect(await botOriginRow.locator('strong').textContent()).toBe('release checks')
      expect(await botOriginRow.locator('code', { hasText: 'pnpm test' }).count()).toBe(1)
      await botOriginRow.getByTestId('bot-copy-btn').click({ force: true })
      await expect
        .poll(() => botsPage.evaluate(() => (window as unknown as { __copied: string[] }).__copied.at(-1)))
        .toBe(botOriginMdText)

      // 3. Background-job wake system message renders Markdown (list, inline code, fenced code block).
      const bgRow = botsPage.locator(`[data-testid="bot-message-system"][data-message-id="${bgSysId}"]`)
      await bgRow.scrollIntoViewIfNeeded()
      await bgRow.waitFor()
      expect(await bgRow.locator('ul li').count()).toBeGreaterThanOrEqual(4)
      expect(await bgRow.locator('code', { hasText: 'job-bg-181' }).count()).toBeGreaterThanOrEqual(1)
      expect(await bgRow.locator('pre').textContent()).toContain('BG_WAKE_TYPECHECK_OK')

      // 4. Plain multi-line system message preserves line breaks via white-space: pre-line.
      const plainSysRow = botsPage.locator(`[data-testid="bot-message-system"][data-message-id="${plainSysId}"]`)
      await plainSysRow.scrollIntoViewIfNeeded()
      await plainSysRow.waitFor()
      const plainMetrics = await plainSysRow.locator('.og-markdown p').evaluate((el) => {
        const cs = getComputedStyle(el)
        return { whiteSpace: cs.whiteSpace, height: el.getBoundingClientRect().height }
      })
      expect(plainMetrics.whiteSpace).toBe('pre-line')
      expect(plainMetrics.height).toBeGreaterThan(36)

      // 5. Human user message, routine trigger, and notice remain plain text!
      const userRow = botsPage.locator(`[data-testid="bot-message-user"][data-message-id="${userMsgId}"]`)
      await userRow.scrollIntoViewIfNeeded()
      await userRow.waitFor()
      expect(await userRow.locator('[data-testid="markdown-view"]').count()).toBe(0)
      expect(await userRow.locator('h3, strong, a').count()).toBe(0)
      expect(await userRow.innerText()).toContain('### Not Heading')
      expect(await userRow.innerText()).toContain('**not bold**')

      // Routine triggers are shown when Show thinking & tool calls is toggled on.
      await botsPage.getByTestId('bot-toggle-traces').click()
      const routineRow = botsPage.locator(`[data-testid="bot-routine-trigger"][data-message-id="${routineMsgId}"]`)
      await routineRow.scrollIntoViewIfNeeded()
      await routineRow.locator('summary').click()
      expect(await routineRow.locator('[data-testid="markdown-view"]').count()).toBe(0)
      expect(await routineRow.locator('h3, strong').count()).toBe(0)
      expect(await routineRow.innerText()).toContain('### Routine Raw')

      const noticeRow = botsPage.getByTestId('bot-notice').filter({ hasText: 'Compacted **not bold** notice' })
      await noticeRow.scrollIntoViewIfNeeded()
      expect(await noticeRow.locator('[data-testid="markdown-view"]').count()).toBe(0)
      expect(await noticeRow.locator('strong').count()).toBe(0)

      // 6. Virtualization + scroll-to-bottom check & no horizontal overflow on bubbles!
      const scrollBox = botsPage.locator('.og-bots__transcript')
      await scrollBox.evaluate((el) => {
        el.scrollTop = 0
      })
      const jumpBtn = botsPage.getByTestId('bot-scroll-bottom')
      await jumpBtn.waitFor()
      await jumpBtn.click()
      await expect.poll(() => watchRow.isVisible()).toBe(true)

      const overflowCheck = await watchRow.evaluate((row) => {
        const bubble = row.querySelector('.og-bots__bubble--origin-system') as HTMLElement | null
        const pre = row.querySelector('pre') as HTMLElement | null
        if (!bubble || !pre) return null
        const rowRect = row.getBoundingClientRect()
        const bubbleRect = bubble.getBoundingClientRect()
        return {
          bubbleFitsRow: bubbleRect.right <= rowRect.right + 2,
          preScrollable: pre.scrollWidth >= pre.clientWidth,
        }
      })
      expect(overflowCheck).toEqual({ bubbleFitsRow: true, preScrollable: true })

      // 7. Open Channel view -> click Analyst participant to open read-only transcript drawer (#179)
      await botsPage.getByTestId('bot-channel-toggle').click()
      await botsPage.getByTestId('bot-channel-view').waitFor()
      const analystParticipant = botsPage.locator(`[data-testid="bot-channel-participant"][data-bot-id="${subId}"]`)
      await analystParticipant.waitFor()
      await analystParticipant.locator('button.og-bots__channel-participant-btn').click()

      const drawer = botsPage.getByTestId('bot-channel-transcript-drawer')
      await drawer.waitFor()
      const drawerSysRow = drawer.locator(`[data-testid="bot-message-system"][data-message-id="${subSysId}"]`)
      await drawerSysRow.waitFor()
      expect(await drawerSysRow.locator('h3').textContent()).toBe('What Changed')
      expect(await drawerSysRow.locator('strong').textContent()).toBe('Updated scope & metrics:')
      expect(await drawerSysRow.getByTestId('bot-copy-btn').count()).toBe(1)
      const drawerOverflow = await drawerSysRow.evaluate((row) => {
        const bubble = row.querySelector('.og-bots__bubble--origin-system') as HTMLElement | null
        if (!bubble) return false
        return bubble.getBoundingClientRect().right <= row.getBoundingClientRect().right + 2
      })
      expect(drawerOverflow).toBe(true)

      const drawerBotRow = drawer.locator(`[data-testid="bot-message-user"][data-message-id="${subBotOriginId}"]`)
      await drawerBotRow.waitFor()
      expect(await drawerBotRow.getAttribute('data-origin')).toBe('bot')
      expect(await drawerBotRow.locator('h3').textContent()).toBe('Direct Review')
      expect(await drawerBotRow.locator('strong').textContent()).toBe('release checks')
      expect(await drawerBotRow.getByTestId('bot-pin-btn').count()).toBe(0)
      expect(await drawerBotRow.getByTestId('bot-quote-btn').count()).toBe(0)
      await drawerBotRow.getByTestId('bot-copy-btn').click({ force: true })
      await expect
        .poll(() => botsPage.evaluate(() => (window as unknown as { __copied: string[] }).__copied.at(-1)))
        .toBe(botOriginMdText)
    },
    60_000,
  )

  test(
    'Remote Web E2E: renders system-origin and bot-origin Markdown with sanitization, raw Copy, plain human/routine/notice, and narrow mobile layout',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-md-origin-e2e-'))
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

      const root = await bots.api.create({
        name: 'Remote Coordinator',
        about: 'Handles watch wakes and bot replies.',
        model: { provider: REMOTE_MODEL.provider, id: REMOTE_MODEL.id },
      })
      const peer = await bots.api.create({
        name: 'Remote Reviewer',
        about: 'Sends Markdown reviews.',
        model: { provider: REMOTE_MODEL.provider, id: REMOTE_MODEL.id },
      })

      const watchWakeText = buildWatchWakeMarkdown('file:///Users/private/secret/report.md')
      const bgWakeText = buildBackgroundWakeMarkdown()
      const botOriginMdText = [
        '### Peer Summary',
        '',
        'All **checks** green with `pnpm -r typecheck` — see [issue #181](https://github.com/danyo/opengit/issues/181/very-long-url-segment-0123456789abcdefghijklmnopqrstuvwxyz).',
        '',
        '```ts',
        'export const remoteLongCodeLine = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"',
        '```',
      ].join('\n')
      const plainMultilineText = 'First line\nSecond line\nThird line'
      const humanRawText = '### Plain Human\n\n**not bold** [plain](https://example.com)'
      const routineRawText = '### Plain Routine\n\n**not bold**'
      const noticeRawText = 'Notice **not bold**'

      const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
      const ts = 1_700_000_000_000
      const userId = db.insertMessage(root.id, { kind: 'user', text: humanRawText, origin: { kind: 'user' } }, ts + 1000)
      const routineId = db.insertMessage(
        root.id,
        {
          kind: 'user',
          text: routineRawText,
          origin: {
            kind: 'system',
            source: 'routine',
            label: 'Routine: Daily',
            routineId: 'rt-rw-1',
            routineName: 'Daily',
            triggerKind: 'scheduled',
          },
        },
        ts + 2000,
      )
      db.insertMessage(root.id, { kind: 'notice', tone: 'info', text: noticeRawText }, ts + 3000)
      const plainSysId = db.insertMessage(
        root.id,
        {
          kind: 'user',
          text: plainMultilineText,
          origin: { kind: 'system', label: 'Plain System' },
        },
        ts + 4000,
      )
      const bgSysId = db.insertMessage(
        root.id,
        {
          kind: 'user',
          text: bgWakeText,
          origin: { kind: 'system', source: 'background-job', label: 'Background job' },
        },
        ts + 5000,
      )
      const botOriginId = db.insertMessage(
        root.id,
        {
          kind: 'user',
          text: botOriginMdText,
          origin: { kind: 'bot', botId: peer.id, botName: peer.name },
          chain: { chainId: 'c-rw-1', hops: 2, path: [peer.id, root.id] },
          quote: {
            messageId: '12',
            author: 'bot',
            authorBotId: root.id,
            authorBotName: root.name,
            sourceBotId: peer.id,
            excerpt: 'Check release readiness',
          },
        },
        ts + 6000,
      )
      const watchSysId = db.insertMessage(
        root.id,
        {
          kind: 'user',
          text: watchWakeText,
          origin: {
            kind: 'system',
            source: 'cli-agent-watch',
            label: 'CLI agent: issue-106-refinement',
          },
        },
        ts + 7000,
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
        ;(window as unknown as { __cspViolations: string[]; __copied: string[] }).__cspViolations = []
        ;(window as unknown as { __copied: string[] }).__copied = []
        window.addEventListener('securitypolicyviolation', (event) => {
          ;(window as unknown as { __cspViolations: string[] }).__cspViolations.push(
            `${event.violatedDirective}: ${event.blockedURI}`,
          )
        })
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: async (text: string) => {
              ;(window as unknown as { __copied: string[] }).__copied.push(text)
            },
          },
        })
      })

      await page.goto(status.url!)
      await page.getByTestId('remote-login-key').fill(apiKey)
      await page.getByTestId('remote-login-submit').click()

      const rootRow = page.locator(`[data-testid="bot-row"][data-bot-id="${root.id}"]`)
      await rootRow.waitFor()
      await rootRow.locator('.rw-bot-row__btn').click()

      // 1. CLI agent watch wake system message renders formatted Markdown with Remote Web sanitization.
      const watchRow = page.locator(`[data-testid="bot-message-system"][data-message-id="${watchSysId}"]`)
      await watchRow.waitFor()
      expect(await watchRow.getByTestId('bot-message-origin').textContent()).toContain(
        'System · CLI agent: issue-106-refinement',
      )
      expect(await watchRow.locator('h3').textContent()).toBe('What Changed')
      expect(await watchRow.locator('strong').textContent()).toBe('Updated scope & metrics:')
      expect(await watchRow.innerText()).not.toContain('### What Changed')
      expect(await watchRow.innerText()).not.toContain('**Updated scope')

      const issueLink = watchRow.locator('a', { hasText: '#106' })
      expect(await issueLink.getAttribute('href')).toBe('https://github.com/danyo/opengit/issues/106')
      expect(await issueLink.getAttribute('target')).toBe('_blank')
      expect(await issueLink.getAttribute('rel')).toBe('noopener noreferrer')

      // file://, relative, and javascript: links are sanitized to plain spans; raw <script> is inert text.
      expect(await watchRow.locator('span.rw-md__plain-link', { hasText: 'local report' }).count()).toBe(1)
      expect(await watchRow.locator('span.rw-md__plain-link', { hasText: 'home notes' }).count()).toBe(1)
      expect(await watchRow.locator('span.rw-md__plain-link', { hasText: 'blocked' }).count()).toBe(1)
      expect(await watchRow.locator('script').count()).toBe(0)
      expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined()

      // Code copy and raw Markdown message copy work!
      await watchRow.getByTestId('markdown-code-copy').click()
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied.at(-1)))
        .toContain('export const watchStatus')

      await watchRow.getByTestId('bot-copy-btn').click()
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied.at(-1)))
        .toBe(watchWakeText)

      // 2. Background-job wake system message renders Markdown.
      const bgRow = page.locator(`[data-testid="bot-message-system"][data-message-id="${bgSysId}"]`)
      await bgRow.waitFor()
      expect(await bgRow.locator('ul li').count()).toBeGreaterThanOrEqual(4)
      expect(await bgRow.locator('pre').textContent()).toContain('BG_WAKE_TYPECHECK_OK')

      // 3. Bot-origin incoming message renders Markdown while preserving origin chrome.
      const botOriginRow = page.locator(`[data-testid="bot-message-user"][data-message-id="${botOriginId}"]`)
      await botOriginRow.waitFor()
      expect(await botOriginRow.getAttribute('data-origin')).toBe('bot')
      expect(await botOriginRow.getByTestId('bot-origin-avatar').count()).toBe(1)
      expect(await botOriginRow.getByTestId('bot-message-origin').textContent()).toContain('from Remote Reviewer')
      expect(await botOriginRow.getByTestId('bot-message-origin').textContent()).toContain('hop 2')
      expect(await botOriginRow.getByTestId('bot-message-quote').textContent()).toContain('Check release readiness')
      expect(await botOriginRow.locator('h3').textContent()).toBe('Peer Summary')
      expect(await botOriginRow.locator('strong').textContent()).toBe('checks')
      await botOriginRow.getByTestId('bot-copy-btn').click()
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied.at(-1)))
        .toBe(botOriginMdText)

      // 4. Plain multi-line system message preserves line breaks.
      const plainSysRow = page.locator(`[data-testid="bot-message-system"][data-message-id="${plainSysId}"]`)
      await plainSysRow.waitFor()
      const plainMetrics = await plainSysRow.locator('.rw-md p').evaluate((el) => ({
        whiteSpace: getComputedStyle(el).whiteSpace,
        height: el.getBoundingClientRect().height,
      }))
      expect(plainMetrics.whiteSpace).toBe('pre-line')
      expect(plainMetrics.height).toBeGreaterThan(36)

      // 5. Human user message, routine trigger, and notice remain plain text!
      const userRow = page.locator(`[data-testid="bot-message-user"][data-message-id="${userId}"]`)
      await userRow.waitFor()
      expect(await userRow.locator('[data-testid="markdown-view"]').count()).toBe(0)
      expect(await userRow.locator('h3, strong, a').count()).toBe(0)
      expect(await userRow.innerText()).toContain('### Plain Human')

      // Toggle Show thinking & tool calls ON so routine triggers are visible.
      await page.getByTestId('bot-menu').click()
      await page.getByTestId('bot-toggle-traces').click()
      const routineRow = page.locator(`[data-testid="bot-routine-trigger"][data-message-id="${routineId}"]`)
      await routineRow.waitFor()
      await routineRow.locator('summary').click()
      expect(await routineRow.locator('[data-testid="markdown-view"]').count()).toBe(0)
      expect(await routineRow.locator('h3, strong').count()).toBe(0)
      expect(await routineRow.innerText()).toContain('### Plain Routine')

      const noticeRow = page.getByTestId('bot-notice').filter({ hasText: 'Notice **not bold**' })
      expect(await noticeRow.locator('[data-testid="markdown-view"]').count()).toBe(0)
      expect(await noticeRow.locator('strong').count()).toBe(0)

      // 6. Narrow mobile layout check (375px wide): no horizontal overflow, code block scrollable.
      await page.setViewportSize({ width: 375, height: 800 })
      const mobileCheck = await botOriginRow.evaluate((row) => {
        const bubble = row.querySelector('.rw-bubble--bot-origin') as HTMLElement | null
        const pre = row.querySelector('pre') as HTMLElement | null
        if (!bubble || !pre) return null
        return {
          bubbleWithinViewport: bubble.getBoundingClientRect().right <= window.innerWidth + 1,
          preOverflowX: getComputedStyle(pre).overflowX,
          preScrollable: pre.scrollWidth > pre.clientWidth,
        }
      })
      expect(mobileCheck).toEqual({
        bubbleWithinViewport: true,
        preOverflowX: 'auto',
        preScrollable: true,
      })

      const domCsp = await page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations)
      expect([...cspViolations, ...domCsp]).toEqual([])
    },
    60_000,
  )
})
