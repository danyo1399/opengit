import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { createBotsApi } from '../src/main/bots'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createEventBus } from '../src/main/events'
import type { AiBackend } from '../src/main/aiBackend'
import { createRemoteWebServer } from '../src/main/remoteWebServer'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webDistDir = path.resolve(__dirname, '../out/remote-web')

const cleanups: Array<() => Promise<void>> = []
let browser: Browser | null = null

afterEach(async () => {
  await browser?.close()
  browser = null
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => undefined)
  }
})

function createMinimalBackend(): AiBackend {
  return {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return []
    },
    async listChatModels() {
      return []
    },
    async resolveModel() {
      return null
    },
    async runReadOnlyTask() {
      return { text: '', model: { provider: 'openai', id: 'gpt-4o', name: 'GPT-4o', reasoning: false, images: false } }
    },
    async syncSettings() {},
    shutdown() {},
    async complete() {
      return { text: '', model: { provider: 'openai', id: 'gpt-4o', name: 'GPT-4o', reasoning: false, images: false } }
    },
    async createChatSession() {
      throw new Error('not used')
    },
  } as unknown as AiBackend
}

describe('Remote Web Skill Library, Include in all bots, and External Sources E2E', () => {
  test(
    'supports Skill Library CRUD, Include in all bots, sanitized External sources, per-bot Knowledge inclusion/opt-out/copy/duplicate, SSE live updates, and zero CSP violations',
    { timeout: 90_000 },
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-skilllib-e2e-'))
      const extRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-extskills-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))
      cleanups.push(() => fs.rm(extRoot, { recursive: true, force: true }))

      // Seed an external skill bundle in extRoot.
      const bundleDir = path.join(extRoot, 'rw-ext-bundle')
      await fs.mkdir(path.join(bundleDir, 'scripts'), { recursive: true })
      await fs.writeFile(
        path.join(bundleDir, 'SKILL.md'),
        '---\nname: rw-ext-bundle\ndescription: Remote Web external bundle\n---\n\n# Remote External\n\nSafe instructions.',
        'utf8',
      )
      await fs.writeFile(path.join(bundleDir, 'scripts', 'helper.mjs'), 'console.log("ok")\n', 'utf8')

      const eventBus = createEventBus()
      cleanups.push(async () => eventBus.dispose())

      const toolCatalog = new BotToolRegistry()
      const botsSvc = createBotsApi({
        backend: createMinimalBackend(),
        dataDir: () => dataDir,
        toolCatalog,
        eventBus,
        defaultExternalSkillsDir: extRoot,
      })
      cleanups.push(() => botsSvc.shutdown())

      const botAlpha = await botsSvc.api.create({ name: 'RW Alpha', about: '' })
      await botsSvc.api.create({ name: 'RW Beta', about: '' })
      await botsSvc.api.saveSkill(botAlpha.id, {
        name: 'alpha-local',
        description: 'Local skill on RW Alpha',
        content: '# Alpha Local',
      })

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: botsSvc.api,
        eventBus,
        webDistDir,
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
        getTheme: () => 'dark',
        getProfileName: () => 'Remote Test',
      })
      const { apiKey } = await server.api.generateApiKey()
      const status = await server.start()
      cleanups.push(() => server.close())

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

      await page.goto(status.url!, { waitUntil: 'networkidle' })
      await page.getByTestId('remote-login-key').fill(apiKey)
      await page.getByTestId('remote-login-submit').click()
      await page.getByTestId('remote-app-shell').waitFor({ timeout: 15_000 })

      // Open Skill Library from the Workspace & App menu.
      await page.getByTestId('remote-workspace-menu-toggle').click()
      await page.getByTestId('bots-open-skill-library').click()
      await page.getByTestId('skill-library-view').waitFor()

      // External bundle appears with External badge and NEVER leaks raw local OS paths into the DOM!
      await page.getByTestId('skill-library-list').filter({ hasText: 'rw-ext-bundle' }).waitFor({ timeout: 10_000 })
      const bodyText = await page.locator('body').innerText()
      expect(bodyText).not.toContain(extRoot)
      expect(bodyText).not.toContain(dataDir)

      // Open external skill detail & verify manifest + trust warning + no raw local paths.
      await page
        .locator('[data-testid="skill-library-item"][data-skill-source="external"]')
        .getByTestId('skill-library-open')
        .click()
      await page.getByTestId('skill-library-external-trust-warning').waitFor()
      await page.getByTestId('skill-library-external-files').filter({ hasText: 'scripts/helper.mjs' }).waitFor()
      expect(await page.locator('body').innerText()).not.toContain(extRoot)
      await page.getByTestId('skill-library-detail-back').click()

      // Create a managed library skill with uploaded script attachment and Include in all bots enabled.
      await page.getByTestId('skill-library-new').click()
      expect(await page.getByTestId('skill-library-description-count').textContent()).toBe('0 / 1000')
      await page.getByTestId('skill-library-name').fill('rw-checklist')
      await page.getByTestId('skill-library-description').fill('x'.repeat(1_005))
      await page.getByTestId('skill-library-include-all-checkbox').check()
      await page.getByTestId('skill-library-content').fill('# RW Checklist\n\n- Step 1\n- Step 2')
      expect(await page.getByTestId('skill-library-description-count').textContent()).toBe('1005 / 1000')
      await page.getByTestId('skill-library-description-warning').waitFor()
      await page.getByTestId('skill-library-save').click()
      await page.getByTestId('skill-library-error').waitFor()
      expect(await page.getByTestId('skill-library-error').textContent()).toContain('1000')

      const rwLibDesc = `Remote Web shared checklist: ${'c'.repeat(211)}`
      expect(rwLibDesc.length).toBe(240)
      await page.getByTestId('skill-library-description').fill(rwLibDesc)
      expect(await page.getByTestId('skill-library-description-count').textContent()).toBe('240 / 1000')
      expect(await page.getByTestId('skill-library-description-warning').count()).toBe(0)
      await page.getByTestId('skill-library-file-input').setInputFiles({
        name: 'run.mjs',
        mimeType: 'text/javascript',
        buffer: Buffer.from('console.log("rw-ok");\n'),
      })
      await page.getByTestId('skill-library-attachment-pending').filter({ hasText: 'run.mjs' }).waitFor()
      await page.getByTestId('skill-library-save').click()

      await page.getByTestId('skill-library-detail-name').filter({ hasText: 'rw-checklist' }).waitFor({ timeout: 10_000 })
      await page.getByTestId('skill-library-detail-counts').filter({ hasText: 'Included in 2 bots' }).waitFor()

      // Open RW Alpha -> Knowledge -> verify rw-checklist inherited via all bots, opt out, and Copy alpha-local to Library!
      await page.locator('[data-testid="bot-row"]', { hasText: 'RW Alpha' }).locator('.rw-bot-row__btn').click()
      await page.getByTestId('bot-chat-title').filter({ hasText: 'RW Alpha' }).waitFor({ timeout: 10_000 })
      await page.getByTestId('bot-knowledge-toggle').click()
      await page.getByTestId('bot-knowledge-view').waitFor()

      const inheritedRow = page.locator('[data-testid="bot-knowledge-item"][data-skill-source="library"]')
      await inheritedRow.filter({ hasText: 'rw-checklist' }).waitFor({ timeout: 10_000 })
      await inheritedRow.getByTestId('bot-knowledge-all-bots-badge').filter({ hasText: 'Included via all bots' }).waitFor()

      // Opt out RW Alpha (confirming opt-out dialog).
      const pickerLibRow = page.locator('[data-testid="bot-library-picker-item"][data-skill-source="library"]')
      await pickerLibRow.getByTestId('bot-library-opt-out-btn').click()
      const optOutDialog = page.getByRole('dialog').filter({ hasText: /Opt out of "rw-checklist"/i })
      await optOutDialog.waitFor()
      await optOutDialog.getByRole('button', { name: 'Opt out' }).click()
      await pickerLibRow.filter({ hasText: 'Opted out' }).waitFor({ timeout: 10_000 })
      await vi.waitFor(async () => {
        expect(await inheritedRow.count()).toBe(0)
      })

      // Include external skill rw-ext-bundle on RW Alpha (accepting trust confirmation dialog).
      const pickerExtRow = page.locator('[data-testid="bot-library-picker-item"][data-skill-source="external"]')
      await pickerExtRow.getByTestId('bot-library-include-btn').click()
      const trustDialog = page.getByRole('dialog').filter({ hasText: /OS user permissions/i })
      await trustDialog.waitFor()
      await trustDialog.getByRole('button', { name: 'Include skill' }).click()
      await page
        .locator('[data-testid="bot-knowledge-item"][data-skill-source="external"]')
        .filter({ hasText: 'rw-ext-bundle' })
        .waitFor({ timeout: 10_000 })

      // Copy local skill alpha-local to Skill Library.
      await page
        .locator('[data-testid="bot-knowledge-item"]', { hasText: 'alpha-local' })
        .getByTestId('bot-knowledge-copy-to-library')
        .click()

      // Switch to RW Beta -> Knowledge -> Duplicate rw-checklist to bot (Issue 9 race check: opens local detail immediately!).
      await page.locator('[data-testid="bot-row"]', { hasText: 'RW Beta' }).locator('.rw-bot-row__btn').click()
      await page.getByTestId('bot-chat-title').filter({ hasText: 'RW Beta' }).waitFor({ timeout: 10_000 })
      await page.getByTestId('bot-knowledge-toggle').click()
      await page
        .locator('[data-testid="bot-knowledge-item"][data-skill-source="library"]')
        .filter({ hasText: 'rw-checklist' })
        .getByTestId('bot-knowledge-open-shared')
        .click()
      await page.getByTestId('bot-shared-skill-detail').waitFor()
      await page.getByTestId('bot-shared-skill-duplicate').click()
      await page.getByTestId('bot-skill-detail-name').filter({ hasText: 'rw-checklist' }).waitFor({ timeout: 10_000 })
      await page.getByTestId('bot-skill-detail-back').click()

      // Open Skill Library via Manage Library button and verify alpha-local is listed.
      await page.getByTestId('bot-knowledge-open-library').click()
      await page.getByTestId('skill-library-list').filter({ hasText: 'alpha-local' }).waitFor({ timeout: 10_000 })

      // Live SSE update: mutate Skill Library directly on backend and verify UI updates live via bots:skill-library SSE!
      const sseLib = await botsSvc.api.saveLibrarySkill({
        name: 'sse-live-skill',
        description: 'Pushed from backend over SSE',
        content: '# SSE Live\n\nOriginal shared instructions.',
      })
      await page.getByTestId('skill-library-list').filter({ hasText: 'sse-live-skill' }).waitFor({ timeout: 10_000 })

      // Per-bot Skill Library amendments E2E on Remote Web:
      // Include sse-live-skill on RW Alpha and attach an amendment via bot tool catalog -> live SSE updates!
      await botsSvc.api.setBotSkillInclusion(botAlpha.id, { source: 'library', id: String(sseLib.skill.id) }, 'include')
      const amendRes = await toolCatalog.executeTool(
        'amend_skill',
        {
          name: 'sse-live-skill',
          summary: 'RW Alpha local tweak',
          content: '**Important:** Use `rw-staging` endpoint.',
        },
        {
          botId: botAlpha.id,
          homeDir: botsSvc.getBotContext(botAlpha.id)!.homeDir,
          profileIdentity: {
            profileId: 'rw-e2e',
            profileName: 'Remote Test',
            authorName: 'Test',
            email: 'test@example.com',
          },
          emit: () => undefined,
        },
      )
      expect(amendRes.isError).toBeFalsy()

      // Skill Library summary shows "1 amendment"; detail shows Bot amendments (1) with Active status, summary, Markdown, Copy, and delete impact warning.
      const sseLibRow = page.locator('[data-testid="skill-library-item"]').filter({ hasText: 'sse-live-skill' })
      await sseLibRow.getByTestId('skill-library-amendment-count').filter({ hasText: '1 amendment' }).waitFor({ timeout: 10_000 })
      await sseLibRow.getByTestId('skill-library-open').click()
      await page.getByTestId('skill-library-amendments-heading').filter({ hasText: 'Bot amendments (1)' }).waitFor({ timeout: 10_000 })
      const rwAmItem = page.getByTestId('skill-library-amendment-item')
      await rwAmItem.getByTestId('skill-library-amendment-bot-name').filter({ hasText: 'RW Alpha' }).waitFor()
      await rwAmItem.getByTestId('skill-library-amendment-status').filter({ hasText: 'Active' }).waitFor()
      await rwAmItem.getByTestId('skill-library-amendment-summary').filter({ hasText: 'RW Alpha local tweak' }).waitFor()
      await rwAmItem.getByTestId('skill-library-amendment-content').filter({ hasText: 'rw-staging' }).waitFor()
      await rwAmItem.getByTestId('skill-library-amendment-copy').waitFor()

      // Delete dialog warns about the 1 bot-specific amendment (cancel without deleting).
      await page.getByTestId('skill-library-detail-delete').click()
      const rwDelAmendDialog = page.getByRole('dialog').filter({ hasText: /Delete library skill "sse-live-skill"/i })
      await rwDelAmendDialog.waitFor()
      await expect(rwDelAmendDialog.innerText()).resolves.toMatch(/1 bot-specific amendment.*RW Alpha/i)
      await rwDelAmendDialog.getByRole('button', { name: 'Cancel' }).click()

      // Open RW Alpha Bot Knowledge -> verify Amended badge on row, detail view amendment section, and confirmed Remove amendment!
      await page.locator('[data-testid="bot-row"]', { hasText: 'RW Alpha' }).locator('.rw-bot-row__btn').click()
      await page.getByTestId('bot-chat-title').filter({ hasText: 'RW Alpha' }).waitFor({ timeout: 10_000 })
      await page.getByTestId('bot-knowledge-toggle').click()
      const rwAmendedRow = page
        .locator('[data-testid="bot-knowledge-item"][data-skill-source="library"]')
        .filter({ hasText: 'sse-live-skill' })
      await rwAmendedRow.getByTestId('bot-knowledge-amended-badge').filter({ hasText: 'Amended' }).waitFor({ timeout: 10_000 })
      await rwAmendedRow.getByTestId('bot-knowledge-open-shared').click()
      await page.getByTestId('bot-shared-skill-amendment').waitFor({ timeout: 10_000 })
      await page.getByTestId('bot-shared-skill-amendment-summary').filter({ hasText: 'RW Alpha local tweak' }).waitFor()
      await page.getByTestId('bot-shared-skill-remove-amendment').click()
      const rwRemoveAmDialog = page.getByRole('dialog').filter({ hasText: /Remove amendment for "sse-live-skill"/i })
      await rwRemoveAmDialog.waitFor()
      await rwRemoveAmDialog.getByRole('button', { name: 'Remove amendment' }).click()
      await vi.waitFor(async () => {
        expect(await page.getByTestId('bot-shared-skill-amendment').count()).toBe(0)
      }, { timeout: 10_000 })

      // Navigate back to Skill Library via header action to continue delete check.
      await page.getByTestId('bot-skill-detail-back').click()
      await page.getByTestId('bot-knowledge-open-library').click()

      // Delete rw-checklist (RW Alpha opted out and RW Beta duplicated/unlinked -> 0 bots, or include on RW Beta via SSE first).
      await botsSvc.api.setBotSkillInclusion(botAlpha.id, { source: 'library', id: '1' }, 'include')
      await page
        .locator('[data-testid="skill-library-item"]', { hasText: 'rw-checklist' })
        .getByTestId('skill-library-open')
        .click()
      await page.getByTestId('skill-library-detail-delete').click()
      await page.getByRole('dialog').filter({ hasText: /1 bot/i }).waitFor()
      await page.getByRole('dialog').getByRole('button', { name: /Delete library skill/i }).click()
      await vi.waitFor(async () => {
        const text = await page.getByTestId('skill-library-list').innerText()
        expect(text).not.toContain('rw-checklist')
      }, { timeout: 10_000 })

      // Verify mobile viewport renders Skill Library cleanly without errors.
      await page.setViewportSize({ width: 390, height: 844 })
      await page.getByTestId('skill-library-view').waitFor()

      expect(cspViolations).toEqual([])
      expect(pageErrors).toEqual([])
    },
  )
})
