/**
 * End-to-end tests for outgoing bot-to-CLI-agent prompt messages (Issue #251):
 * - Desktop Electron E2E: renders outgoing_cli_agent_message cards (started / sent / resumed)
 *   with prominent target session name, secondary cliAgentId, harness/template/branch context,
 *   full untruncated Markdown + CollapsibleMessageBody long-message collapse parity, timestamp,
 *   visibility with Show thinking & tool calls OFF, linked tool-chip suppression with ON while
 *   keeping failed and bare/unwritten resume tool calls visible, Pin/Quote/Copy/Search/Jump/
 *   last-message preview, Open CLI session navigation from dedicated Bots window to primary
 *   window CLI Sessions view, read-only Team participant transcript drawer parity, disabled-bot
 *   viewing parity, New conversation clearing, and zero CSP violations / inline styles.
 * - Remote Web Playwright E2E: renders outgoing_cli_agent_message cards (started / sent /
 *   resumed + long collapsible prompt), verifies raw local filesystem paths are sanitized over
 *   HTTP and live SSE, verifies clean omission of the Desktop-only Open CLI session button,
 *   verifies live SSE append and replay deduplication, linked tool-chip suppression vs failed/bare
 *   tool retention, Pin/Quote/Search/New conversation clearing, and zero CSP violations.
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import type { AgentModelInfo } from '../src/shared/agentChat'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, buildDir, configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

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

describe('Outgoing bot-to-CLI-agent prompt messages E2E (Issue #251)', () => {
  test(
    'Desktop E2E: renders outgoing CLI-agent prompt cards across chat, Team drawer, and disabled bot with collapse parity, linked tool suppression, search/pin/quote, Open CLI session navigation, and New conversation clearing',
    async () => {
      const fixture = await createFixture(async (f) => {
        await f.write('README.md', '# outgoing cli agent prompts e2e\n')
        f.commit('Initial', '2026-12-29T00:00:00Z')
      })
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-outgoing-cli-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      app = await launchApp({ openPath: fixture.dir, userDataDir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await configureAi(page, 'http://127.0.0.1:1/v1', 'stand-in', 'openai', AI_KEY)

      // Create Lead bot, direct Team Member (sub-bot), and a Disabled bot via IPC.
      const createdLead = (await page.evaluate(() =>
        window.opengit.invoke('bots.create', [{ name: 'Release Pilot', about: 'Launches CLI agents.' }]),
      )) as { ok: boolean; value: { id: string } }
      expect(createdLead.ok).toBe(true)
      const leadId = createdLead.value.id

      const createdSub = (await page.evaluate(
        (pid: string) =>
          window.opengit.invoke('bots.create', [
            { name: 'Build Worker', about: 'Sub-bot worker.', parentBotId: pid },
          ]),
        leadId,
      )) as { ok: boolean; value: { id: string } }
      expect(createdSub.ok).toBe(true)
      const subId = createdSub.value.id

      const createdDisabled = (await page.evaluate(() =>
        window.opengit.invoke('bots.create', [{ name: 'Paused Pilot', about: 'Disabled bot with CLI history.' }]),
      )) as { ok: boolean; value: { id: string } }
      expect(createdDisabled.ok).toBe(true)
      const disabledId = createdDisabled.value.id

      // Seed outgoing_cli_agent_message rows (started + long collapsible sent + resumed), linked suppressed tools,
      // failed tool, and bare resume tool in bots.sqlite (zero schema migration).
      const longLines = Array.from({ length: 42 }, (_, idx) => `- Checklist step ${idx + 1}: verify **module-${idx + 1}**`).join('\n')
      const db = openBotsDb(path.join(userDataDir, 'bots.sqlite'))
      const now = Date.now()

      db.insertMessage(
        leadId,
        {
          kind: 'tool',
          id: 'tc-e2e-start-1',
          name: 'start_cli_agent',
          summary: 'Backend Coder · opengit · Implement feature 251',
          status: 'done',
          output: 'Started Claude Code',
          linkedOutgoingMessageId: '100',
        },
        now - 5000,
      )
      const startMsgId = db.insertMessage(
        leadId,
        {
          kind: 'outgoing_cli_agent_message',
          text: 'Implement **feature 251** using `pnpm test` across desktop and remote web.',
          cliAgentId: 'cli-e2e-session-1',
          cliAgentName: 'Feature 251 Session',
          harnessId: 'claude',
          harnessName: 'Claude Code',
          templateName: 'Backend Coder',
          branch: 'feat/issue-251',
          repoLabel: 'opengit',
          worktreeLabel: 'issue-251',
          deliveryKind: 'started',
          toolName: 'start_cli_agent',
          toolCallId: 'tc-e2e-start-1',
        },
        now - 4900,
      )

      db.insertMessage(
        leadId,
        {
          kind: 'tool',
          id: 'tc-e2e-send-fail',
          name: 'send_cli_agent_message',
          summary: 'cli-e2e-busy: failed prompt',
          status: 'error',
          output: 'CLI agent is working.',
        },
        now - 4000,
      )

      db.insertMessage(
        leadId,
        {
          kind: 'tool',
          id: 'tc-e2e-resume-bare',
          name: 'resume_cli_agent',
          summary: 'cli-e2e-session-1',
          status: 'done',
          output: 'Resumed Claude Code\ncliAgentId: cli-e2e-session-1\nStatus: idle',
        },
        now - 3500,
      )

      db.insertMessage(
        leadId,
        {
          kind: 'tool',
          id: 'tc-e2e-send-2',
          name: 'send_cli_agent_message',
          summary: 'cli-e2e-session-1: long checklist',
          status: 'done',
          output: 'Sent',
          linkedOutgoingMessageId: '101',
        },
        now - 3000,
      )
      db.insertMessage(
        leadId,
        {
          kind: 'outgoing_cli_agent_message',
          text: `### Long verification checklist\n\n${longLines}\n\nFINAL_COLLAPSE_MARKER_251`,
          cliAgentId: 'cli-e2e-session-1',
          cliAgentName: 'Feature 251 Session',
          harnessId: 'claude',
          harnessName: 'Claude Code',
          deliveryKind: 'sent',
          toolName: 'send_cli_agent_message',
          toolCallId: 'tc-e2e-send-2',
        },
        now - 2900,
      )

      db.insertMessage(
        leadId,
        {
          kind: 'tool',
          id: 'tc-e2e-resume-sent',
          name: 'resume_cli_agent',
          summary: 'cli-e2e-session-1: Resume and run final build',
          status: 'done',
          output: 'Resumed Claude Code\ncliAgentId: cli-e2e-session-1\nInitial message sent: yes',
          linkedOutgoingMessageId: '102',
        },
        now - 2000,
      )
      db.insertMessage(
        leadId,
        {
          kind: 'outgoing_cli_agent_message',
          text: 'Resume and run final build verification.',
          cliAgentId: 'cli-e2e-session-1',
          cliAgentName: 'Feature 251 Session',
          harnessId: 'claude',
          harnessName: 'Claude Code',
          deliveryKind: 'resumed',
          toolName: 'resume_cli_agent',
          toolCallId: 'tc-e2e-resume-sent',
        },
        now - 1900,
      )
      db.updateBot(leadId, {
        lastMessage: 'To Feature 251 Session: Resume and run final build verification.',
        lastMessageAt: now - 1900,
        updatedAt: now - 1900,
      })

      // Seed sub-bot outgoing CLI-agent message for read-only Team drawer test.
      db.insertMessage(
        subId,
        {
          kind: 'outgoing_cli_agent_message',
          text: 'Sub-bot dispatched **build verification** to CLI worker.',
          cliAgentId: 'cli-e2e-sub-session',
          cliAgentName: 'Sub Build Session',
          harnessId: 'claude',
          harnessName: 'Claude Code',
          deliveryKind: 'started',
          toolName: 'start_cli_agent',
          toolCallId: 'tc-sub-cli-1',
        },
        now - 1500,
      )

      // Seed disabled bot outgoing CLI-agent message.
      db.insertMessage(
        disabledId,
        {
          kind: 'outgoing_cli_agent_message',
          text: 'Historical prompt sent before disabling bot.',
          cliAgentId: 'cli-e2e-disabled-session',
          cliAgentName: 'Disabled History Session',
          harnessId: 'claude',
          harnessName: 'Claude Code',
          deliveryKind: 'sent',
          toolName: 'send_cli_agent_message',
        },
        now - 1000,
      )
      db.close()

      // Disable the disabled bot via IPC.
      const disabledRes = (await page.evaluate(
        (id: string) => window.opengit.invoke('bots.setDisabled', [id, true]),
        disabledId,
      )) as { ok: boolean }
      expect(disabledRes.ok).toBe(true)

      // Open dedicated Bots window.
      const botsPage = await openBotsWindow(app)
      const leadRow = botsPage.locator(`[data-testid="bot-row"][data-bot-id="${leadId}"]`)
      await leadRow.waitFor()
      expect(await leadRow.textContent()).toContain('To Feature 251 Session')
      await leadRow.click()
      await botsPage.getByTestId('bot-chat-title').getByText('Release Pilot').waitFor()

      // 1. All 3 outgoing CLI-agent cards visible with Show thinking & tool calls OFF!
      const cliCards = botsPage.getByTestId('bot-message-outgoing-cli')
      await expect.poll(() => cliCards.count(), { timeout: 10_000 }).toBe(3)

      const firstCard = cliCards.nth(0)
      expect(await firstCard.getByTestId('bot-outgoing-cli-recipient').textContent()).toContain('To Feature 251 Session')
      expect(await firstCard.getByTestId('bot-outgoing-cli-id').textContent()).toContain('cli-e2e-session-1')
      expect(await firstCard.getByTestId('bot-outgoing-cli-harness').textContent()).toContain('Backend Coder · Claude Code')
      expect(await firstCard.getByTestId('bot-outgoing-cli-context').textContent()).toContain('feat/issue-251')
      expect(await firstCard.getByTestId('bot-outgoing-cli-status').textContent()).toContain('Started')
      expect(await firstCard.getByTestId('bot-outgoing-cli-body').locator('strong').textContent()).toBe('feature 251')
      expect(await firstCard.getByTestId('bot-outgoing-cli-body').locator('code').textContent()).toBe('pnpm test')
      expect(await cliCards.nth(1).getByTestId('bot-outgoing-cli-status').textContent()).toContain('Sent')
      expect(await cliCards.nth(2).getByTestId('bot-outgoing-cli-status').textContent()).toContain('Resumed')

      // 2. CollapsibleMessageBody long-message collapse parity on the 42-line 2nd outgoing CLI-agent card!
      const longCard = cliCards.nth(1)
      const showMoreBtn = longCard.getByTestId('bot-message-collapse-toggle')
      await showMoreBtn.waitFor({ timeout: 10_000 })
      expect(await showMoreBtn.textContent()).toContain('Show more')
      await showMoreBtn.click()
      expect(await showMoreBtn.textContent()).toContain('Show less')
      await showMoreBtn.click()
      expect(await showMoreBtn.textContent()).toContain('Show more')

      // 3. Pin and Quote work on outgoing CLI-agent card!
      await firstCard.hover()
      await firstCard.getByTestId('bot-pin-btn').click()
      await expect.poll(() => firstCard.getByTestId('bot-message-pinned-indicator').count()).toBe(1)

      await firstCard.hover()
      await firstCard.getByTestId('bot-quote-btn').click()
      await expect.poll(() => botsPage.getByTestId('bot-composer-quote').count()).toBe(1)
      await botsPage.getByTestId('bot-composer-quote-clear').click()

      // 4. In-chat search finds outgoing CLI-agent message and jumps to it (auto-expanding collapsed message)!
      await botsPage.getByTestId('bot-search-toggle').click()
      await botsPage.getByTestId('bot-search-input').fill('FINAL_COLLAPSE_MARKER_251')
      await expect.poll(() => botsPage.getByTestId('bot-search-result').count(), { timeout: 10_000 }).toBe(1)
      await botsPage.getByTestId('bot-search-result').first().click()
      await expect.poll(() => longCard.getByTestId('bot-message-collapse-toggle').textContent()).toContain('Show less')
      if (await botsPage.getByTestId('bot-search-close').isVisible()) {
        await botsPage.getByTestId('bot-search-close').click()
      }

      // 5. Toggle Show thinking & tool calls ON:
      //    - Linked start/send/resume-sent chips stay suppressed!
      //    - Failed send + bare resume chips remain visible!
      await botsPage.getByTestId('bot-toggle-traces').click()
      await expect.poll(() => botsPage.getByTestId('bot-tool').count(), { timeout: 10_000 }).toBe(2)
      const toolTexts = await botsPage.getByTestId('bot-tool').allTextContents()
      expect(toolTexts.some((t) => t.includes('cli-e2e-busy'))).toBe(true)
      expect(toolTexts.some((t) => t.includes('resume_cli_agent'))).toBe(true)
      expect(toolTexts.some((t) => t.includes('Implement feature 251'))).toBe(false)
      expect(toolTexts.some((t) => t.includes('Resume and run final build'))).toBe(false)

      // 6. Click "Open CLI session" in dedicated Bots window -> primary window navigates to CLI Sessions view!
      await firstCard.getByTestId('bot-outgoing-cli-open-btn').click()
      await page.getByTestId('cli-sessions-view').waitFor({ timeout: 10_000 })

      // 7. Read-only Team participant transcript drawer renders outgoing CLI-agent message with Open CLI session + Copy and zero Pin/Quote!
      await botsPage.getByTestId('bot-members-toggle').click()
      await botsPage.getByTestId('bot-members-view').waitFor()
      await botsPage.locator(`[data-testid="bot-team-participant"][data-bot-id="${subId}"]`).click()
      const drawer = botsPage.getByTestId('bot-team-transcript-drawer')
      await drawer.waitFor()
      const drawerCliCard = drawer.getByTestId('bot-message-outgoing-cli')
      await expect.poll(() => drawerCliCard.count(), { timeout: 10_000 }).toBe(1)
      expect(await drawerCliCard.getByTestId('bot-outgoing-cli-recipient').textContent()).toContain('To Sub Build Session')
      expect(await drawerCliCard.getByTestId('bot-outgoing-cli-open-btn').count()).toBe(1)
      expect(await drawerCliCard.getByTestId('bot-copy-btn').count()).toBe(1)
      expect(await drawerCliCard.getByTestId('bot-pin-btn').count()).toBe(0)
      expect(await drawerCliCard.getByTestId('bot-quote-btn').count()).toBe(0)
      await botsPage.getByTestId('bot-team-drawer-close').click()

      // 8. Disabled bot viewing parity (#249): outgoing CLI-agent message renders with Open CLI session button!
      const disabledRow = botsPage.locator(`[data-testid="bot-row"][data-bot-id="${disabledId}"]`)
      await disabledRow.click()
      const disabledCliCard = botsPage.getByTestId('bot-message-outgoing-cli')
      await expect.poll(() => disabledCliCard.count(), { timeout: 10_000 }).toBe(1)
      expect(await disabledCliCard.getByTestId('bot-outgoing-cli-recipient').textContent()).toContain('To Disabled History Session')
      expect(await disabledCliCard.getByTestId('bot-outgoing-cli-open-btn').count()).toBe(1)

      // 9. Return to Lead bot and verify zero inline style attributes inside outgoing CLI-agent cards + New conversation clear!
      await leadRow.click()
      await expect.poll(() => botsPage.getByTestId('bot-message-outgoing-cli').count(), { timeout: 10_000 }).toBe(3)
      const inlineStyles = await botsPage.evaluate(() => {
        const cards = [...document.querySelectorAll('[data-testid="bot-message-outgoing-cli"]')]
        return cards.flatMap((c) => [...c.querySelectorAll('[style]')]).length
      })
      expect(inlineStyles).toBe(0)
      expect(startMsgId).toBeGreaterThan(0)

      await botsPage.getByTestId('bot-menu').click()
      await botsPage.getByRole('menuitem', { name: /New conversation/i }).click()
      await botsPage.getByRole('dialog').getByRole('button', { name: 'New conversation' }).click()
      await botsPage.getByTestId('bot-new-conversation-empty-state').waitFor({ timeout: 10_000 })
      expect(await botsPage.getByTestId('bot-message-outgoing-cli').count()).toBe(0)
    },
    90_000,
  )

  test(
    'Remote Web E2E: renders outgoing CLI-agent prompt cards with path sanitization, collapse parity, omitted Desktop nav button, live SSE + dedupe, tool suppression, search, New conversation clear, and zero CSP violations',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-outgoing-cli-e2e-'))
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

      const pilot = await bots.api.create({
        name: 'Remote CLI Pilot',
        about: 'Coordinates CLI sessions',
        model: { provider: REMOTE_MODEL.provider, id: REMOTE_MODEL.id },
      })

      const longLines = Array.from({ length: 42 }, (_, idx) => `- Remote check ${idx + 1}: inspect \`file-${idx + 1}.ts\``).join('\n')
      const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
      db.insertMessage(
        pilot.id,
        {
          kind: 'tool',
          id: 'tc-rw-cli-start',
          name: 'start_cli_agent',
          summary: 'Backend Coder · opengit · Start work',
          status: 'done',
          output: 'Started',
          linkedOutgoingMessageId: '10',
        },
        1000,
      )
      db.insertMessage(
        pilot.id,
        {
          kind: 'outgoing_cli_agent_message',
          text: `### Remote start prompt\n\n${longLines}`,
          cliAgentId: 'cli-rw-1',
          cliAgentName: 'Remote Session One',
          harnessId: 'claude',
          harnessName: 'Claude Code',
          templateName: 'Backend Coder',
          branch: 'feat/remote-cli',
          // Inject raw local paths to verify HTTP sanitization scrubs them!
          repoLabel: '/Users/private-owner/src/opengit',
          worktreeLabel: '/Users/private-owner/src/opengit.worktrees/wt-remote',
          deliveryKind: 'started',
          toolName: 'start_cli_agent',
          toolCallId: 'tc-rw-cli-start',
        },
        1050,
      )
      db.insertMessage(
        pilot.id,
        {
          kind: 'tool',
          id: 'tc-rw-cli-fail',
          name: 'send_cli_agent_message',
          summary: 'cli-rw-busy: failed send',
          status: 'error',
          output: 'Session busy',
        },
        1100,
      )
      db.insertMessage(
        pilot.id,
        {
          kind: 'tool',
          id: 'tc-rw-cli-bare',
          name: 'resume_cli_agent',
          summary: 'cli-rw-1',
          status: 'done',
          output: 'Resumed without message',
        },
        1150,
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
      const httpPayloads: string[] = []
      page.on('console', (msg) => {
        if (/content security policy/i.test(msg.text())) cspViolations.push(msg.text())
      })
      page.on('response', async (res) => {
        if (res.url().includes('/api/bots/')) {
          try {
            httpPayloads.push(await res.text())
          } catch {
            // ignore non-text
          }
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

      const pilotRow = page.locator(`[data-testid="bot-row"][data-bot-id="${pilot.id}"]`)
      await pilotRow.waitFor()
      await pilotRow.locator('.rw-bot-row__btn').click()

      // 1. Outgoing CLI-agent card renders with Show thinking & tool calls OFF, safe sanitized context, and omitted nav button!
      const cliCards = page.getByTestId('bot-message-outgoing-cli')
      await expect.poll(() => cliCards.count(), { timeout: 10_000 }).toBe(1)

      const firstCard = cliCards.nth(0)
      expect(await firstCard.getByTestId('bot-outgoing-cli-recipient').textContent()).toContain('To Remote Session One')
      expect(await firstCard.getByTestId('bot-outgoing-cli-id').textContent()).toContain('cli-rw-1')
      expect(await firstCard.getByTestId('bot-outgoing-cli-status').textContent()).toContain('Started')
      expect(await firstCard.getByTestId('bot-outgoing-cli-context').textContent()).toContain('opengit · wt-remote · feat/remote-cli')
      expect(await firstCard.textContent()).not.toContain('/Users/private-owner')
      expect(httpPayloads.join('\n')).not.toContain('/Users/private-owner')
      // Clean omission of Desktop-only "Open CLI session" button!
      expect(await firstCard.getByTestId('bot-outgoing-cli-open-btn').count()).toBe(0)
      expect(await firstCard.textContent()).not.toContain('Open CLI session')

      // 2. Long-message collapse parity on Remote Web!
      const collapseToggle = firstCard.getByTestId('bot-message-collapse-toggle')
      await collapseToggle.waitFor({ timeout: 10_000 })
      expect(await collapseToggle.textContent()).toContain('Show more')
      await collapseToggle.click()
      expect(await collapseToggle.textContent()).toContain('Show less')

      // 3. Pin & Quote work on Remote Web!
      await firstCard.getByTestId('bot-pin-btn').click()
      await expect.poll(() => firstCard.getByTestId('bot-message-pinned-indicator').count()).toBe(1)
      await firstCard.getByTestId('bot-quote-btn').click()
      await expect.poll(() => page.getByTestId('bot-composer-quote').count()).toBe(1)
      await page.getByTestId('bot-composer-quote-clear').click()

      // 4. Live SSE outgoing_cli_agent_message appends (with local-path sanitization) and duplicate replay deduplicates!
      const sseEvent = {
        type: 'outgoing_cli_agent_message' as const,
        messageId: '8801',
        text: 'Live **resumed** prompt over SSE.',
        cliAgentId: 'cli-rw-2',
        cliAgentName: 'SSE Session Two',
        harnessName: 'Claude Code',
        repoLabel: '/Users/private-owner/src/secret-repo',
        worktreeLabel: '/Users/private-owner/src/secret-repo.worktrees/wt-sse',
        branch: 'feat/sse',
        deliveryKind: 'resumed' as const,
        toolName: 'resume_cli_agent' as const,
        toolCallId: 'tc-rw-sse-1',
        at: Date.now(),
      }
      eventBus.publish('bot.event', { botId: pilot.id, event: sseEvent })
      await expect.poll(() => cliCards.count(), { timeout: 10_000 }).toBe(2)
      // Replay exact same event -> must NOT duplicate!
      eventBus.publish('bot.event', { botId: pilot.id, event: sseEvent })
      await page.waitForTimeout(250)
      expect(await cliCards.count()).toBe(2)
      const secondCard = cliCards.nth(1)
      expect(await secondCard.getByTestId('bot-outgoing-cli-recipient').textContent()).toContain('To SSE Session Two')
      expect(await secondCard.getByTestId('bot-outgoing-cli-status').textContent()).toContain('Resumed')
      expect(await secondCard.getByTestId('bot-outgoing-cli-context').textContent()).toContain('secret-repo · wt-sse · feat/sse')
      expect(await secondCard.textContent()).not.toContain('/Users/private-owner')
      expect(await secondCard.getByTestId('bot-outgoing-cli-open-btn').count()).toBe(0)

      // 5. Toggle Show thinking & tool calls ON -> linked tool stays suppressed, failed + bare resume tools appear!
      await page.getByTestId('bot-menu').click()
      await page.getByTestId('bot-toggle-traces').click()
      await expect.poll(() => page.getByTestId('bot-tool').count(), { timeout: 10_000 }).toBe(2)
      const rwTools = await page.getByTestId('bot-tool').allTextContents()
      expect(rwTools.some((t) => t.includes('cli-rw-busy'))).toBe(true)
      expect(rwTools.some((t) => t.includes('resume_cli_agent'))).toBe(true)
      expect(rwTools.some((t) => t.includes('Start work'))).toBe(false)

      // 6. In-chat search finds outgoing CLI-agent message!
      await page.getByTestId('bot-search-toggle').click()
      await page.getByTestId('bot-search-input').fill('Remote Session One')
      await expect.poll(() => page.getByTestId('bot-search-result').count(), { timeout: 10_000 }).toBe(1)
      await page.getByTestId('bot-search-close').click()

      // 7. New conversation clears outgoing CLI-agent cards!
      await page.getByTestId('bot-menu').click()
      await page.getByTestId('bot-menu-new-conversation').click()
      await page.getByTestId('confirm-ok').click()
      await expect.poll(() => cliCards.count(), { timeout: 10_000 }).toBe(0)

      const domCsp = await page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations)
      expect([...cspViolations, ...domCsp]).toEqual([])
    },
    60_000,
  )
})
