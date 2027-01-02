import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentModelInfo } from '../src/shared/agentChat'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { createRoutineService } from '../src/main/botRoutines'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webDistDir = path.resolve(__dirname, '../out/remote-web')

const cleanups: Array<() => Promise<void> | void> = []
let browser: Browser | null = null

afterEach(async () => {
  await browser?.close()
  browser = null
  for (const fn of cleanups.splice(0).reverse()) {
    await Promise.resolve(fn()).catch(() => undefined)
  }
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'test',
  id: 'rw-test-model',
  name: 'RW Test Model',
  images: false,
}

function makeFakeBackend() {
  const seenPrompts: string[] = []
  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [TEST_MODEL]
    },
    async listChatModels() {
      return [TEST_MODEL]
    },
    async resolveModel() {
      return TEST_MODEL
    },
    async complete() {
      return { text: 'ok', model: TEST_MODEL }
    },
    async runReadOnlyTask() {
      return { text: 'ok', model: TEST_MODEL }
    },
    async syncSettings() {
      // No-op.
    },
    shutdown() {
      // No-op.
    },
    async createChatSession(opts): Promise<AgentChatSessionHandle> {
      const listeners = new Set<(e: AgentChatSessionEvent) => void>()
      let streaming = false
      return {
        model: TEST_MODEL,
        reasoningEffort: 'off',
        get isStreaming() {
          return streaming
        },
        isCompacting: false,
        sessionFile: opts.sessionFile ?? path.join(os.tmpdir(), `${opts.sessionId ?? 'rw'}.jsonl`),
        subscribe(cb: (e: AgentChatSessionEvent) => void) {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        async prompt(message: string) {
          streaming = true
          seenPrompts.push(message)
          try {
            for (const cb of [...listeners]) cb({ type: 'text', delta: `Handled: ${message}` })
            for (const cb of [...listeners]) cb({ type: 'message_end' })
            for (const cb of [...listeners]) cb({ type: 'settled', aborted: false })
          } finally {
            streaming = false
          }
        },
        async steer() {
          // No-op.
        },
        clearQueue() {
          // No-op.
        },
        async abort() {
          streaming = false
        },
        async compact() {
          return { summary: 'ok', tokensBefore: 10 }
        },
        async setModel() {
          return TEST_MODEL
        },
        async syncModel() {
          return TEST_MODEL
        },
        setReasoningEffort() {
          return 'off'
        },
        syncReasoningEffort() {
          // No-op.
        },
        setReadOnly() {
          // No-op.
        },
        setContextFiles() {
          // No-op.
        },
        async reloadExtensions() {
          // No-op.
        },
        getActiveToolNames() {
          return []
        },
        getContextStats() {
          return { estimatedTokens: 0, alreadyCompacted: false, hasHistory: false }
        },
        dispose() {
          // No-op.
        },
      } as unknown as AgentChatSessionHandle
    },
  }
  return { backend, seenPrompts }
}

describe('Remote Web Bot enabled/disabled E2E (issue #249)', () => {
  test(
    'toggles disable/enable via Remote Web menus and banners, displays Disabled badges/paused queue/paused routines, drains FIFO on enable, syncs live SSE, and satisfies strict CSP with zero inline styles',
    { timeout: 60_000 },
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-disabled-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const sharedDb = createSharedOpengitDb({
        filePath: () => path.join(dataDir, 'opengit.sqlite'),
        onAlert: () => undefined,
      })
      sharedDb.open()
      cleanups.push(() => sharedDb.close())
      const queues = createQueuesService({ sharedDb, recordDeadLetterErrors: false })
      queues.start()
      cleanups.push(() => queues.shutdown())
      const jobs = createJobsService({ sharedDb })
      jobs.start()
      cleanups.push(() => jobs.shutdown())

      const eventBus = createEventBus()
      const { backend, seenPrompts } = makeFakeBackend()
      const toolCatalog = new BotToolRegistry()
      let routineServiceRef: ReturnType<typeof createRoutineService> | null = null

      const bots = createBotsApi({
        backend,
        dataDir: () => dataDir,
        queues,
        toolCatalog,
        eventBus,
        getRoutineService: () => routineServiceRef,
        emitEvent: () => undefined,
        emitSkillLibraryEvent: () => undefined,
        enableExternalSkillWatching: false,
      })
      cleanups.push(() => bots.shutdown())
      await bots.ready

      const routines = createRoutineService({
        getDb: () => bots.getDb(),
        jobs,
        bots: {
          deliverRoutineTrigger: (input) => bots.deliverRoutineTrigger(input),
          hasQueuedRoutinePrompt: (botId, routineId) => bots.hasQueuedRoutinePrompt(botId, routineId),
          hasPendingRoutineRun: (runId) => bots.hasPendingRoutineRun(runId),
          cancelQueuedRoutinePrompts: (botId, routineId, opts) =>
            bots.cancelQueuedRoutinePrompts(botId, routineId, opts),
          getBotName: (botId) => bots.getBotContext(botId)?.botName ?? null,
          getActiveTurnLineage: (botId) => bots.getActiveTurnLineage(botId),
        },
        getTimezone: () => 'UTC',
        eventBus,
      })
      routineServiceRef = routines

      const leader = await bots.api.create({ name: 'Remote Leader', about: 'Top-level bot' })
      const member = await bots.api.create({
        name: 'Remote Worker',
        about: 'Direct team member',
        parentBotId: leader.id,
      })
      routines.createRoutine(leader.id, {
        name: 'Daily Digest',
        instructions: 'Post daily digest',
        schedule: { kind: 'cron', expression: '0 9 * * *' },
      })

      const remote = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: bots.api,
        eventBus,
        webDistDir,
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
        getTheme: () => 'dark',
        getProfileName: () => 'Remote Disabled Test',
      })
      cleanups.push(() => remote.close())
      const { apiKey } = await remote.api.generateApiKey()
      const status = await remote.start()
      expect(status.running).toBe(true)

      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 1200, height: 800 } })
      const page = await context.newPage()

      const cspViolations: string[] = []
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
          cspViolations.push(msg.text())
        }
      })

      await page.goto(status.url!, { waitUntil: 'networkidle' })
      await page.getByTestId('remote-login-key').fill(apiKey)
      await page.getByTestId('remote-login-submit').click()
      await page.getByTestId('remote-app-shell').waitFor({ timeout: 15_000 })

      const leaderRow = page.locator(`[data-testid="bot-row"][data-bot-id="${leader.id}"]`)
      await leaderRow.waitFor()
      await leaderRow.locator('.rw-bot-row__btn').click()
      await page.getByTestId('bot-chat-title').waitFor()

      // Disable via overflow sheet menu.
      await page.getByTestId('bot-menu').click()
      await page.getByTestId('bot-menu-disabled').click()

      // Disabled badge on row & header + disabled banner appear; sub-bot is NOT disabled.
      await expect.poll(() => leaderRow.getAttribute('data-disabled')).toBe('true')
      expect(await leaderRow.getByTestId('bot-disabled-badge').count()).toBe(1)
      expect(await page.locator('.rw-topbar').getByTestId('bot-disabled-badge').count()).toBe(1)
      await page.getByTestId('bot-disabled-banner').waitFor()

      // Check Members view: leader shows Disabled, member does not; toggle member disabled from Members view.
      await page.getByTestId('bot-members-toggle').click()
      await page.getByTestId('bot-members-view').waitFor()
      const leaderPart = page.locator(`[data-testid="bot-team-participant"][data-bot-id="${leader.id}"]`)
      const memberPart = page.locator(`[data-testid="bot-team-participant"][data-bot-id="${member.id}"]`)
      expect(await leaderPart.getAttribute('data-disabled')).toBe('true')
      expect(await memberPart.getAttribute('data-disabled')).toBe('false')
      await memberPart.getByTestId('team-member-toggle-disabled').click()
      await expect.poll(() => memberPart.getAttribute('data-disabled')).toBe('true')
      // Re-enable member from Members view.
      await memberPart.getByTestId('team-member-toggle-disabled').click()
      await expect.poll(() => memberPart.getAttribute('data-disabled')).toBe('false')

      // Check Routines view on disabled leader: shows paused banner, disables Run now, preserves toggle ON.
      await page.getByTestId('bot-routines-toggle').click()
      await page.getByTestId('bot-routines-view').waitFor()
      await page.getByTestId('bot-routines-disabled-banner').waitFor()
      await page.getByTestId('bot-routine-bot-disabled-badge').waitFor()
      expect(await page.getByTestId('bot-routine-run-now').isDisabled()).toBe(true)
      expect(await page.getByTestId('bot-routine-toggle').getAttribute('aria-checked')).toBe('true')
      await page.getByTestId('bot-routines-back').click()

      // Send a prompt while disabled -> durably queued with paused badge (not blocked), zero AI prompts sent.
      await page.getByTestId('bot-input').fill('Remote queued prompt')
      await page.getByTestId('bot-send').click()
      await page.getByTestId('bot-queued').waitFor()
      expect(await page.getByTestId('bot-queued').getAttribute('data-paused')).toBe('true')
      await page.getByTestId('bot-queued-paused-indicator').waitFor()
      expect(await page.getByTestId('bot-queued-blocked').count()).toBe(0)
      expect(await leaderRow.getByTestId('bot-queued-badge').getAttribute('data-paused')).toBe('true')
      expect(await leaderRow.getByTestId('bot-queued-badge').getAttribute('data-blocked')).toBe('false')
      expect(seenPrompts).toHaveLength(0)

      // Zero inline style attributes on any disabled UI elements.
      const inlineStyleCount = await page.evaluate(() => {
        const selectors = [
          '[data-testid="bot-disabled-badge"]',
          '[data-testid="bot-disabled-banner"]',
          '[data-testid="bot-queued"]',
          '[data-testid="bot-queued-paused-indicator"]',
        ]
        return selectors.reduce(
          (count, sel) => count + [...document.querySelectorAll(sel)].filter((el) => el.hasAttribute('style')).length,
          0,
        )
      })
      expect(inlineStyleCount).toBe(0)

      // Enable via disabled banner -> drains queued prompt FIFO!
      await page.getByTestId('bot-disabled-enable-btn').click()
      await expect.poll(() => leaderRow.getAttribute('data-disabled')).toBe('false')
      await expect.poll(() => seenPrompts.length).toBe(1)
      expect(seenPrompts[0]).toContain('Remote queued prompt')

      expect(cspViolations).toEqual([])
    },
  )
})
