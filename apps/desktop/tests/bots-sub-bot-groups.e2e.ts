/**
 * End-to-end tests for #227: expandable sub-bot groups under parent bots
 * in the main Bots list across Desktop Electron (wide + narrow < 768px)
 * and Remote Web (desktop + mobile 390x844).
 */
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentModelInfo } from '../src/shared/agentChat'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { createEventBus } from '../src/main/events'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import { cleanupFixtures } from './fixture'
import { buildDir, launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
let browser: Browser | null = null
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  await browser?.close().catch(() => {})
  browser = null
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  await cleanupFixtures()
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  reasoning: false,
  images: false,
}

function makeFakeBackend(): AiBackend {
  return {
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
      if (sessionOptions.sessionFile && !existsSync(sessionOptions.sessionFile)) {
        await fs.mkdir(path.dirname(sessionOptions.sessionFile), { recursive: true })
        await fs.writeFile(sessionOptions.sessionFile, '', 'utf8')
      }
      return {
        get model() {
          return TEST_MODEL
        },
        get isStreaming() {
          return false
        },
        sessionFile: sessionOptions.sessionFile,
        subscribe(l) {
          listeners.add(l)
          return () => listeners.delete(l)
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        async prompt() {},
        async steer() {},
        async abort() {},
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
          return { summary: 'ok', tokensBefore: 100 }
        },
        dispose() {
          listeners.clear()
        },
      }
    },
    shutdown() {},
  }
}

describe('Bots: expandable sub-bot groups (#227, #253)', () => {
  test(
    'Desktop Electron (wide & narrow): default collapse, independent toggle/keyboard/ARIA, plain expanded groups, parent-avatar-aligned sub-bot avatars on flush full-width rows, collapsed activity, sub-bot actions, auto-expand without fighting manual collapse, origin-aware narrow Back, and restart reset',
    { timeout: 90_000 },
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-227-desktop-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      // Seed DB with two parent bots (one with 2 sub-bots, one solo) + a deleted sub-bot history
      const seedEventBus = createEventBus()
      const seedMgr = createBotsApi({ backend: makeFakeBackend(), dataDir: () => userDataDir, eventBus: seedEventBus })
      const grpWork = await seedMgr.api.createGroup('Work')
      const lead = await seedMgr.api.create({ name: 'Lead Alpha', about: 'Leads Alpha team.' })
      const solo = await seedMgr.api.create({ name: 'Solo Beta', about: 'No sub-bots.' })
      await seedMgr.api.setBotGroup(lead.id, grpWork.id)

      const subOld = await seedMgr.api.create({
        name: 'Sub Older',
        about: 'Older worker.',
        parentBotId: lead.id,
      })
      const subNew = await seedMgr.api.create({
        name: 'Sub Newer',
        about: 'Newer worker.',
        parentBotId: lead.id,
      })
      const subDeleted = await seedMgr.api.create({
        name: 'Sub Left',
        about: 'Will be deleted.',
        parentBotId: lead.id,
      })
      await seedMgr.api.delete(subDeleted.id)

      const db = seedMgr.getDb()!
      const now = Date.now()
      db.updateBot(lead.id, { lastMessage: 'Lead preview', lastMessageAt: now - 5000, unread: 1, updatedAt: now })
      db.updateBot(subOld.id, { lastMessage: 'Old preview', lastMessageAt: now - 20_000, unread: 2, updatedAt: now })
      db.updateBot(subNew.id, { lastMessage: 'New preview', lastMessageAt: now - 1000, unread: 3, updatedAt: now })
      await seedMgr.shutdown()
      seedEventBus.dispose()

      app = await launchApp({ userDataDir })
      await app.page.getByTestId('welcome-view').waitFor()
      const botsPage = await openBotsWindow(app)
      await botsPage.getByTestId('bots-list').waitFor()

      const leadRow = botsPage.locator(`[data-testid="bot-row"][data-bot-id="${lead.id}"]`)
      const soloRow = botsPage.locator(`[data-testid="bot-row"][data-bot-id="${solo.id}"]`)
      const leadToggle = leadRow.getByTestId('bot-row-expand-toggle')
      const workGroup = botsPage.locator(`[data-testid="bot-group"][data-group-id="${grpWork.id}"]`)

      // 1. Default collapsed, zero-sub-bot row unchanged, section header shows top-level count=1 and aggregated unread=6
      await leadToggle.waitFor()
      expect(await leadToggle.getAttribute('aria-expanded')).toBe('false')
      expect(await leadToggle.getAttribute('aria-controls')).toBe(`og-bot-sublist-${lead.id}`)
      expect(await leadToggle.getAttribute('aria-label')).toContain('2 team members')
      expect(await soloRow.getByTestId('bot-row-expand-toggle').count()).toBe(0)
      expect(await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${subNew.id}"]`).count()).toBe(0)
      expect(await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${subDeleted.id}"]`).count()).toBe(0)
      expect(await workGroup.getByTestId('bot-group-count').textContent()).toBe('1')
      expect(await workGroup.getAttribute('data-bot-count')).toBe('1')
      expect(await workGroup.getByTestId('bot-group-unread').textContent()).toBe('6')

      // 2. Collapsed-only aggregate sub-bot activity shows 5 unread without mutating parent's own unread (1) or removing Team pill
      const collapsedActivity = leadRow.getByTestId('bot-row-subbot-activity')
      await collapsedActivity.waitFor()
      expect(await collapsedActivity.getAttribute('data-child-unread')).toBe('5')
      expect(await leadRow.getByTestId('bot-unread-badge').textContent()).toBe('1')
      expect(await leadRow.getAttribute('data-unread')).toBe('1')
      expect(await leadRow.getByTestId('bot-row-team-indicator').count()).toBe(1)

      // 3. Keyboard Space on toggle expands without opening parent chat; expanded group has no tint/accent box-shadow,
      // sub-bot list items stay flush full-width while sub-bot avatars align vertically with parent avatar (30px inset), sorted by recency, no nested button/bot-row
      await leadToggle.focus()
      await botsPage.keyboard.press('Space')
      await expect.poll(() => leadToggle.getAttribute('aria-expanded')).toBe('true')
      expect(await botsPage.getByTestId('bot-chat-view').count()).toBe(0)
      expect(await leadRow.getByTestId('bot-row-subbot-activity').count()).toBe(0)

      const measureDesktopGroupGeometry = () =>
        botsPage.evaluate((ids) => {
          const groupEl = document.querySelector(
            `[data-testid="bot-parent-group"][data-parent-bot-id="${ids.leadId}"]`,
          ) as HTMLElement
          const parentEl = document.querySelector(`[data-testid="bot-row"][data-bot-id="${ids.leadId}"]`) as HTMLElement
          const soloEl = document.querySelector(`[data-testid="bot-row"][data-bot-id="${ids.soloId}"]`) as HTMLElement
          const subNewEl = document.querySelector(`[data-testid="bot-row"][data-bot-id="${ids.subNewId}"]`) as HTMLElement
          const subOldEl = document.querySelector(`[data-testid="bot-row"][data-bot-id="${ids.subOldId}"]`) as HTMLElement
          const sublist = document.getElementById(`og-bot-sublist-${ids.leadId}`)!
          const childOrder = Array.from(sublist.querySelectorAll('[data-testid="bot-row"]')).map((el) =>
            el.getAttribute('data-bot-id'),
          )
          const groupStyle = getComputedStyle(groupEl)
          const expandRect = (
            parentEl.querySelector('[data-testid="bot-row-expand-toggle"]') as HTMLElement
          ).getBoundingClientRect()
          const parentAvatarRect = (parentEl.querySelector('.og-bot-avatar') as HTMLElement).getBoundingClientRect()
          const soloBtn = soloEl.querySelector('.og-bots__row-btn') as HTMLElement
          const soloAvatarRect = (soloEl.querySelector('.og-bot-avatar') as HTMLElement).getBoundingClientRect()
          const subNewBtn = subNewEl.querySelector('.og-bots__row-btn') as HTMLElement
          const subOldBtn = subOldEl.querySelector('.og-bots__row-btn') as HTMLElement
          const subNewAvatarRect = (subNewEl.querySelector('.og-bot-avatar') as HTMLElement).getBoundingClientRect()
          const subOldAvatarRect = (subOldEl.querySelector('.og-bot-avatar') as HTMLElement).getBoundingClientRect()
          const parentRect = parentEl.getBoundingClientRect()
          const subNewRect = subNewEl.getBoundingClientRect()
          const subNewBtnRect = subNewBtn.getBoundingClientRect()
          const nestedButtons = document.querySelectorAll('button button').length
          const nestedRows = parentEl.querySelectorAll('[data-testid="bot-row"]').length
          const inlineStyles = document.querySelectorAll('[data-testid="bots-list"] [style]').length
          return {
            groupBg: groupStyle.backgroundColor,
            groupBoxShadow: groupStyle.boxShadow,
            parentX: parentRect.x,
            parentWidth: parentRect.width,
            subNewX: subNewRect.x,
            subNewWidth: subNewRect.width,
            subNewBtnX: subNewBtnRect.x,
            subNewBtnWidth: subNewBtnRect.width,
            subNewPaddingLeft: parseFloat(getComputedStyle(subNewEl).paddingLeft),
            subOldPaddingLeft: parseFloat(getComputedStyle(subOldEl).paddingLeft),
            subNewBtnPaddingLeft: parseFloat(getComputedStyle(subNewBtn).paddingLeft),
            subOldBtnPaddingLeft: parseFloat(getComputedStyle(subOldBtn).paddingLeft),
            soloBtnPaddingLeft: parseFloat(getComputedStyle(soloBtn).paddingLeft),
            expandRight: expandRect.x + expandRect.width,
            parentAvatarX: parentAvatarRect.x,
            parentAvatarCenter: parentAvatarRect.x + parentAvatarRect.width / 2,
            soloAvatarX: soloAvatarRect.x,
            subNewAvatarX: subNewAvatarRect.x,
            subNewAvatarCenter: subNewAvatarRect.x + subNewAvatarRect.width / 2,
            subOldAvatarX: subOldAvatarRect.x,
            subOldAvatarCenter: subOldAvatarRect.x + subOldAvatarRect.width / 2,
            subNewDraggable: subNewEl.getAttribute('draggable'),
            childOrder,
            nestedButtons,
            nestedRows,
            inlineStyles,
          }
        }, { leadId: lead.id, soloId: solo.id, subNewId: subNew.id, subOldId: subOld.id })

      const geometry = await measureDesktopGroupGeometry()
      expect(geometry.groupBg).toBe('rgba(0, 0, 0, 0)')
      expect(geometry.groupBoxShadow).toBe('none')
      expect(geometry.childOrder).toEqual([subNew.id, subOld.id])
      expect(geometry.subNewPaddingLeft).toBe(0)
      expect(geometry.subOldPaddingLeft).toBe(0)
      expect(geometry.subNewBtnPaddingLeft).toBe(30)
      expect(geometry.subOldBtnPaddingLeft).toBe(30)
      expect(geometry.soloBtnPaddingLeft).toBe(10)
      expect(Math.abs(geometry.subNewX - geometry.parentX)).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.subNewWidth - geometry.parentWidth)).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.subNewBtnX - geometry.subNewX)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(geometry.subNewBtnWidth - geometry.subNewWidth)).toBeLessThanOrEqual(0.5)
      expect(geometry.expandRight).toBeLessThanOrEqual(geometry.parentAvatarX + 0.5)
      expect(Math.abs(geometry.subNewAvatarX - geometry.parentAvatarX)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(geometry.subNewAvatarCenter - geometry.parentAvatarCenter)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(geometry.subOldAvatarX - geometry.parentAvatarX)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(geometry.subOldAvatarCenter - geometry.parentAvatarCenter)).toBeLessThanOrEqual(0.5)
      expect(geometry.soloAvatarX).toBeLessThan(geometry.parentAvatarX)
      expect(geometry.subNewDraggable).toBe('false')
      expect(geometry.nestedButtons).toBe(0)
      expect(geometry.nestedRows).toBe(0)
      expect(geometry.inlineStyles).toBe(0)

      // 4. Sub-bot row displays Team member badge, omits Pin/Team/Members hover & context actions, and uses Edit/Delete team member copy
      const subNewRow = botsPage.locator(`[data-testid="bot-row"][data-bot-id="${subNew.id}"]`)
      expect(await subNewRow.getByTestId('bot-parent-badge').textContent()).toContain('Team member of Lead Alpha')
      expect(await subNewRow.getByTestId('bot-row-pin-btn').count()).toBe(0)
      expect(await subNewRow.getByTestId('bot-row-team-btn').count()).toBe(0)
      expect(await subNewRow.getByTestId('bot-row-members-btn').count()).toBe(0)

      await subNewRow.click({ button: 'right' })
      expect(await botsPage.getByRole('menuitem', { name: 'Edit team member…' }).isVisible()).toBe(true)
      expect(await botsPage.getByRole('menuitem', { name: 'Delete team member…' }).isVisible()).toBe(true)
      expect(await botsPage.getByRole('menuitem', { name: 'New conversation…' }).isVisible()).toBe(true)
      expect(await botsPage.getByRole('menuitem', { name: /Pin to top|Unpin from top/i }).count()).toBe(0)
      expect(await botsPage.getByRole('menuitem', { name: 'Move to section' }).count()).toBe(0)
      expect(await botsPage.getByRole('menuitem', { name: 'Open team' }).count()).toBe(0)
      expect(await botsPage.getByRole('menuitem', { name: 'Members' }).count()).toBe(0)
      await botsPage.keyboard.press('Escape')

      // 5. Clicking sub-bot row opens its chat with full-width active styling; manually collapsing parent while sub-bot is open is NOT overridden by live bots:list updates
      await subNewRow.locator('.og-bots__row-btn').click()
      await botsPage.getByTestId('bot-chat-title').getByText('Sub Newer').waitFor()
      const activeSubRowCheck = await botsPage.evaluate((subId) => {
        const subEl = document.querySelector(`[data-testid="bot-row"][data-bot-id="${subId}"]`) as HTMLElement
        const subBtn = subEl.querySelector('.og-bots__row-btn') as HTMLElement
        return {
          rowRect: subEl.getBoundingClientRect().toJSON(),
          btnRect: subBtn.getBoundingClientRect().toJSON(),
          btnBg: getComputedStyle(subBtn).backgroundColor,
        }
      }, subNew.id)
      expect(Math.abs(activeSubRowCheck.btnRect.x - activeSubRowCheck.rowRect.x)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(activeSubRowCheck.btnRect.width - activeSubRowCheck.rowRect.width)).toBeLessThanOrEqual(0.5)
      expect(activeSubRowCheck.btnBg).not.toBe('rgba(0, 0, 0, 0)')

      await leadToggle.click()
      await expect.poll(() => leadToggle.getAttribute('aria-expanded')).toBe('false')

      // Trigger a live bots:list update via bot rename on Solo Beta
      await app.page.evaluate(
        (id: string) => window.opengit.invoke('bots.update', [id, { name: 'Solo Beta Live' }]),
        solo.id,
      )
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${solo.id}"]`).getByText('Solo Beta Live').waitFor()
      expect(await leadToggle.getAttribute('aria-expanded')).toBe('false')

      // 6. Auto-expand when opening a sub-bot from parent's Members sub-view
      await leadRow.locator('.og-bots__row-btn').click()
      await botsPage.getByTestId('bot-members-toggle').click()
      await botsPage.getByTestId('bot-members-view').waitFor()
      await botsPage
        .locator(`[data-testid="bot-team-participant"][data-bot-id="${subOld.id}"]`)
        .getByTestId('team-member-open')
        .click()
      await botsPage.getByTestId('bot-chat-title').getByText('Sub Older').waitFor()
      await expect.poll(() => leadToggle.getAttribute('aria-expanded')).toBe('true')

      // 7. Narrow viewport (< 768px): origin-aware Back navigation + preserved expanded state within session
      await botsPage.setViewportSize({ width: 520, height: 760 })
      // Currently opened from Members -> bot-back returns to Lead Alpha's Members sub-view
      await botsPage.getByTestId('bot-back').click()
      await botsPage.getByTestId('bot-members-view').waitFor()
      // Go back to Team -> Chat -> Bots list
      await botsPage.getByTestId('bot-members-back').click()
      await botsPage.getByTestId('bot-team-back').click()
      await botsPage.getByTestId('bot-back').click()
      await botsPage.getByTestId('bot-list-view').waitFor()

      // Lead Alpha stayed expanded across narrow list <-> detail navigation; verify narrow-viewport alignment & plain group styling
      const narrowLeadToggle = botsPage
        .locator(`[data-testid="bot-row"][data-bot-id="${lead.id}"]`)
        .getByTestId('bot-row-expand-toggle')
      expect(await narrowLeadToggle.getAttribute('aria-expanded')).toBe('true')
      const narrowGeometry = await measureDesktopGroupGeometry()
      expect(narrowGeometry.groupBg).toBe('rgba(0, 0, 0, 0)')
      expect(narrowGeometry.groupBoxShadow).toBe('none')
      expect(narrowGeometry.subNewPaddingLeft).toBe(0)
      expect(narrowGeometry.subNewBtnPaddingLeft).toBe(30)
      expect(Math.abs(narrowGeometry.subNewAvatarX - narrowGeometry.parentAvatarX)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(narrowGeometry.subNewAvatarCenter - narrowGeometry.parentAvatarCenter)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(narrowGeometry.subOldAvatarX - narrowGeometry.parentAvatarX)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(narrowGeometry.subOldAvatarCenter - narrowGeometry.parentAvatarCenter)).toBeLessThanOrEqual(0.5)

      // Open Sub Older directly from main Bots list -> bot-back returns to Bots list (NOT Members), preserving expansion!
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${subOld.id}"] .og-bots__row-btn`).click()
      await botsPage.getByTestId('bot-chat-title').getByText('Sub Older').waitFor()
      await botsPage.getByTestId('bot-back').click()
      await botsPage.getByTestId('bot-list-view').waitFor()
      expect(await narrowLeadToggle.getAttribute('aria-expanded')).toBe('true')

      // Open Sub Older again from main Bots list, then click Team member of Lead Alpha banner -> ALWAYS opens parent Members!
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${subOld.id}"] .og-bots__row-btn`).click()
      await botsPage.getByTestId('bot-chat-title').getByText('Sub Older').waitFor()
      await botsPage.getByTestId('bot-subbot-parent-badge').click()
      await botsPage.getByTestId('bot-members-view').waitFor()

      // Verify zero horizontal overflow on narrow Desktop Bots list
      await botsPage.getByTestId('bot-members-back').click()
      await botsPage.getByTestId('bot-team-back').click()
      await botsPage.getByTestId('bot-back').click()
      await botsPage.getByTestId('bot-list-view').waitFor()
      const narrowOverflow = await botsPage.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      )
      expect(narrowOverflow).toBeLessThanOrEqual(1)

      // 8. Relaunch resets expansion state to collapsed by default (session-local, never persisted)
      await app.close()
      app = null
      app = await launchApp({ userDataDir })
      await app.page.getByTestId('welcome-view').waitFor()
      const reopenedBotsPage = await openBotsWindow(app)
      await reopenedBotsPage.getByTestId('bots-list').waitFor()
      const relaunchedToggle = reopenedBotsPage
        .locator(`[data-testid="bot-row"][data-bot-id="${lead.id}"]`)
        .getByTestId('bot-row-expand-toggle')
      expect(await relaunchedToggle.getAttribute('aria-expanded')).toBe('false')
    },
  )

  test(
    'Remote Web (desktop 1280x800, touch/coarse 768x1024, & mobile 390x844): collapsed-by-default groups, plain expanded styling, responsive parent/sub-bot avatar alignment (32px/38px/40px), deep-link auto-expand, manual collapse across live SSE, origin-aware mobile Back vs parent banner, sub-bot row menu, reload reset, and zero CSP violations',
    { timeout: 90_000 },
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-227-rw-e2e-'))
      cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))

      const eventBus = createEventBus()
      const botsMgr = createBotsApi({ backend: makeFakeBackend(), dataDir: () => dir, eventBus })
      const lead = await botsMgr.api.create({ name: 'RW Lead', about: 'Leads RW team.' })
      const solo = await botsMgr.api.create({ name: 'RW Solo', about: 'Solo bot.' })
      const subA = await botsMgr.api.create({ name: 'RW Sub A', about: 'Worker A.', parentBotId: lead.id })
      const subB = await botsMgr.api.create({ name: 'RW Sub B', about: 'Worker B.', parentBotId: lead.id })
      const now = Date.now()
      botsMgr.getDb()!.updateBot(lead.id, { lastMessage: 'Lead note', lastMessageAt: now - 5000, unread: 1, updatedAt: now })
      botsMgr.getDb()!.updateBot(subA.id, { lastMessage: 'Sub A note', lastMessageAt: now - 20_000, unread: 2, updatedAt: now })
      botsMgr.getDb()!.updateBot(subB.id, { lastMessage: 'Sub B note', lastMessageAt: now - 1000, unread: 4, updatedAt: now })

      const server = createRemoteWebServer({
        bots: botsMgr.api,
        getBotHomeDir: (id) => botsMgr.getBotContext(id)?.homeDir ?? null,
        eventBus,
        dataDir: () => dir,
        webDistDir: path.join(buildDir, 'remote-web'),
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
      })
      cleanups.push(async () => {
        await server.close()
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
      await page.addInitScript(() => {
        ;(window as unknown as { __csp?: string[] }).__csp = []
        document.addEventListener('securitypolicyviolation', (e) => {
          ;(window as unknown as { __csp?: string[] }).__csp?.push(`${e.violatedDirective}:${e.blockedURI}`)
        })
      })
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
          cspViolations.push(msg.text())
        }
      })

      try {
        await page.goto(baseUrl)
        await page.getByTestId('remote-login-key').fill(apiKey)
        await page.getByTestId('remote-login-submit').click()
        await page.getByTestId('bots-list').waitFor()

        // 1. Flat mode: lead has expand toggle & collapsed sub-bot activity (6 unread); parent unread stays 1; solo has no toggle
        const leadRow = page.locator(`[data-testid="bot-row"][data-bot-id="${lead.id}"]`)
        const soloRow = page.locator(`[data-testid="bot-row"][data-bot-id="${solo.id}"]`)
        const leadToggle = leadRow.getByTestId('bot-row-expand-toggle')
        expect(await leadToggle.getAttribute('aria-expanded')).toBe('false')
        expect(await soloRow.getByTestId('bot-row-expand-toggle').count()).toBe(0)
        expect(await leadRow.getByTestId('bot-unread-badge').textContent()).toBe('1')
        expect(await leadRow.getByTestId('bot-row-subbot-activity').getAttribute('data-child-unread')).toBe('6')

        // 2. Expand via keyboard Enter -> subB before subA (recency), plain expanded group (no tint/accent box-shadow),
        // flush full-width rows with parent-avatar-aligned sub-bot avatars (32px default desktop), sub-bot row menu omits Pin/Move/Team/Members
        await leadToggle.focus()
        await page.keyboard.press('Enter')
        await expect.poll(() => leadToggle.getAttribute('aria-expanded')).toBe('true')
        expect(await leadRow.getByTestId('bot-row-subbot-activity').count()).toBe(0)

        const measureRemoteGroupGeometry = (targetPage: typeof page) =>
          targetPage.evaluate((ids) => {
            const groupEl = document.querySelector(
              `[data-testid="bot-parent-group"][data-parent-bot-id="${ids.leadId}"]`,
            ) as HTMLElement
            const parentEl = document.querySelector(`[data-testid="bot-row"][data-bot-id="${ids.leadId}"]`) as HTMLElement
            const soloEl = document.querySelector(`[data-testid="bot-row"][data-bot-id="${ids.soloId}"]`) as HTMLElement
            const subBEl = document.querySelector(`[data-testid="bot-row"][data-bot-id="${ids.subBId}"]`) as HTMLElement
            const subAEl = document.querySelector(`[data-testid="bot-row"][data-bot-id="${ids.subAId}"]`) as HTMLElement
            const groupStyle = getComputedStyle(groupEl)
            const expandRect = (
              parentEl.querySelector('[data-testid="bot-row-expand-toggle"]') as HTMLElement
            ).getBoundingClientRect()
            const parentRect = parentEl.getBoundingClientRect()
            const subBRect = subBEl.getBoundingClientRect()
            const subBBtn = subBEl.querySelector('.rw-bot-row__btn') as HTMLElement
            const subABtn = subAEl.querySelector('.rw-bot-row__btn') as HTMLElement
            const soloBtn = soloEl.querySelector('.rw-bot-row__btn') as HTMLElement
            const parentAvatarRect = (parentEl.querySelector('.rw-avatar') as HTMLElement).getBoundingClientRect()
            const subBAvatarRect = (subBEl.querySelector('.rw-avatar') as HTMLElement).getBoundingClientRect()
            const subAAvatarRect = (subAEl.querySelector('.rw-avatar') as HTMLElement).getBoundingClientRect()
            const soloAvatarRect = (soloEl.querySelector('.rw-avatar') as HTMLElement).getBoundingClientRect()
            return {
              groupBg: groupStyle.backgroundColor,
              groupBoxShadow: groupStyle.boxShadow,
              parentX: parentRect.x,
              parentWidth: parentRect.width,
              subBX: subBRect.x,
              subBWidth: subBRect.width,
              subBBtnX: subBBtn.getBoundingClientRect().x,
              subBPaddingLeft: parseFloat(getComputedStyle(subBEl).paddingLeft),
              subAPaddingLeft: parseFloat(getComputedStyle(subAEl).paddingLeft),
              subBBtnPaddingLeft: parseFloat(getComputedStyle(subBBtn).paddingLeft),
              subABtnPaddingLeft: parseFloat(getComputedStyle(subABtn).paddingLeft),
              soloBtnPaddingLeft: parseFloat(getComputedStyle(soloBtn).paddingLeft),
              expandRight: expandRect.x + expandRect.width,
              parentAvatarX: parentAvatarRect.x,
              parentAvatarCenter: parentAvatarRect.x + parentAvatarRect.width / 2,
              subBAvatarX: subBAvatarRect.x,
              subBAvatarCenter: subBAvatarRect.x + subBAvatarRect.width / 2,
              subAAvatarX: subAAvatarRect.x,
              subAAvatarCenter: subAAvatarRect.x + subAAvatarRect.width / 2,
              soloAvatarX: soloAvatarRect.x,
              inlineStyles: document.querySelectorAll('[data-testid="remote-bot-list-view"] [style]').length,
            }
          }, { leadId: lead.id, soloId: solo.id, subBId: subB.id, subAId: subA.id })

        const rwDesktopGeom = await measureRemoteGroupGeometry(page)
        expect(rwDesktopGeom.groupBg).toBe('rgba(0, 0, 0, 0)')
        expect(rwDesktopGeom.groupBoxShadow).toBe('none')
        expect(rwDesktopGeom.subBPaddingLeft).toBe(0)
        expect(rwDesktopGeom.subAPaddingLeft).toBe(0)
        expect(rwDesktopGeom.subBBtnPaddingLeft).toBe(32)
        expect(rwDesktopGeom.subABtnPaddingLeft).toBe(32)
        expect(rwDesktopGeom.soloBtnPaddingLeft).toBe(10)
        expect(Math.abs(rwDesktopGeom.subBX - rwDesktopGeom.parentX)).toBeLessThanOrEqual(1)
        expect(Math.abs(rwDesktopGeom.subBWidth - rwDesktopGeom.parentWidth)).toBeLessThanOrEqual(1)
        expect(Math.abs(rwDesktopGeom.subBBtnX - rwDesktopGeom.subBX)).toBeLessThanOrEqual(0.5)
        expect(rwDesktopGeom.expandRight).toBeLessThanOrEqual(rwDesktopGeom.parentAvatarX + 0.5)
        expect(Math.abs(rwDesktopGeom.subBAvatarX - rwDesktopGeom.parentAvatarX)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(rwDesktopGeom.subBAvatarCenter - rwDesktopGeom.parentAvatarCenter)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(rwDesktopGeom.subAAvatarX - rwDesktopGeom.parentAvatarX)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(rwDesktopGeom.subAAvatarCenter - rwDesktopGeom.parentAvatarCenter)).toBeLessThanOrEqual(0.5)
        expect(rwDesktopGeom.soloAvatarX).toBeLessThan(rwDesktopGeom.parentAvatarX)
        expect(rwDesktopGeom.inlineStyles).toBe(0)

        const subOrder = await page
          .locator(`[data-testid="bot-sublist"][data-parent-bot-id="${lead.id}"] [data-testid="bot-row"]`)
          .evaluateAll((els) => els.map((el) => el.getAttribute('data-bot-id')))
        expect(subOrder).toEqual([subB.id, subA.id])

        const subBRow = page.locator(`[data-testid="bot-row"][data-bot-id="${subB.id}"]`)
        expect(await subBRow.getByTestId('bot-parent-badge').textContent()).toContain('Team member of RW Lead')
        await subBRow.getByTestId('bot-row-menu-btn').click()
        await page.getByTestId('bot-row-context-menu').waitFor()
        expect(await page.getByTestId('bot-context-edit').textContent()).toContain('Edit team member')
        expect(await page.getByTestId('bot-context-delete').textContent()).toContain('Delete team member')
        expect(await page.getByTestId('bot-context-mark-read').isVisible()).toBe(true)
        expect(await page.getByTestId('bot-context-pin').count()).toBe(0)
        expect(await page.getByTestId('bot-context-move-section').count()).toBe(0)
        expect(await page.getByTestId('bot-context-team').count()).toBe(0)
        expect(await page.getByTestId('bot-context-members').count()).toBe(0)
        await page.keyboard.press('Escape')

        // 3. Reloading at `/` resets group to collapsed; deep-linking `/b/:subA.id` auto-expands lead!
        await page.reload()
        await page.getByTestId('bots-list').waitFor()
        expect(await leadToggle.getAttribute('aria-expanded')).toBe('false')

        await page.goto(`${baseUrl}/b/${subA.id}`)
        await page.getByTestId('bot-chat-title').getByText('RW Sub A').waitFor()
        await expect.poll(() => leadToggle.getAttribute('aria-expanded')).toBe('true')

        // Manual collapse while subA is active is NOT overridden by live SSE bots:list updates
        await leadToggle.click()
        await expect.poll(() => leadToggle.getAttribute('aria-expanded')).toBe('false')
        await botsMgr.api.update(solo.id, { name: 'RW Solo Live' })
        await page.locator(`[data-testid="bot-row"][data-bot-id="${solo.id}"]`).getByText('RW Solo Live').waitFor()
        expect(await leadToggle.getAttribute('aria-expanded')).toBe('false')

        // 4. Mobile viewport (390x844): origin-aware Back vs parent banner + session persistence
        await page.setViewportSize({ width: 390, height: 844 })
        // Currently deep-linked to subA (origin='members') -> bot-back goes to RW Lead's Members sub-view
        await page.getByTestId('bot-back').click()
        await page.getByTestId('bot-members-view').waitFor()
        // Return to list (Members -> Team -> Chat -> List)
        await page.getByTestId('bot-members-back').click()
        await page.getByTestId('bot-team-back').click()
        await page.getByTestId('bot-back').click()
        await page.getByTestId('remote-bot-list-view').waitFor()

        // Expand lead on mobile, verify plain expanded group + 40px mobile avatar alignment, open subB from list -> bot-back returns to Bots list with lead still expanded!
        const mobileLeadToggle = page
          .locator(`[data-testid="bot-row"][data-bot-id="${lead.id}"]`)
          .getByTestId('bot-row-expand-toggle')
        await mobileLeadToggle.click()
        await expect.poll(() => mobileLeadToggle.getAttribute('aria-expanded')).toBe('true')

        const rwMobileGeom = await measureRemoteGroupGeometry(page)
        expect(rwMobileGeom.groupBg).toBe('rgba(0, 0, 0, 0)')
        expect(rwMobileGeom.groupBoxShadow).toBe('none')
        expect(rwMobileGeom.subBPaddingLeft).toBe(0)
        expect(rwMobileGeom.subBBtnPaddingLeft).toBe(40)
        expect(rwMobileGeom.subABtnPaddingLeft).toBe(40)
        expect(Math.abs(rwMobileGeom.subBX - rwMobileGeom.parentX)).toBeLessThanOrEqual(1)
        expect(Math.abs(rwMobileGeom.subBWidth - rwMobileGeom.parentWidth)).toBeLessThanOrEqual(1)
        expect(rwMobileGeom.expandRight).toBeLessThanOrEqual(rwMobileGeom.parentAvatarX + 0.5)
        expect(Math.abs(rwMobileGeom.subBAvatarX - rwMobileGeom.parentAvatarX)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(rwMobileGeom.subBAvatarCenter - rwMobileGeom.parentAvatarCenter)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(rwMobileGeom.subAAvatarX - rwMobileGeom.parentAvatarX)).toBeLessThanOrEqual(0.5)
        expect(Math.abs(rwMobileGeom.subAAvatarCenter - rwMobileGeom.parentAvatarCenter)).toBeLessThanOrEqual(0.5)

        await page.locator(`[data-testid="bot-row"][data-bot-id="${subB.id}"] .rw-bot-row__btn`).click()
        await page.getByTestId('bot-chat-title').getByText('RW Sub B').waitFor()
        await page.getByTestId('bot-back').click()
        await page.getByTestId('remote-bot-list-view').waitFor()
        expect(await mobileLeadToggle.getAttribute('aria-expanded')).toBe('true')

        // Open subB from list again, click Team member of RW Lead banner -> ALWAYS goes to parent Members!
        await page.locator(`[data-testid="bot-row"][data-bot-id="${subB.id}"] .rw-bot-row__btn`).click()
        await page.getByTestId('bot-chat-title').getByText('RW Sub B').waitFor()
        await page.getByTestId('bot-subbot-parent-badge').click()
        await page.getByTestId('bot-members-view').waitFor()

        // Zero mobile horizontal overflow & strict CSP (zero inline styles, zero CSP violations)
        await page.getByTestId('bot-members-back').click()
        await page.getByTestId('bot-team-back').click()
        await page.getByTestId('bot-back').click()
        await page.getByTestId('remote-bot-list-view').waitFor()
        const mobileCheck = await page.evaluate(() => ({
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          inlineStyles: document.querySelectorAll('[data-testid="remote-bot-list-view"] [style]').length,
          csp: (window as unknown as { __csp?: string[] }).__csp ?? [],
          nestedButtons: document.querySelectorAll('button button').length,
        }))
        expect(mobileCheck.overflow).toBeLessThanOrEqual(1)
        expect(mobileCheck.inlineStyles).toBe(0)
        expect(mobileCheck.csp).toEqual([])
        expect(mobileCheck.nestedButtons).toBe(0)
        expect(cspViolations).toEqual([])

        // 5. Touch / coarse-pointer tablet viewport (768x1024, @media (hover: none), (pointer: coarse)): 38px parent/sub-bot avatar alignment
        const touchContext = await browser.newContext({
          viewport: { width: 768, height: 1024 },
          hasTouch: true,
          isMobile: true,
        })
        const touchPage = await touchContext.newPage()
        try {
          await touchPage.goto(baseUrl)
          await touchPage.getByTestId('remote-login-key').fill(apiKey)
          await touchPage.getByTestId('remote-login-submit').click()
          await touchPage.getByTestId('bots-list').waitFor()
          const touchToggle = touchPage
            .locator(`[data-testid="bot-row"][data-bot-id="${lead.id}"]`)
            .getByTestId('bot-row-expand-toggle')
          await touchToggle.tap()
          await expect.poll(() => touchToggle.getAttribute('aria-expanded')).toBe('true')

          const coarseMatched = await touchPage.evaluate(() => ({
            coarse: window.matchMedia('(hover: none), (pointer: coarse)').matches,
            mobileMax: window.matchMedia('(max-width: 767px)').matches,
          }))
          expect(coarseMatched).toEqual({ coarse: true, mobileMax: false })

          const rwTouchGeom = await measureRemoteGroupGeometry(touchPage)
          expect(rwTouchGeom.groupBg).toBe('rgba(0, 0, 0, 0)')
          expect(rwTouchGeom.groupBoxShadow).toBe('none')
          expect(rwTouchGeom.subBPaddingLeft).toBe(0)
          expect(rwTouchGeom.subBBtnPaddingLeft).toBe(38)
          expect(rwTouchGeom.subABtnPaddingLeft).toBe(38)
          expect(Math.abs(rwTouchGeom.subBX - rwTouchGeom.parentX)).toBeLessThanOrEqual(1)
          expect(Math.abs(rwTouchGeom.subBWidth - rwTouchGeom.parentWidth)).toBeLessThanOrEqual(1)
          expect(rwTouchGeom.expandRight).toBeLessThanOrEqual(rwTouchGeom.parentAvatarX + 0.5)
          expect(Math.abs(rwTouchGeom.subBAvatarX - rwTouchGeom.parentAvatarX)).toBeLessThanOrEqual(0.5)
          expect(Math.abs(rwTouchGeom.subBAvatarCenter - rwTouchGeom.parentAvatarCenter)).toBeLessThanOrEqual(0.5)
          expect(Math.abs(rwTouchGeom.subAAvatarX - rwTouchGeom.parentAvatarX)).toBeLessThanOrEqual(0.5)
          expect(Math.abs(rwTouchGeom.subAAvatarCenter - rwTouchGeom.parentAvatarCenter)).toBeLessThanOrEqual(0.5)
          expect(rwTouchGeom.inlineStyles).toBe(0)
        } finally {
          await touchContext.close()
        }
      } finally {
        await context.close()
      }
    },
  )
})
