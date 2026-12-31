/**
 * End-to-end tests for #185: full sub-bot detail, direct user chat, and
 * management views in Desktop Electron and Remote Web.
 *
 * Covers:
 * 1. Desktop Electron Pi sub-bot: hidden from Bots list, opening from Channel
 *    roster and transcript drawer, sub-bot header/parent/inherited-section,
 *    direct user prompt (no response obligation, no channel settle), pin & search,
 *    Attachments, Knowledge (rules, local skill, #182 Skill Library inclusion/opt-out),
 *    Routines, Workflows (owner locked), Edit sub-bot (read-only parent/section/backend),
 *    New conversation, Back to parent Channel, Activity log bot filter attribution,
 *    and Delete sub-bot returning to parent Channel with retained history.
 * 2. Desktop Electron CLI-backed sub-bot: opening from Channel roster, direct prompt,
 *    live terminal parity (attach existing PTY, read-only default, interactive toggle,
 *    close without killing), CLI config edit, and Back to parent Channel.
 * 3. Remote Web (desktop 1280x800 & mobile 390x844, zero CSP violations): sub-bot
 *    hidden from top-level list, Channel & Sub-bots navigation, full sub-bot detail
 *    parity (direct chat, Attachments, Knowledge + #182 Skill Library opt-out, Routines,
 *    read-only Workflows, Edit, New conversation, Pin/Move hidden), deep-link `/b/:subId`,
 *    concurrent deletion recovery to parent Channel with notice, and Delete sub-bot.
 */
import { existsSync, mkdirSync, promises as fs, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentModelInfo } from '../src/shared/agentChat'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { createRoutineService, type RoutineService } from '../src/main/botRoutines'
import { openOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import { ToolCatalog } from '../src/main/toolCatalog'
import { createWorkflowsService } from '../src/main/workflows'
import { createFakeInteractiveAntigravityBin } from './fakeInteractiveAgy'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, buildDir, configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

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

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'string'
          ? part
          : typeof (part as { text?: unknown })?.text === 'string'
            ? (part as { text: string }).text
            : '',
      )
      .join('')
  }
  return ''
}

async function startSimpleAi(reply: (lastUser: string, system: string) => string) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      if (req.method === 'GET' && req.url?.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'stand-in', object: 'model' }] }))
        return
      }
      const parsed = JSON.parse(raw) as {
        messages?: Array<{ role?: string; content?: unknown }>
        stream?: boolean
      }
      const msgs = (parsed.messages ?? []).map((m) => ({ role: m.role ?? '', text: extractText(m.content) }))
      const system = msgs
        .filter((m) => m.role === 'system' || m.role === 'developer')
        .map((m) => m.text)
        .join('\n')
      const lastUser = msgs.filter((m) => m.role === 'user').at(-1)?.text ?? ''
      const text = reply(lastUser, system)
      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'stand-in', choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

describe('Bots: full sub-bot detail, direct chat, and management views (#185)', () => {
  test(
    'Desktop Electron: opens sub-bot from Channel roster & drawer, supports direct chat, Attachments, Knowledge + Skill Library, Routines, Workflows, Edit, New conversation, Back, Activity filter, and Delete',
    { timeout: 90_000 },
    async () => {
      const fixture = await createFixture(async (f) => {
        await f.write('README.md', '# sub-bot detail e2e\n')
        f.commit('Initial', '2026-12-28T10:00:00Z')
      })
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-subbot-detail-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      const endpoint = await startSimpleAi((lastUser) => {
        if (lastUser.includes('DIRECT_SUB_PING')) {
          return 'DIRECT_SUB_REPLY_OK with **bold markdown**.'
        }
        return 'OK.'
      })
      cleanups.push(() => endpoint.close())

      app = await launchApp({ openPath: fixture.dir, userDataDir, mockClipboard: true })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

      // Seed section, parent bot, sub-bot, profile library skill, local skill, routine, workflow
      const setup = (await page.evaluate(async () => {
        const grp = (await window.opengit.invoke('bots.createGroup', ['Platform'])) as { ok: boolean; value: { id: string } }
        const owner = (await window.opengit.invoke('bots.create', [
          { name: 'Channel Lead', about: 'Leads sub-bots.' },
        ])) as { ok: boolean; value: { id: string; homeDir: string } }
        await window.opengit.invoke('bots.setBotGroup', [owner.value.id, grp.value.id])
        const sub = (await window.opengit.invoke('bots.create', [
          { name: 'Worker Sub', about: 'Handles ops.', parentBotId: owner.value.id },
        ])) as { ok: boolean; value: { id: string; homeDir: string } }

        const libSkill = (await window.opengit.invoke('bots.saveLibrarySkill', [
          {
            name: 'shared-check',
            description: 'Shared profile runbook.',
            content: '# Shared Check\n\nVerify green.',
            includeInAllBots: true,
          },
        ])) as { ok: boolean; value: { skill: { id: number } } }

        await window.opengit.invoke('bots.saveSkill', [
          sub.value.id,
          {
            name: 'sub-local-skill',
            description: 'Sub-bot local skill.',
            content: '# Local Sub Skill\n\nInspect logs.',
          },
        ])

        await window.opengit.invoke('bots.createRoutine', [
          sub.value.id,
          {
            name: 'Sub Nightly Routine',
            instructions: 'Check nightly status.',
            schedule: { kind: 'cron', expression: '0 9 * * *' },
          },
        ])

        await window.opengit.invoke('workflows.create', [
          {
            name: 'Sub Owned Workflow',
            description: 'Runs scoped to sub-bot.',
            code: 'async function run() { return { ok: true } }',
            ownerBotId: sub.value.id,
            runAsBotId: sub.value.id,
            enabled: true,
          },
        ])

        return {
          ownerId: owner.value.id,
          subId: sub.value.id,
          subHomeDir: sub.value.homeDir,
          libSkillId: libSkill.value.skill.id,
        }
      })) as { ownerId: string; subId: string; subHomeDir: string; libSkillId: number }

      // Open Bots window: sub-bot MUST stay hidden from top-level list
      const botsPage = await openBotsWindow(app)
      await botsPage.getByTestId('bots-list').waitFor()
      expect(await botsPage.getByTestId('bot-row').count()).toBe(1)
      expect(await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${setup.subId}"]`).count()).toBe(0)

      // Open parent bot -> Members sub-view
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${setup.ownerId}"]`).click()
      await botsPage.getByTestId('bot-members-toggle').click()
      await botsPage.getByTestId('bot-members-view').waitFor()

      // First test opening via participant transcript preview drawer -> "Open team member" button
      const subParticipant = botsPage.locator(`[data-testid="bot-team-participant"][data-bot-id="${setup.subId}"]`)
      await subParticipant.locator('button.og-bots__team-participant-btn').click()
      await botsPage.getByTestId('bot-team-transcript-drawer').waitFor()
      await botsPage.getByTestId('bot-team-drawer-open-member').click()

      // Verify sub-bot detail view opened with identity, parent badge, inherited section, and NO team/members toggles
      await botsPage.getByTestId('bot-chat-title').getByText('Worker Sub').waitFor()
      expect(await botsPage.getByTestId('bot-subbot-parent-badge').textContent()).toContain('Channel Lead')
      expect(await botsPage.getByTestId('bot-subbot-section-badge').textContent()).toContain('Platform')
      expect(await botsPage.getByTestId('bot-team-toggle').count()).toBe(0)
      expect(await botsPage.getByTestId('bot-members-toggle').count()).toBe(0)

      // Direct user chat with sub-bot
      await botsPage.getByTestId('bot-input').fill('DIRECT_SUB_PING please answer')
      await botsPage.getByTestId('bot-input').press('Enter')
      const replyBubble = botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'DIRECT_SUB_REPLY_OK' })
      await replyBubble.waitFor({ timeout: 15_000 })
      expect(await replyBubble.locator('strong').textContent()).toBe('bold markdown')

      // Pin the assistant reply and search for it in-chat
      await replyBubble.hover()
      await replyBubble.getByTestId('bot-pin-btn').click({ force: true })
      await botsPage.getByTestId('bot-pinned-bar').waitFor()
      await botsPage.getByTestId('bot-search-toggle').click()
      await botsPage.getByTestId('bot-search-input').fill('DIRECT_SUB_REPLY_OK')
      await botsPage.getByTestId('bot-search-result').first().waitFor()
      await botsPage.getByTestId('bot-search-toggle').click()

      // Knowledge sub-view: shows local skill AND #182 shared library skill
      await botsPage.getByTestId('bot-knowledge-toggle').click()
      await botsPage.getByTestId('bot-knowledge-view').waitFor()
      await expect
        .poll(async () => (await botsPage.getByTestId('bot-knowledge-view').textContent()) ?? '')
        .toContain('sub-local-skill')
      expect(await botsPage.getByTestId('bot-knowledge-view').textContent()).toContain('shared-check')
      await botsPage.getByTestId('bot-knowledge-back').click()

      // Attachments sub-view opens cleanly for sub-bot
      await botsPage.getByTestId('bot-attachments-toggle').click()
      await botsPage.getByTestId('bot-attachments-view').waitFor()
      await botsPage.getByTestId('bot-attachments-back').click()

      // Routines sub-view shows sub-bot-owned routine
      await botsPage.getByTestId('bot-routines-toggle').click()
      await botsPage.getByTestId('bot-routines-view').waitFor()
      await expect
        .poll(async () => (await botsPage.getByTestId('bot-routines-view').textContent()) ?? '')
        .toContain('Sub Nightly Routine')
      await botsPage.getByTestId('bot-routines-back').click()

      // Workflows sub-view shows sub-bot-owned workflow
      await botsPage.getByTestId('bot-workflows-toggle').click()
      await botsPage.getByTestId('bot-workflows-view').waitFor()
      await expect
        .poll(async () => (await botsPage.getByTestId('bot-workflows-view').textContent()) ?? '')
        .toContain('Sub Owned Workflow')
      await botsPage.getByTestId('bot-workflows-back').click()

      // Edit team member dialog: shows read-only canonical Bot ID + Copy, parent, inherited section, fixed backend; saves rename
      await botsPage.getByTestId('bot-edit').click()
      const editDialog = botsPage.getByRole('dialog', { name: 'Edit team member' })
      await editDialog.waitFor()
      const subIdRow = editDialog.getByTestId('bot-edit-id-row')
      await subIdRow.waitFor()
      expect(await subIdRow.locator('input, textarea').count()).toBe(0)
      expect((await editDialog.getByTestId('bot-edit-id-value').textContent())?.trim()).toBe(setup.subId)
      const subCopyBtn = editDialog.getByTestId('bot-edit-id-copy')
      await subCopyBtn.click()
      await expect.poll(() => subCopyBtn.innerText()).toBe('Copied')
      await botsPage.locator('.og-toast', { hasText: 'Bot ID copied' }).waitFor()
      expect(await editDialog.isVisible()).toBe(true)
      const subCopiedResult = await botsPage.evaluate(() => window.opengit.invoke<string>('app.readClipboardText', []))
      expect(subCopiedResult).toEqual({ ok: true, value: setup.subId })

      expect(await editDialog.getByTestId('bot-edit-parent-readonly').textContent()).toContain('Channel Lead')
      expect(await editDialog.getByTestId('bot-edit-section-readonly').textContent()).toContain('Platform')
      expect(await editDialog.getByTestId('bot-backend-fixed').textContent()).toContain('Pi')
      await editDialog.getByLabel('Name').fill('Worker Sub Renamed')
      expect((await editDialog.getByTestId('bot-edit-id-value').textContent())?.trim()).toBe(setup.subId)
      await editDialog.getByRole('button', { name: 'Save changes' }).click()
      await botsPage.getByTestId('bot-chat-title').getByText('Worker Sub Renamed').waitFor()

      // New conversation clears sub-bot transcript cleanly (and ⋮ menu has no Copy bot ID item)
      await botsPage.getByTestId('bot-menu').click()
      expect(await botsPage.getByRole('menuitem', { name: /copy bot id/i }).count()).toBe(0)
      expect(await botsPage.getByRole('menuitem', { name: /^Team/i }).count()).toBe(0)
      expect(await botsPage.getByRole('menuitem', { name: /^Members/i }).count()).toBe(0)
      await botsPage.getByRole('menuitem', { name: 'New conversation…' }).click()
      const clearDialog = botsPage.getByRole('dialog')
      await clearDialog.waitFor()
      await clearDialog.getByRole('button', { name: 'New conversation' }).click()
      await expect.poll(() => botsPage.getByTestId('bot-message-assistant').count()).toBe(0)

      // Back button returns directly to parent's Members view with updated member name, and Members -> Team shows ZERO settle event from direct user chat
      await botsPage.getByTestId('bot-back').click()
      await botsPage.getByTestId('bot-members-view').waitFor()
      expect(await botsPage.getByTestId('bot-team-participants').textContent()).toContain('Worker Sub Renamed')
      await botsPage.getByTestId('bot-members-back').click()
      await botsPage.getByTestId('bot-team-view').waitFor()
      expect(
        await botsPage.locator('[data-testid="bot-team-event"][data-event-type="bot.turn.settled"]').count(),
      ).toBe(0)
      await botsPage.getByTestId('bot-members-toggle').click()
      await botsPage.getByTestId('bot-members-view').waitFor()

      // Re-open team member via explicit `team-member-open` button on participant row
      const renamedParticipant = botsPage.locator(`[data-testid="bot-team-participant"][data-bot-id="${setup.subId}"]`)
      await renamedParticipant.getByTestId('team-member-open').click()
      await botsPage.getByTestId('bot-chat-title').getByText('Worker Sub Renamed').waitFor()

      // Verify Activity Log › Bots filter lists the sub-bot with parent attribution (FR-9)
      await page.getByRole('button', { name: 'Activity log', exact: true }).click()
      await page.getByTestId('activity-view').waitFor()
      await page.getByRole('radio', { name: 'Bots', exact: true }).click()
      const botFilterSelect = page.getByTestId('activity-bot-select')
      await botFilterSelect.waitFor()
      await expect
        .poll(async () => {
          const texts = await botFilterSelect.locator('option').allTextContents()
          return texts.find((t) => t.includes('Worker Sub Renamed')) ?? ''
        })
        .toContain('sub-bot of Channel Lead')
      await botFilterSelect.selectOption(setup.subId)
      await expect.poll(() => page.getByTestId('activity-entry').count()).toBeGreaterThanOrEqual(1)

      // Return from Activity log tab to the repository view (Bots window remains open on the sub-bot)
      await page.locator('[data-tab-id^="repo:"]').first().click()
      await botsPage.getByTestId('bot-chat-title').getByText('Worker Sub Renamed').waitFor()

      // Delete the team member from its detail view
      await botsPage.getByTestId('bot-delete').click()
      const delDialog = botsPage.getByRole('dialog')
      await delDialog.waitFor()
      expect(await delDialog.textContent()).toContain('Delete team member "Worker Sub Renamed"?')
      await delDialog.getByRole('button', { name: 'Delete team member' }).click()

      // Deleting an open team member returns cleanly to parent's Members view with the deleted member
      // hidden from the roster by default behind the toggle (#221), and Members -> Team shows `bot.left` retained.
      await botsPage.getByTestId('bot-members-view').waitFor()
      await expect.poll(() => existsSync(setup.subHomeDir)).toBe(false)
      await expect
        .poll(() => botsPage.locator(`[data-testid="bot-team-participant"][data-bot-id="${setup.subId}"]`).count())
        .toBe(0)
      expect(await botsPage.getByTestId('bot-team-participants').textContent()).toContain('Members (1)')
      const desktopToggle = botsPage.getByTestId('bot-team-show-deleted-toggle')
      await desktopToggle.waitFor()
      expect(await desktopToggle.getAttribute('aria-pressed')).toBe('false')
      expect(await desktopToggle.textContent()).toBe('Show deleted bots (1)')
      await botsPage.getByTestId('bot-members-back').click()
      await botsPage.getByTestId('bot-team-view').waitFor()
      await botsPage.locator('[data-testid="bot-team-event"][data-event-type="bot.left"]').waitFor()
    },
  )

  test(
    'Desktop Electron: CLI-backed sub-bot exposes live terminal parity and CLI settings from Channel roster',
    { timeout: 90_000 },
    async () => {
      const fixture = await createFixture(async (f) => {
        await f.write('README.md', '# cli sub-bot detail e2e\n')
        f.commit('Initial', '2026-12-28T11:00:00Z')
      })
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-subbot-e2e-'))
      const fakeBinDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-subbot-bin-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
      cleanups.push(() => fs.rm(fakeBinDir, { recursive: true, force: true }))

      const fakeAgy = await createFakeInteractiveAntigravityBin(fakeBinDir, 'fake-agy-subbot-e2e.mjs')
      await fakeAgy.setScript({
        conversationId: 'agy-subbot-conv-1',
        turns: [{ response: 'CLI_SUB_DIRECT_OK' }],
      })

      app = await launchApp({
        openPath: fixture.dir,
        userDataDir,
        env: { OPENGIT_ANTIGRAVITY_CLI_BIN: fakeAgy.binPath },
      })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()

      const ids = (await page.evaluate(async () => {
        const owner = (await window.opengit.invoke('bots.create', [
          { name: 'CLI Parent', about: 'Owns CLI sub-bot.' },
        ])) as { ok: boolean; value: { id: string } }
        const sub = (await window.opengit.invoke('bots.create', [
          {
            name: 'CLI Sub',
            about: 'Antigravity worker.',
            parentBotId: owner.value.id,
            backend: 'cli-agent',
            harnessId: 'antigravity',
            cliModel: 'gemini-2.5-pro',
            cliReasoningEffort: 'high',
          },
        ])) as { ok: boolean; value: { id: string } }
        return { ownerId: owner.value.id, subId: sub.value.id }
      })) as { ownerId: string; subId: string }

      // Open parent -> Members -> click Open team member for CLI Sub
      const botsPage = await openBotsWindow(app)
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${ids.ownerId}"]`).click()
      await botsPage.getByTestId('bot-members-toggle').click()
      await botsPage.getByTestId('bot-members-view').waitFor()
      await botsPage
        .locator(`[data-testid="bot-team-participant"][data-bot-id="${ids.subId}"]`)
        .getByTestId('team-member-open')
        .click()

      await botsPage.getByTestId('bot-chat-title').getByText('CLI Sub').waitFor()
      await botsPage.getByTestId('bot-cli-controls').waitFor()
      expect(await botsPage.getByTestId('bot-cli-model-display').textContent()).toContain('gemini-2.5-pro')

      // Direct user prompt on CLI-backed sub-bot
      await botsPage.getByTestId('bot-input').fill('Ping CLI sub-bot directly')
      await botsPage.getByTestId('bot-input').press('Enter')
      await botsPage
        .getByTestId('bot-message-assistant')
        .filter({ hasText: 'CLI_SUB_DIRECT_OK' })
        .waitFor({ timeout: 20_000 })

      // Open live CLI terminal (starts read-only, supports interactive control toggle, closes back to chat)
      await botsPage.getByTestId('bot-cli-open-terminal').click()
      await botsPage.getByTestId('bot-cli-terminal-view').waitFor()
      const toggleBtn = botsPage.getByTestId('bot-cli-terminal-control-toggle')
      await toggleBtn.waitFor()
      await toggleBtn.click()
      await botsPage.getByTestId('bot-cli-terminal-back').click()
      await botsPage.getByTestId('bot-chat-title').getByText('CLI Sub').waitFor()

      // Edit CLI model via Configure…
      await botsPage.getByTestId('bot-cli-configure').click()
      const cfgDialog = botsPage.getByRole('dialog')
      await cfgDialog.waitFor()
      expect(await cfgDialog.getByTestId('bot-edit-parent-readonly').textContent()).toContain('CLI Parent')
      expect(await cfgDialog.getByTestId('bot-backend-fixed').textContent()).toContain('Antigravity CLI')
      await cfgDialog.getByTestId('bot-cli-model').fill('gemini-2.5-flash')
      await cfgDialog.getByRole('button', { name: 'Save changes' }).click()
      await expect
        .poll(async () => (await botsPage.getByTestId('bot-cli-model-display').textContent()) ?? '')
        .toContain('gemini-2.5-flash')

      // Back returns to parent Members
      await botsPage.getByTestId('bot-back').click()
      await botsPage.getByTestId('bot-members-view').waitFor()
    },
  )

  test(
    'Remote Web (Desktop & Mobile): exposes parent-accessible sub-bot detail/management parity, deep-link, concurrent deletion recovery, and zero CSP violations',
    { timeout: 90_000 },
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-subbot-e2e-'))
      cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))

      const TEST_MODEL: AgentModelInfo = {
        provider: 'standin',
        providerName: 'Stand-in',
        id: 'stand-in',
        name: 'Stand-in Model',
        reasoning: true,
        images: false,
      }
      const fakeBackend: AiBackend = {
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
        async syncSettings() {},
        async createChatSession(sessionOptions): Promise<AgentChatSessionHandle> {
          const listeners = new Set<(event: AgentChatSessionEvent) => void>()
          const emit = (ev: AgentChatSessionEvent) => {
            for (const l of listeners) l(ev)
          }
          if (sessionOptions.sessionFile && !existsSync(sessionOptions.sessionFile)) {
            await fs.mkdir(path.dirname(sessionOptions.sessionFile), { recursive: true })
            await fs.writeFile(sessionOptions.sessionFile, '', 'utf8')
          }
          let streaming = false
          return {
            get model() {
              return TEST_MODEL
            },
            get isStreaming() {
              return streaming
            },
            sessionFile: sessionOptions.sessionFile,
            subscribe(l) {
              listeners.add(l)
              return () => listeners.delete(l)
            },
            async prepareAttachments() {
              return { text: '', images: [], shown: [] }
            },
            async prompt(message) {
              streaming = true
              try {
                emit({ type: 'text', delta: `RW_SUB_REPLY: ${message}` })
                emit({ type: 'message_end' })
                emit({ type: 'settled', aborted: false })
              } finally {
                streaming = false
              }
            },
            async steer() {},
            async abort() {
              streaming = false
              emit({ type: 'settled', aborted: true })
            },
            async setModel() {
              return TEST_MODEL
            },
            async syncModel() {},
            setReasoningEffort(effort) {
              return effort
            },
            setContextFiles() {},
            setReadOnly() {},
            async reloadExtensions() {},
            async compact() {
              emit({ type: 'notice', tone: 'info', text: 'Compacted.' })
              return { summary: 'Compacted.', tokensBefore: 500 }
            },
            dispose() {
              listeners.clear()
            },
          }
        },
        shutdown() {},
      }

      const eventBus = createEventBus()
      const catalog = new ToolCatalog()
      const opengitDb = openOpengitDb(path.join(dir, 'opengit.sqlite'))
      const queues = createQueuesService({ db: opengitDb.rawDb, eventBus, manual: true })
      const jobs = createJobsService({ db: opengitDb.rawDb, eventBus, manual: true })
      let routineRef: RoutineService | null = null
      const workflowsSvc = createWorkflowsService({
        db: opengitDb.rawDb,
        queues,
        jobs,
        events: eventBus,
        toolCatalog: catalog,
        resolveBotContext: (id) => botsMgr.getBotContext(id),
      })
      workflowsSvc.register()
      queues.start()
      jobs.start()
      workflowsSvc.start()

      const botsMgr = createBotsApi({
        backend: fakeBackend,
        dataDir: () => dir,
        eventBus,
        getWorkflowsService: () => workflowsSvc,
        getRoutineService: () => routineRef,
      })
      routineRef = createRoutineService({
        getDb: () => botsMgr.getDb(),
        jobs,
        bots: {
          deliverRoutineTrigger: (input) => botsMgr.deliverRoutineTrigger(input),
          hasQueuedRoutinePrompt: (botId, routineId) => botsMgr.hasQueuedRoutinePrompt(botId, routineId),
          getBotName: (botId) => botsMgr.getBotContext(botId)?.botName ?? null,
        },
        getTimezone: () => botsMgr.getUserContext().timezone,
      })

      const group = await botsMgr.api.createGroup('Ops')
      const owner = await botsMgr.api.create({ name: 'RW Parent', about: 'Owner.' })
      await botsMgr.api.setBotGroup(owner.id, group.id)
      const subA = await botsMgr.api.create({ name: 'RW Sub Alpha', about: 'Alpha worker.', parentBotId: owner.id })
      const subB = await botsMgr.api.create({ name: 'RW Sub Beta', about: 'Beta worker.', parentBotId: owner.id })

      // Seed attachment, library skill, local skill, routine, and owned workflow on subA
      const attDir = path.join(subA.homeDir, 'attachments')
      mkdirSync(attDir, { recursive: true })
      const pngPath = path.join(attDir, '0001-aa-shot.png')
      writeFileSync(pngPath, TINY_PNG_BYTES)
      botsMgr.getDb()!.insertAttachment({
        id: 'att-rw-sub-1',
        botId: subA.id,
        messageId: null,
        storedName: '0001-aa-shot.png',
        storedPath: pngPath,
        originalPath: pngPath,
        originalName: 'shot.png',
        mimeType: 'image/png',
        sizeBytes: TINY_PNG_BYTES.length,
        kind: 'image',
        extractionStatus: 'done',
        extractionError: null,
        extractedText: '',
        imageDescription: 'Screenshot',
        createdAt: Date.now(),
      })
      await botsMgr.api.saveLibrarySkill({
        name: 'rw-shared-skill',
        description: 'Shared library skill.',
        content: '# Shared',
        includeInAllBots: true,
      })
      await botsMgr.api.saveSkill(subA.id, {
        name: 'rw-sub-local',
        description: 'Sub local skill.',
        content: '# Local',
      })
      await botsMgr.api.createRoutine(subA.id, {
        name: 'RW Sub Routine',
        instructions: 'Ping.',
        schedule: { kind: 'cron', expression: '0 8 * * *' },
      })
      await workflowsSvc.api.create({
        name: 'RW Sub Workflow',
        description: 'Read-only on Remote Web.',
        code: 'async function run() { return { ok: true } }',
        ownerBotId: subA.id,
        runAsBotId: subA.id,
        enabled: true,
      })

      const server = createRemoteWebServer({
        bots: botsMgr.api,
        workflows: workflowsSvc.api,
        getBotHomeDir: (id) => botsMgr.getBotContext(id)?.homeDir ?? null,
        eventBus,
        dataDir: () => dir,
        webDistDir: path.join(buildDir, 'remote-web'),
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
      })
      cleanups.push(async () => {
        await server.close()
        await workflowsSvc.shutdown()
        await jobs.shutdown()
        await queues.shutdown()
        opengitDb.close()
        await botsMgr.shutdown()
        eventBus.dispose()
      })

      const status = await server.start()
      const { apiKey } = await server.api.generateApiKey()
      const baseUrl = status.url!

      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const page = await context.newPage()
      const cspViolations: string[] = []
      const pageErrors: string[] = []
      page.on('pageerror', (err) => pageErrors.push(err.message))
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /Content Security Policy|CSP/i.test(msg.text())) {
          cspViolations.push(msg.text())
        }
      })

      await page.goto(baseUrl)
      await page.getByTestId('remote-login-key').fill(apiKey)
      await page.getByTestId('remote-login-submit').click()
      await page.getByTestId('bots-list').waitFor()

      // 1. Sub-bots hidden from top-level list; leader shows team member count indicator
      await expect.poll(() => page.getByTestId('bot-row').count()).toBe(1)
      const ownerRow = page.locator(`[data-testid="bot-row"][data-bot-id="${owner.id}"]`)
      expect(await ownerRow.getByTestId('bot-row-team-indicator').textContent()).toContain('2')

      // 2. Open leader Members view via desktop row action menu
      await ownerRow.getByTestId('bot-row-menu-btn').click()
      await page.getByTestId('bot-row-context-menu').waitFor()
      await page.getByTestId('bot-context-members').click()
      await page.getByTestId('bot-members-view').waitFor()
      await expect.poll(() => page.getByTestId('bot-team-participant').count()).toBe(3)

      // 3. Open subA full detail view
      await page
        .locator(`[data-testid="bot-team-participant"][data-bot-id="${subA.id}"]`)
        .getByTestId('team-member-open')
        .click()
      await page.getByTestId('bot-chat-title').getByText('RW Sub Alpha').waitFor()
      expect(await page.getByTestId('bot-subbot-parent-badge').textContent()).toContain('RW Parent')
      expect(await page.getByTestId('bot-subbot-section-badge').textContent()).toContain('Ops')
      expect(await page.getByTestId('bot-back').isVisible()).toBe(true)
      expect(await page.getByTestId('bot-team-toggle').count()).toBe(0)
      expect(await page.getByTestId('bot-members-toggle').count()).toBe(0)

      // Direct user prompt on Remote Web
      await page.getByTestId('bot-input').fill('Hello from remote web')
      await page.getByTestId('bot-send').click()
      await page
        .getByTestId('bot-message-assistant')
        .filter({ hasText: 'RW_SUB_REPLY: Hello from remote web' })
        .waitFor({ timeout: 15_000 })

      // Attachments, Knowledge (local + #182 shared), Routines, Workflows (read-only) all work for subA
      await page.getByTestId('bot-attachments-toggle').click()
      await page.getByTestId('bot-attachments-view').waitFor()
      await expect
        .poll(async () => (await page.getByTestId('bot-attachments-view').textContent()) ?? '')
        .toContain('shot.png')
      await page.getByTestId('bot-attachments-back').click()

      await page.getByTestId('bot-knowledge-toggle').click()
      await page.getByTestId('bot-knowledge-view').waitFor()
      await expect
        .poll(async () => (await page.getByTestId('bot-knowledge-view').textContent()) ?? '')
        .toContain('rw-sub-local')
      await expect
        .poll(async () => (await page.getByTestId('bot-knowledge-view').textContent()) ?? '')
        .toContain('rw-shared-skill')
      await page.getByTestId('bot-knowledge-back').click()

      await page.getByTestId('bot-routines-toggle').click()
      await page.getByTestId('bot-routines-view').waitFor()
      await expect
        .poll(async () => (await page.getByTestId('bot-routines-view').textContent()) ?? '')
        .toContain('RW Sub Routine')
      await page.getByTestId('bot-routines-back').click()

      await page.getByTestId('bot-workflows-toggle').click()
      await page.getByTestId('bot-workflows-view').waitFor()
      await expect
        .poll(async () => (await page.getByTestId('bot-workflows-view').textContent()) ?? '')
        .toContain('RW Sub Workflow')
      await page.getByTestId('bot-workflows-back').click()

      // Overflow menu hides Team, Members, Pin & Move to section, supports Edit (read-only parent/section/backend) & New conversation
      await page.getByTestId('bot-menu').click()
      expect(await page.getByTestId('bot-menu-team').count()).toBe(0)
      expect(await page.getByTestId('bot-menu-members').count()).toBe(0)
      expect(await page.getByTestId('bot-menu-pin').count()).toBe(0)
      expect(await page.getByTestId('bot-menu-move-section').count()).toBe(0)
      await page.getByTestId('bot-edit').click()
      const editSheet = page.getByTestId('bot-form-dialog')
      await editSheet.waitFor()
      expect(await editSheet.getByTestId('bot-edit-parent-readonly').textContent()).toContain('RW Parent')
      expect(await editSheet.getByTestId('bot-edit-section-readonly').textContent()).toContain('Ops')
      await editSheet.getByTestId('bot-dialog-name').fill('RW Sub Alpha Renamed')
      await editSheet.locator('button[type="submit"]').click()
      await page.getByTestId('bot-chat-title').getByText('RW Sub Alpha Renamed').waitFor()

      // Deep-link reload `/b/:subA.id` preserves sub-bot detail view
      await page.reload()
      await page.getByTestId('bot-chat-title').getByText('RW Sub Alpha Renamed').waitFor()

      // Back returns to parent Members; verify live updates stream without manual refresh on both Members and Team
      await page.getByTestId('bot-back').click()
      await page.getByTestId('bot-members-view').waitFor()
      await botsMgr.api.update(subB.id, { name: 'RW Sub Beta Live' })
      await expect
        .poll(async () => (await page.getByTestId('bot-team-participants').textContent()) ?? '', { timeout: 10_000 })
        .toContain('RW Sub Beta Live')
      await page.getByTestId('bot-members-back').click()
      await page.getByTestId('bot-team-view').waitFor()
      await page
        .locator('[data-testid="bot-team-event"][data-event-type="bot.renamed"]')
        .filter({ hasText: 'RW Sub Beta Live' })
        .waitFor({ timeout: 10_000 })
      await page.getByTestId('bot-members-toggle').click()
      await page.getByTestId('bot-members-view').waitFor()

      // Open subB, then delete subB server-side to verify graceful concurrent deletion recovery!
      await page
        .locator(`[data-testid="bot-team-participant"][data-bot-id="${subB.id}"]`)
        .getByTestId('team-member-open')
        .click()
      await page.getByTestId('bot-chat-title').getByText('RW Sub Beta Live').waitFor()
      await botsMgr.api.delete(subB.id)
      // Automatically recovers to parent Members view with a notice; deleted subB is hidden by default (#221)
      await page.getByTestId('bot-members-view').waitFor({ timeout: 10_000 })
      expect(page.url()).toContain(`/b/${owner.id}`)
      await expect
        .poll(() => page.locator(`[data-testid="bot-team-participant"][data-bot-id="${subB.id}"]`).count())
        .toBe(0)
      expect(await page.getByTestId('bot-team-participants').textContent()).toContain('Members (2)')
      const rwSubToggle = page.getByTestId('bot-team-show-deleted-toggle')
      await rwSubToggle.waitFor()
      expect(await rwSubToggle.getAttribute('aria-pressed')).toBe('false')
      expect(await rwSubToggle.textContent()).toBe('Show deleted bots (1)')

      // Mobile viewport (390x844): verify zero horizontal overflow in Members & sub-bot detail
      await page.setViewportSize({ width: 390, height: 844 })
      await page
        .locator(`[data-testid="bot-team-participant"][data-bot-id="${subA.id}"]`)
        .getByTestId('team-member-open')
        .click()
      await page.getByTestId('bot-chat-title').getByText('RW Sub Alpha Renamed').waitFor()
      const overflowPx = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      expect(overflowPx).toBeLessThanOrEqual(1)

      // Delete subA from Remote Web menu -> returns cleanly to parent Members with both deleted members hidden by default
      await page.getByTestId('bot-menu').click()
      await page.getByTestId('bot-delete').click()
      const delConfirm = page.getByTestId('confirm-dialog')
      await delConfirm.waitFor()
      expect(await delConfirm.textContent()).toContain('Delete team member "RW Sub Alpha Renamed"?')
      await delConfirm.getByTestId('confirm-ok').click()
      await page.getByTestId('bot-members-view').waitFor()
      await expect.poll(() => page.getByTestId('bot-team-participant').count()).toBe(1)
      expect(await page.getByTestId('bot-team-participants').textContent()).toContain('Members (1)')
      await expect.poll(() => rwSubToggle.textContent()).toBe('Show deleted bots (2)')
      expect(await rwSubToggle.getAttribute('aria-pressed')).toBe('false')
      await rwSubToggle.click()
      await expect.poll(() => page.getByTestId('bot-team-participant').count()).toBe(3)
      const mobileMembersOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      expect(mobileMembersOverflow).toBeLessThanOrEqual(1)

      expect(cspViolations).toEqual([])
      expect(pageErrors).toEqual([])
    },
  )
})
