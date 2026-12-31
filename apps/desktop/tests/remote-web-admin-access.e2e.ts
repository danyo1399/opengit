import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { createBotsApi } from '../src/main/bots'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createEventBus } from '../src/main/events'
import { createPiBackend } from '../src/main/piBackend'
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

describe('Remote Web Admin access E2E (issue #231)', () => {
  test(
    'toggles adminAccess via owner-authenticated Edit dialog with warning, displays Admin badges in list/sub-bot/Members/header, blocks PATCH adminAccess bypass, and satisfies strict CSP',
    { timeout: 60_000 },
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-admin-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const eventBus = createEventBus()
      const backend = createPiBackend({
        agentDir: () => path.join(dataDir, 'agent-runtime'),
        initialSettings: {
          providers: [],
          defaultModel: null,
          chatModel: null,
          chatDisabledModels: [],
        },
      })
      const toolCatalog = new BotToolRegistry()
      const bots = createBotsApi({
        backend,
        dataDir: () => dataDir,
        toolCatalog,
        eventBus,
        emitEvent: () => undefined,
        emitSkillLibraryEvent: () => undefined,
        enableExternalSkillWatching: false,
      })
      cleanups.push(() => bots.shutdown())
      await bots.ready

      const leader = await bots.api.create({ name: 'Remote Leader', about: 'Top-level bot' })
      const member = await bots.api.create({
        name: 'Remote Member',
        about: 'Direct team member',
        parentBotId: leader.id,
      })
      expect(leader.adminAccess).toBe(false)
      expect(member.adminAccess).toBe(false)

      const remote = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: bots.api,
        eventBus,
        webDistDir,
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
        getTheme: () => 'dark',
        getProfileName: () => 'Remote Admin Test',
      })
      cleanups.push(() => remote.close())
      const { apiKey } = await remote.api.generateApiKey()
      const status = await remote.start()
      expect(status.running).toBe(true)
      expect(status.url).toBeTruthy()

      // Verify PATCH /api/bots/:id cannot set adminAccess (must use dedicated POST /api/bots/:id/admin-access).
      const loginRes = await fetch(`${status.url}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey }),
      })
      expect(loginRes.status).toBe(200)
      const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''
      const patchRes = await fetch(`${status.url}/api/bots/${encodeURIComponent(leader.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'Remote Leader', adminAccess: true }),
      })
      expect(patchRes.status).toBe(200)
      const patched = (await patchRes.json()) as { adminAccess?: boolean }
      expect(patched.adminAccess).toBe(false)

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

      // Neither bot starts with an Admin badge.
      expect(await page.getByTestId('bot-admin-badge').count()).toBe(0)

      // Open leader bot and open Edit bot dialog.
      const leaderRow = page.locator(`[data-testid="bot-row"][data-bot-id="${leader.id}"]`)
      await leaderRow.locator('.rw-bot-row__btn').click()
      await page.getByTestId('bot-chat-title').waitFor()

      await page.getByTestId('bot-menu').click()
      await page.getByRole('button', { name: /Edit bot/i }).click()
      await page.getByTestId('bot-form-dialog').waitFor()

      const toggle = page.getByTestId('bot-admin-access-toggle')
      await toggle.waitFor()
      expect(await toggle.isChecked()).toBe(false)
      const warning = page.getByTestId('bot-admin-access-warning')
      expect(await warning.textContent()).toMatch(/stdio MCP server commands/i)

      await toggle.check()
      await page.getByTestId('bot-dialog-submit').click()
      await page.getByTestId('bot-form-dialog').waitFor({ state: 'detached' })

      // Admin badge appears on leader in Bots list and chat header, but NOT on sub-bot.
      await expect.poll(() => leaderRow.getByTestId('bot-admin-badge').count()).toBe(1)
      await expect.poll(() => page.locator('.rw-topbar').getByTestId('bot-admin-badge').count()).toBe(1)

      await leaderRow.getByTestId('bot-row-expand-toggle').click()
      const memberRow = page.locator(`[data-testid="bot-row"][data-bot-id="${member.id}"]`)
      await memberRow.waitFor()
      expect(await memberRow.getByTestId('bot-admin-badge').count()).toBe(0)

      // Open Members sub-view: leader shows Admin badge, member does not.
      await page.getByTestId('bot-members-toggle').click()
      await page.getByTestId('bot-members-view').waitFor()
      const leaderParticipant = page.locator(`[data-testid="bot-team-participant"][data-bot-id="${leader.id}"]`)
      const memberParticipant = page.locator(`[data-testid="bot-team-participant"][data-bot-id="${member.id}"]`)
      await leaderParticipant.waitFor()
      await memberParticipant.waitFor()
      expect(await leaderParticipant.getByTestId('bot-admin-badge').count()).toBe(1)
      expect(await memberParticipant.getByTestId('bot-admin-badge').count()).toBe(0)

      // Grant Admin access individually to the sub-bot via Edit team member dialog.
      await memberRow.locator('.rw-bot-row__btn').click()
      await page.getByTestId('bot-menu').click()
      await page.getByRole('button', { name: /Edit team member/i }).click()
      await page.getByTestId('bot-form-dialog').waitFor()
      await page.getByTestId('bot-admin-access-toggle').check()
      await page.getByTestId('bot-dialog-submit').click()
      await page.getByTestId('bot-form-dialog').waitFor({ state: 'detached' })

      await expect.poll(() => memberRow.getByTestId('bot-admin-badge').count()).toBe(1)
      await expect.poll(() => page.locator('.rw-topbar').getByTestId('bot-admin-badge').count()).toBe(1)

      // Zero CSP violations and zero inline styles on admin elements.
      expect(cspViolations).toEqual([])
      expect(await page.locator('[data-testid="bot-admin-badge"][style]').count()).toBe(0)
    },
  )
})
