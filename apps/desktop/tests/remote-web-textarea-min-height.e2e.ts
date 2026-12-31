/**
 * End-to-end tests for #224 on Remote Web:
 * - Enforces >=120px outer border-box minimum height on all `.rw-textarea` forms
 *   (Bot Create/Edit/Edit team member About & Instructions, Compact conversation,
 *   Skill Library editor, and Knowledge Skill & Memory editors).
 * - Covers desktop (1280x800), mobile (390x844), and short/on-screen-keyboard
 *   constrained viewports (390x420).
 * - Verifies scrollable `.rw-sheet__body` with reachable footer actions,
 *   16px mobile control font size, zero horizontal overflow, zero CSP violations,
 *   zero page errors, and preserved 44px compact chat composer exemption.
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import type { AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createEventBus } from '../src/main/events'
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

const TEST_MODEL = {
  provider: 'openai',
  providerName: 'OpenAI',
  id: 'gpt-4o',
  name: 'GPT-4o',
  reasoning: false,
  images: false,
}

function createMinimalBackend(): AiBackend {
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
    async runReadOnlyTask() {
      return { text: '', model: TEST_MODEL }
    },
    async syncSettings() {},
    shutdown() {},
    async complete() {
      return { text: '', model: TEST_MODEL }
    },
    async createChatSession() {
      throw new Error('not used')
    },
  } as unknown as AiBackend
}

async function measureTextarea(locator: Locator) {
  await locator.waitFor({ state: 'visible' })
  return locator.evaluate((el) => {
    const ta = el as HTMLTextAreaElement
    const style = getComputedStyle(ta)
    const rect = ta.getBoundingClientRect()
    return {
      minHeight: parseFloat(style.minHeight),
      height: rect.height,
      fontSize: parseFloat(style.fontSize),
      flexShrink: style.flexShrink,
    }
  })
}

async function assertSheetBotDialog(
  page: Page,
  opts: { expectMobileFont: boolean; expectBodyScroll: boolean },
) {
  const dialog = page.getByTestId('bot-form-dialog')
  await dialog.waitFor({ state: 'visible' })

  const about = dialog.getByTestId('bot-dialog-about')
  const instructions = dialog.getByTestId('bot-dialog-instructions')

  const aboutM = await measureTextarea(about)
  const instrM = await measureTextarea(instructions)

  expect(aboutM.minHeight).toBeGreaterThanOrEqual(120)
  expect(aboutM.height).toBeGreaterThanOrEqual(120)
  expect(instrM.minHeight).toBeGreaterThanOrEqual(120)
  expect(instrM.height).toBeGreaterThanOrEqual(120)
  if (opts.expectMobileFont) {
    expect(aboutM.fontSize).toBeGreaterThanOrEqual(16)
    expect(instrM.fontSize).toBeGreaterThanOrEqual(16)
  }

  const sheetMetrics = await dialog.evaluate((backdrop) => {
    const body = backdrop.querySelector('.rw-sheet__body') as HTMLElement
    const foot = backdrop.querySelector('.rw-sheet__foot') as HTMLElement
    const footRect = foot.getBoundingClientRect()
    return {
      bodyScrollHeight: body.scrollHeight,
      bodyClientHeight: body.clientHeight,
      footBottom: footRect.bottom,
      footHeight: footRect.height,
      viewportHeight: window.innerHeight,
      docScrollWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
    }
  })

  if (opts.expectBodyScroll) {
    expect(sheetMetrics.bodyScrollHeight).toBeGreaterThan(sheetMetrics.bodyClientHeight)
  }
  expect(sheetMetrics.footHeight).toBeGreaterThan(30)
  expect(sheetMetrics.footBottom).toBeLessThanOrEqual(sheetMetrics.viewportHeight + 2)
  expect(sheetMetrics.docScrollWidth).toBeLessThanOrEqual(sheetMetrics.viewportWidth + 1)
}

describe('Remote Web multiline textarea >=120px minimum height', () => {
  test(
    'enforces >=120px on Create/Edit/Sub-bot dialogs, Skill Library, and Knowledge editors across desktop, mobile, and OSK-constrained viewports with zero CSP violations',
    { timeout: 90_000 },
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-textarea-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const eventBus = createEventBus()
      cleanups.push(async () => eventBus.dispose())

      const botsSvc = createBotsApi({
        backend: createMinimalBackend(),
        dataDir: () => dataDir,
        toolCatalog: new BotToolRegistry(),
        eventBus,
      })
      cleanups.push(() => botsSvc.shutdown())

      const longAbout = Array.from({ length: 14 }, (_, i) => `Remote About line ${i + 1}`).join('\n')
      const longInstr = Array.from({ length: 12 }, (_, i) => `Instruction step ${i + 1}`).join('\n')
      const botLong = await botsSvc.api.create({
        name: 'RW Long Bot',
        about: longAbout,
        instructions: longInstr,
      })
      const botShort = await botsSvc.api.create({
        name: 'RW Short Bot',
        about: 'Tiny.',
        instructions: 'Short.',
      })
      const subBot = await botsSvc.api.create({
        name: 'RW Sub Member',
        about: 'Sub about.',
        instructions: 'Sub instructions.',
        parentBotId: botLong.id,
      })

      // Seed one message on subBot so Compact conversation is enabled in the overflow menu.
      const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
      const now = Date.now()
      db.insertMessage(subBot.id, { kind: 'user', text: 'Seed message for compaction check.', at: now }, now)
      db.close()

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: botsSvc.api,
        eventBus,
        webDistDir,
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
        getTheme: () => 'dark',
        getProfileName: () => 'Remote Textarea Test',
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
      await page.evaluate(() => {
        document.addEventListener('securitypolicyviolation', (event) => {
          console.error(`CSP violation: ${event.violatedDirective} ${event.blockedURI}`)
        })
      })
      await page.getByTestId('remote-login-key').fill(apiKey)
      await page.getByTestId('remote-login-submit').click()
      await page.getByTestId('remote-app-shell').waitFor({ timeout: 15_000 })

      // 1. Desktop (1280x800): Create bot dialog
      await page.getByTestId('bots-new').click()
      await assertSheetBotDialog(page, { expectMobileFont: false, expectBodyScroll: false })
      await page.getByRole('button', { name: 'Cancel' }).click()
      await page.getByTestId('bot-form-dialog').waitFor({ state: 'detached' })

      // Edit Long Bot -> switch to Short Bot -> Edit Short Bot
      const longRow = page.locator(`[data-testid="bot-row"][data-bot-id="${botLong.id}"]`)
      await longRow.getByTestId('bot-row-menu-btn').click()
      await page.getByTestId('bot-context-edit').click()
      await assertSheetBotDialog(page, { expectMobileFont: false, expectBodyScroll: false })
      await page.getByRole('button', { name: 'Cancel' }).click()
      await page.getByTestId('bot-form-dialog').waitFor({ state: 'detached' })

      const shortRow = page.locator(`[data-testid="bot-row"][data-bot-id="${botShort.id}"]`)
      await shortRow.getByTestId('bot-row-menu-btn').click()
      await page.getByTestId('bot-context-edit').click()
      await assertSheetBotDialog(page, { expectMobileFont: false, expectBodyScroll: false })
      await page.getByRole('button', { name: 'Cancel' }).click()
      await page.getByTestId('bot-form-dialog').waitFor({ state: 'detached' })

      // Verify exempt chat composer (.rw-composer__textarea) stays compact at 44px min-height.
      await longRow.click()
      const composerMin = await page
        .locator('textarea.rw-composer__textarea')
        .evaluate((el) => parseFloat(getComputedStyle(el).minHeight))
      expect(composerMin).toBe(44)

      // 2. Skill Library editor (.rw-textarea)
      await page.getByTestId('remote-workspace-menu-toggle').click()
      await page.getByTestId('bots-open-skill-library').click()
      await page.getByTestId('skill-library-view').waitFor()
      await page.getByTestId('skill-library-new').click()
      const libContentM = await measureTextarea(page.getByTestId('skill-library-content'))
      expect(libContentM.minHeight).toBeGreaterThanOrEqual(120)
      expect(libContentM.height).toBeGreaterThanOrEqual(120)
      await page.getByTestId('skill-library-cancel').click()

      // 3. Bot Knowledge sub-view: Skill editor & Memory editor (.rw-textarea)
      await longRow.click()
      await page.getByTestId('bot-knowledge-toggle').click()
      await page.getByTestId('bot-knowledge-view').waitFor()
      await page.getByTestId('bot-knowledge-new-skill').click()
      const botSkillM = await measureTextarea(page.getByTestId('bot-skill-content'))
      expect(botSkillM.minHeight).toBeGreaterThanOrEqual(120)
      expect(botSkillM.height).toBeGreaterThanOrEqual(120)
      await page.getByTestId('bot-skill-cancel').click()

      await page.getByTestId('bot-knowledge-new-memory').click()
      const botMemM = await measureTextarea(page.getByTestId('bot-memory-content'))
      expect(botMemM.minHeight).toBeGreaterThanOrEqual(120)
      expect(botMemM.height).toBeGreaterThanOrEqual(120)
      await page.getByTestId('bot-memory-cancel').click()

      // 4. Edit team member (sub-bot) on Desktop, Mobile (390x844), and OSK-constrained short viewport (390x420)
      await longRow.getByTestId('bot-row-menu-btn').click()
      await page.getByTestId('bot-context-members').click()
      await page.getByTestId('bot-members-view').waitFor()
      await page
        .locator(`[data-testid="bot-team-participant"][data-bot-id="${subBot.id}"]`)
        .getByTestId('team-member-open')
        .click()
      await page.getByTestId('bot-chat-title').getByText('RW Sub Member').waitFor()

      await page.getByTestId('bot-menu').click()
      await page.getByTestId('bot-edit').click()
      await assertSheetBotDialog(page, { expectMobileFont: false, expectBodyScroll: false })

      // Mobile 390x844
      await page.setViewportSize({ width: 390, height: 844 })
      await assertSheetBotDialog(page, { expectMobileFont: true, expectBodyScroll: true })

      // Short / OSK-constrained mobile viewport (390x420)
      await page.setViewportSize({ width: 390, height: 420 })
      await assertSheetBotDialog(page, { expectMobileFont: true, expectBodyScroll: true })

      // Also test long text in About under short OSK viewport: About & Instructions both stay >=120px.
      await page.getByTestId('bot-dialog-about').fill(longAbout)
      await assertSheetBotDialog(page, { expectMobileFont: true, expectBodyScroll: true })

      await page.getByRole('button', { name: 'Cancel' }).click()
      await page.getByTestId('bot-form-dialog').waitFor({ state: 'detached' })

      // 5. Compact conversation dialog on short mobile viewport
      await page.getByTestId('bot-menu').click()
      await page.getByTestId('bot-menu-compact').click()
      const compactM = await measureTextarea(page.getByTestId('compact-instructions'))
      expect(compactM.minHeight).toBeGreaterThanOrEqual(120)
      expect(compactM.height).toBeGreaterThanOrEqual(120)
      expect(compactM.fontSize).toBeGreaterThanOrEqual(16)
      await page.getByRole('button', { name: 'Cancel' }).click()

      expect(cspViolations).toEqual([])
      expect(pageErrors).toEqual([])
    },
  )
})
