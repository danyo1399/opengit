import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { defaultBotSettings } from '../src/shared/bots'
import { openBotsDb } from '../src/main/botsDb'
import { launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const fn of cleanups.splice(0)) await fn()
})

describe('Bots Admin access Desktop E2E (issue #231)', () => {
  test(
    'grants and revokes adminAccess via owner Edit dialogs with warning, renders Admin badge across list/sub-bot/Members/header without sub-bot inheritance, persists across restart, and has zero CSP violations',
    { timeout: 60_000 },
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-admin-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      const dbPath = path.join(userDataDir, 'bots.sqlite')
      const seed = openBotsDb(dbPath)
      try {
        seed.insertBot({
          id: 'bot-leader',
          name: 'Leader Bot',
          parentBotId: null,
          createdAt: 1_700_000_001_000,
          updatedAt: 1_700_000_001_000,
          about: 'Top-level team leader.',
          model: null,
          reasoningEffort: null,
          settings: defaultBotSettings(),
          piSessionFile: null,
          greeted: false,
          lastMessage: 'Leader ready',
          lastMessageAt: 1_700_000_001_000,
          unread: 0,
        })
        seed.insertBot({
          id: 'bot-member',
          name: 'Member Bot',
          parentBotId: 'bot-leader',
          createdAt: 1_700_000_002_000,
          updatedAt: 1_700_000_002_000,
          about: 'Direct team member.',
          model: null,
          reasoningEffort: null,
          settings: defaultBotSettings(),
          piSessionFile: null,
          greeted: false,
          lastMessage: 'Member ready',
          lastMessageAt: 1_700_000_002_000,
          unread: 0,
        })
      } finally {
        seed.close()
      }

      app = await launchApp({ userDataDir })
      await app.page.getByTestId('welcome-view').waitFor()
      const botsPage = await openBotsWindow(app)
      await botsPage.getByTestId('bots-list').waitFor()

      const cspViolations: string[] = []
      botsPage.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
          cspViolations.push(msg.text())
        }
      })

      // Neither bot starts with an Admin badge.
      expect(await botsPage.getByTestId('bot-admin-badge').count()).toBe(0)

      // Open Leader Bot chat and click Edit bot.
      const leaderRow = botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-leader"]')
      await leaderRow.locator('.og-bots__row-btn').click()
      await botsPage.getByTestId('bot-chat-view').waitFor()

      await botsPage.getByTestId('bot-edit').click()
      const toggle = botsPage.getByTestId('bot-admin-access-toggle')
      await toggle.waitFor()
      expect(await toggle.isChecked()).toBe(false)

      // High-trust warning mentions stdio MCP server commands.
      const warning = botsPage.getByTestId('bot-admin-access-warning')
      await warning.waitFor()
      expect(await warning.textContent()).toMatch(/stdio MCP server commands/i)

      // Grant Admin access to Leader Bot and save.
      await toggle.check()
      await botsPage.getByRole('button', { name: 'Save changes' }).click()

      // Admin badge appears in Bots list row AND chat header.
      await expect.poll(() => leaderRow.getByTestId('bot-admin-badge').count()).toBe(1)
      await expect.poll(() => botsPage.getByTestId('bot-chat-view').getByTestId('bot-admin-badge').count()).toBe(1)

      // Expand sub-bot group in Bots list: Member Bot must NOT inherit Admin badge.
      await leaderRow.getByTestId('bot-row-expand-toggle').click()
      const memberRow = botsPage.locator('[data-testid="bot-row"][data-bot-id="bot-member"]')
      await memberRow.waitFor()
      expect(await memberRow.getByTestId('bot-admin-badge').count()).toBe(0)

      // Open Members sub-view: Leader shows Admin badge, Member does not.
      await botsPage.getByTestId('bot-members-toggle').click()
      await botsPage.getByTestId('bot-members-view').waitFor()
      const leaderParticipant = botsPage.locator('[data-testid="bot-team-participant"][data-bot-id="bot-leader"]')
      const memberParticipant = botsPage.locator('[data-testid="bot-team-participant"][data-bot-id="bot-member"]')
      await leaderParticipant.waitFor()
      await memberParticipant.waitFor()
      expect(await leaderParticipant.getByTestId('bot-admin-badge').count()).toBe(1)
      expect(await memberParticipant.getByTestId('bot-admin-badge').count()).toBe(0)

      // Grant Admin access individually to the sub-bot via Edit team member dialog.
      await memberRow.locator('.og-bots__row-btn').click()
      await botsPage.getByTestId('bot-chat-view').waitFor()
      await botsPage.getByTestId('bot-edit').click()
      const subToggle = botsPage.getByTestId('bot-admin-access-toggle')
      await subToggle.waitFor()
      expect(await subToggle.isChecked()).toBe(false)
      await subToggle.check()
      await botsPage.getByRole('button', { name: 'Save changes' }).click()

      // Sub-bot Admin badge appears in Bots list sub-bot row and sub-bot chat header.
      await expect.poll(() => memberRow.getByTestId('bot-admin-badge').count()).toBe(1)
      await expect.poll(() => botsPage.getByTestId('bot-chat-view').getByTestId('bot-admin-badge').count()).toBe(1)

      // Revoke Admin access from Leader Bot; sub-bot keeps its own independent Admin access.
      await leaderRow.locator('.og-bots__row-btn').click()
      await botsPage.getByTestId('bot-edit').click()
      const revokeToggle = botsPage.getByTestId('bot-admin-access-toggle')
      await revokeToggle.waitFor()
      expect(await revokeToggle.isChecked()).toBe(true)
      await revokeToggle.uncheck()
      await botsPage.getByRole('button', { name: 'Save changes' }).click()

      await expect.poll(() => leaderRow.getByTestId('bot-admin-badge').count()).toBe(0)
      await expect.poll(() => botsPage.getByTestId('bot-chat-view').getByTestId('bot-admin-badge').count()).toBe(0)
      expect(await memberRow.getByTestId('bot-admin-badge').count()).toBe(1)

      // Zero inline styles on our admin section/badges and zero CSP violations.
      expect(cspViolations).toEqual([])
      const inlineStyles = await botsPage.locator('[data-testid="bot-admin-badge"][style]').count()
      expect(inlineStyles).toBe(0)

      // Verify SQLite persistence after closing app.
      await app.close()
      app = null
      const verifyDb = openBotsDb(dbPath)
      try {
        expect(verifyDb.getBot('bot-leader')?.adminAccess).toBe(false)
        expect(verifyDb.getBot('bot-member')?.adminAccess).toBe(true)
      } finally {
        verifyDb.close()
      }
    },
  )
})
