import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import {
  AI_KEY,
  clickSystemNotification,
  configureAi,
  findBotsWindow,
  findPrimaryWindow,
  launchApp,
  openBotsWindow,
  readStubbedClipboard,
  standInAi,
  waitFor,
  waitForPrimaryWindow,
  type LaunchedApp,
} from './harness'

let app: LaunchedApp | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined)
  }
  await cleanupFixtures()
})

interface LoggedNotification {
  id: string
  title: string
  body: string
  source?: { kind: string; botId?: string; database?: string }
}

async function readOsNotifications(userDataDir: string): Promise<LoggedNotification[]> {
  const text = await fs.readFile(path.join(userDataDir, 'notifications.jsonl'), 'utf8').catch(() => '')
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedNotification)
}

async function enableSystemNotifications(page: LaunchedApp['page']): Promise<void> {
  await page.getByTestId('notification-bell').click()
  const popover = page.getByTestId('notification-popover')
  await popover.waitFor()
  const toggle = popover.getByTestId('notifications-system-toggle')
  if ((await toggle.getAttribute('aria-checked')) !== 'true') {
    await toggle.click()
    await expect.poll(() => toggle.getAttribute('aria-checked')).toBe('true')
  }
  await page.keyboard.press('Escape')
  await popover.waitFor({ state: 'detached' })
}

describe('Dedicated responsive desktop Bots window', () => {
  test('opens singleton from all entry points, applies profile-aware retitling, persists/clamps bounds, and supports independent close lifecycle', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-window-lifecycle-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    app = await launchApp({ userDataDir, mockClipboard: true })
    const { page, electron } = app
    await page.getByTestId('welcome-view').waitFor()

    // Bots does NOT auto-open on startup and there is no side panel in WelcomeView.
    expect(findBotsWindow(app)).toBeNull()
    expect(await page.getByTestId('bots-panel').count()).toBe(0)
    expect(await page.getByTestId('welcome-bots').innerText()).toContain('Open Bots window')

    // 1. Open from WelcomeView launcher -> singleton Bots window with single-profile title.
    const botsPage = await openBotsWindow(app, { trigger: 'welcome' })
    expect(await botsPage.title()).toBeTruthy()
    const botsBw = await electron.browserWindow(botsPage)
    const primaryBw = await electron.browserWindow(page)

    expect(await primaryBw.evaluate((w) => w.getTitle())).toBe('opengit')
    expect(await botsBw.evaluate((w) => w.getTitle())).toBe('Bots — opengit')
    // Narrow-capable minWidth (360) instead of primary window's 960.
    expect(await botsBw.evaluate((w) => w.getMinimumSize()[0])).toBe(360)
    expect(await primaryBw.evaluate((w) => w.getMinimumSize()[0])).toBe(960)
    // No Notification Bell or old side-panel close button in Bots window.
    expect(await botsPage.getByTestId('notification-bell').count()).toBe(0)
    expect(await botsPage.getByTestId('bots-close').count()).toBe(0)

    // 2. Re-triggering from TabBar, Application menu, Electron View menu, and Command Palette reuses the singleton.
    await page.getByTestId('tab-bots').click()
    expect(electron.windows().filter((w) => !w.isClosed())).toHaveLength(2)

    await page.getByRole('button', { name: 'Application menu' }).click()
    await page.getByRole('menuitem', { name: 'Bots', exact: true }).click()
    expect(electron.windows().filter((w) => !w.isClosed())).toHaveLength(2)

    await electron.evaluate(({ Menu }) => {
      const view = Menu.getApplicationMenu()!.getMenuItemById('view')!
      const item = view.submenu!.items.find((entry) => entry.label === 'Bots')!
      item.click(undefined as never)
    })
    expect(electron.windows().filter((w) => !w.isClosed())).toHaveLength(2)

    await page.keyboard.press('ControlOrMeta+p')
    const fuzzyInput = page.locator('.og-fuzzy__input')
    await fuzzyInput.waitFor()
    await fuzzyInput.fill('Open Bots')
    await page.locator('.og-fuzzy__item', { hasText: 'Open Bots' }).first().click()
    expect(electron.windows().filter((w) => !w.isClosed())).toHaveLength(2)

    // 3. Profile create/rename/delete preserves role-specific titles on both windows.
    const created = (await page.evaluate(() =>
      window.opengit.invoke('app.createProfile', [{ name: 'Work', authorName: '', email: '', syncGitconfig: false }]),
    )) as { ok: boolean; value?: { id: string } }
    expect(created.ok).toBe(true)
    expect(await primaryBw.evaluate((w) => w.getTitle())).toBe('opengit — Default')
    expect(await botsBw.evaluate((w) => w.getTitle())).toBe('Bots — Default')

    await page.evaluate(() => window.opengit.invoke('app.updateProfile', ['default', { name: 'Personal' }]))
    expect(await primaryBw.evaluate((w) => w.getTitle())).toBe('opengit — Personal')
    expect(await botsBw.evaluate((w) => w.getTitle())).toBe('Bots — Personal')

    await page.evaluate((id) => window.opengit.invoke('app.deleteProfile', [id]), created.value!.id)
    expect(await primaryBw.evaluate((w) => w.getTitle())).toBe('opengit')
    expect(await botsBw.evaluate((w) => w.getTitle())).toBe('Bots — opengit')

    // 4. Bounds persistence & close lifecycle: resize Bots, close Bots (primary stays open), reopen & verify bounds.
    await botsBw.evaluate((w) => w.setBounds({ x: 80, y: 90, width: 840, height: 640 }))
    const closedPromise = new Promise<void>((resolve) => botsPage.once('close', () => resolve()))
    await botsBw.evaluate((w) => w.close())
    await closedPromise

    expect(findBotsWindow(app)).toBeNull()
    expect(findPrimaryWindow(app)).not.toBeNull()

    const stateFile = path.join(userDataDir, 'window-state.json')
    const persisted = JSON.parse(await fs.readFile(stateFile, 'utf8')) as {
      bots?: { x?: number; y?: number; width: number; height: number }
    }
    expect(persisted.bots?.width).toBe(840)
    expect(persisted.bots?.height).toBe(640)

    const reopened = await openBotsWindow(app, { trigger: 'tab-bar' })
    const reopenedBw = await electron.browserWindow(reopened)
    const restoredBounds = await reopenedBw.evaluate((w) => w.getBounds())
    expect(restoredBounds.width).toBe(840)
    expect(restoredBounds.height).toBe(640)

    // 5. Off-screen monitor clamping on restore.
    const closeAgain = new Promise<void>((resolve) => reopened.once('close', () => resolve()))
    await reopenedBw.evaluate((w) => w.close())
    await closeAgain
    await fs.writeFile(
      stateFile,
      JSON.stringify({ bots: { x: 99_999, y: 99_999, width: 820, height: 620 } }, null, 2),
      'utf8',
    )
    const clampedBots = await openBotsWindow(app, { trigger: 'tab-bar' })
    const clampedBw = await electron.browserWindow(clampedBots)
    const clampedBounds = await clampedBw.evaluate((w) => w.getBounds())
    expect(clampedBounds.x).toBeLessThan(50_000)
    expect(clampedBounds.y).toBeLessThan(50_000)
    expect(clampedBounds.width).toBe(820)
    expect(clampedBounds.height).toBe(620)
  }, 60_000)

  test('supports responsive wide/narrow layouts, empty placeholder, resizable sidebar, Skill Library placement, #213 Bot ID copy, and overlay-first Cmd/Ctrl+W', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-window-responsive-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    app = await launchApp({ userDataDir, mockClipboard: true })
    const { page, electron } = app
    await page.getByTestId('welcome-view').waitFor()

    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar', size: { width: 960, height: 740 } })

    // Wide mode with no bot selected shows empty placeholder and keeps bot list visible (never auto-selects).
    await expect.poll(() => botsPage.getByTestId('bots-pane').getAttribute('data-layout')).toBe('wide')
    await botsPage.getByTestId('bots-sidebar').waitFor({ state: 'visible' })
    await botsPage.getByTestId('bots-empty-detail').waitFor({ state: 'visible' })

    // Create a bot and verify wide split-pane keeps sidebar + chat both visible (and #213 Bot ID copy works).
    await botsPage.getByTestId('bots-new').click()
    const createDialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await createDialog.waitFor()
    await createDialog.getByLabel('Name').fill('Window Bot')
    await createDialog.getByLabel('About').fill('Dedicated window test bot.')
    await createDialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Window Bot').waitFor()
    expect(await botsPage.getByTestId('bots-sidebar').isVisible()).toBe(true)
    expect(await botsPage.getByTestId('bot-back').count()).toBe(0)

    // Verify #213 Bot ID/copy row in Edit bot dialog inside Bots window, AND overlay-first Cmd/Ctrl+W closes dialog first!
    await botsPage.getByTestId('bot-edit').click()
    const editDialog = botsPage.getByRole('dialog', { name: 'Edit bot' })
    await editDialog.waitFor()
    const botIdText = (await editDialog.getByTestId('bot-edit-id-value').innerText()).trim()
    expect(botIdText).toMatch(/^[a-z]+-[a-z]+$/)
    await editDialog.getByTestId('bot-edit-id-copy').click()
    await expect.poll(() => readStubbedClipboard(botsPage)).toBe(botIdText)

    // Cmd/Ctrl+W closes the active Edit dialog without closing the Bots window.
    await botsPage.keyboard.press('ControlOrMeta+w')
    await editDialog.waitFor({ state: 'detached' })
    expect(findBotsWindow(app)).not.toBeNull()

    // Cmd/Ctrl+W closes the active chat search bar before closing the Bots window.
    await botsPage.getByTestId('bot-search-toggle').click()
    await botsPage.getByTestId('bot-search-panel').waitFor({ state: 'visible' })
    await botsPage.keyboard.press('ControlOrMeta+w')
    await botsPage.getByTestId('bot-search-panel').waitFor({ state: 'detached' })
    expect(findBotsWindow(app)).not.toBeNull()

    // Resizable sidebar separator supports keyboard adjustment and updates width.
    const resizer = botsPage.getByTestId('bots-sidebar-resizer')
    await resizer.waitFor({ state: 'visible' })
    const initialWidth = Number(await resizer.getAttribute('aria-valuenow'))
    await resizer.focus()
    await botsPage.keyboard.press('ArrowRight')
    await expect.poll(async () => Number(await resizer.getAttribute('aria-valuenow'))).toBe(initialWidth + 16)
    await botsPage.keyboard.press('Enter')
    await expect.poll(async () => Number(await resizer.getAttribute('aria-valuenow'))).toBe(320)

    // Skill Library in wide mode renders in the right detail pane while keeping the bot list visible.
    await botsPage.getByTestId('bots-open-skill-library').click()
    await botsPage.getByTestId('skill-library-view').waitFor({ state: 'visible' })
    expect(await botsPage.getByTestId('bots-sidebar').isVisible()).toBe(true)

    // Resize narrow (< 768px): Skill Library becomes full-width with Back action, sidebar hidden.
    const botsBw = await electron.browserWindow(botsPage)
    await botsBw.evaluate((w) => w.setContentSize(420, 680))
    await expect.poll(() => botsPage.getByTestId('bots-pane').getAttribute('data-layout')).toBe('narrow')
    expect(await botsPage.getByTestId('bots-sidebar').count()).toBe(0)
    await botsPage.getByTestId('skill-library-back').waitFor({ state: 'visible' })
    await botsPage.getByTestId('skill-library-back').click()
    await botsPage.getByTestId('bots-sidebar').waitFor({ state: 'visible' })

    // Narrow mode list <-> chat navigation works down to 360px.
    await botsBw.evaluate((w) => w.setContentSize(360, 680))
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Window Bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Window Bot').waitFor()
    await botsPage.getByTestId('bot-back').waitFor({ state: 'visible' })
    expect(await botsPage.getByTestId('bots-sidebar').count()).toBe(0)

    // Cmd/Ctrl+W with no overlay active closes ONLY the Bots window (primary stays open).
    const botsClosed = new Promise<void>((resolve) => botsPage.once('close', () => resolve()))
    await Promise.all([botsClosed, botsPage.keyboard.press('ControlOrMeta+w').catch(() => undefined)])
    expect(findBotsWindow(app)).toBeNull()
    expect(findPrimaryWindow(app)).not.toBeNull()

    // Reopening Bots window in wide mode does NOT auto-select the most recent bot.
    const reopened = await openBotsWindow(app, { trigger: 'tab-bar', size: { width: 960, height: 740 } })
    await reopened.getByTestId('bots-empty-detail').waitFor({ state: 'visible' })
    expect(await reopened.getByTestId('bot-row').filter({ hasText: 'Window Bot' }).isVisible()).toBe(true)
  }, 60_000)

  test('routes focused-window theme/zoom sync once, handles primary-closed recovery, cross-window navigation args, and OS/in-app bot notifications', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-window-cross-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# Demo\n')
      f.commit('Initial', '2026-11-01T10:00:00Z')
    })

    let replyHoldResolve: (() => void) | null = null
    const ai = await standInAi(async (prompt) => {
      if (prompt.includes('DELAYED_REPLY')) {
        await new Promise<void>((resolve) => {
          replyHoldResolve = resolve
        })
        return 'Background reply finished.'
      }
      return 'Quick reply.'
    })
    cleanups.push(() => ai.close())

    app = await launchApp({ userDataDir, openPath: fixture.dir })
    const { page, electron } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, ai.url, 'stand-in', 'openai', AI_KEY)
    await enableSystemNotifications(page)

    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar', size: { width: 960, height: 740 } })

    // 1. Focused-window theme & zoom menu action toggles ONCE and synchronizes to both windows.
    const initialTheme = await page.evaluate(() => document.documentElement.dataset.theme)
    const botsBw = await electron.browserWindow(botsPage)
    await electron.evaluate(({ Menu, BrowserWindow }) => {
      const botsWin = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('window=bots'))!
      const view = Menu.getApplicationMenu()!.getMenuItemById('view')!
      const item = view.submenu!.items.find((entry) => entry.label === 'Toggle light/dark theme')!
      item.click(undefined as never, botsWin, botsWin.webContents)
    })
    const expectedTheme = initialTheme === 'dark' ? 'light' : 'dark'
    await expect.poll(() => botsPage.evaluate(() => document.documentElement.dataset.theme)).toBe(expectedTheme)
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(expectedTheme)

    // Zoom in from Bots window synchronizes zoom factor to both windows.
    await botsPage.keyboard.press('ControlOrMeta+=')
    await expect.poll(() => botsBw.evaluate((w) => Math.round(w.webContents.getZoomFactor() * 100))).toBeGreaterThan(100)
    const primaryBw = await electron.browserWindow(page)
    await expect.poll(() => primaryBw.evaluate((w) => Math.round(w.webContents.getZoomFactor() * 100))).toBeGreaterThan(100)

    // Create a bot for notification & cross-window tests.
    await botsPage.getByTestId('bots-new').click()
    const dialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await dialog.waitFor()
    await dialog.getByLabel('Name').fill('Alert Bot')
    await dialog.getByLabel('About').fill('Tests notifications.')
    await dialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Alert Bot').waitFor()
    const botId = (await botsPage.getByTestId('bot-row').filter({ hasText: 'Alert Bot' }).getAttribute('data-bot-id'))!

    // 2. Close primary window while Bots stays open.
    const primaryClosed = new Promise<void>((resolve) => page.once('close', () => resolve()))
    await primaryBw.evaluate((w) => w.close())
    await primaryClosed
    expect(findPrimaryWindow(app)).toBeNull()
    expect(findBotsWindow(app)).not.toBeNull()

    // Dock activate / second-instance while primary is closed focuses Bots and does NOT recreate primary.
    await electron.evaluate(({ app: electronApp }) => {
      electronApp.emit('activate', {} as never, false)
    })
    await new Promise((r) => setTimeout(r, 250))
    expect(findPrimaryWindow(app)).toBeNull()

    // 3. Unfocused Bots window + closed primary window -> OS bot notification STILL fires from main process!
    await botsPage.getByTestId('bot-input').fill('DELAYED_REPLY')
    await botsPage.getByTestId('bot-send').click()
    await waitFor(() => replyHoldResolve !== null, (ready) => ready, 'AI request to arrive')
    // Blur Bots window so Alert Bot is selected in the background (unfocused).
    await botsBw.evaluate((w) => w.emit('blur'))
    replyHoldResolve!()

    const osAlerts = await waitFor(
      () => readOsNotifications(userDataDir),
      (list) => list.some((n) => n.title === 'Alert Bot replied'),
      'OS notification from main process while primary is closed and Bots is unfocused',
    )
    const alert = osAlerts.find((n) => n.title === 'Alert Bot replied')!
    expect(alert.source).toMatchObject({ kind: 'bot', botId })

    // Switch Bots back to Skill Library; clicking the OS notification recreates/focuses primary on
    // the Notifications screen with the clicked notification selected and marked read, and Open source
    // navigates Bots window to Alert Bot!
    await botsPage.getByTestId('bots-open-skill-library').click()
    await botsPage.getByTestId('skill-library-view').waitFor({ state: 'visible' })
    await clickSystemNotification(app, alert.id, alert.source as never)
    const recreatedPrimary = await waitForPrimaryWindow(app)
    await recreatedPrimary.getByTestId('notifications-screen').waitFor({ state: 'visible', timeout: 15_000 })
    await expect
      .poll(() => recreatedPrimary.getByTestId('notification-detail-title').innerText(), { timeout: 15_000 })
      .toBe('Alert Bot replied')
    await recreatedPrimary.getByTestId('notification-open-source').click()
    await botsPage.getByTestId('bot-chat-title').getByText('Alert Bot').waitFor()

    // 4. Cross-window navigation from Bots preserves arguments on primary window!
    await botsPage.getByTestId('bots-settings').click()
    await recreatedPrimary.locator('[data-tab-id="preferences"][aria-selected="true"]').waitFor({ state: 'visible', timeout: 15_000 })
    // Section 'ai' was preserved.
    await recreatedPrimary.getByRole('heading', { name: 'AI', exact: true }).waitFor({ state: 'visible' })

    // Bots Dashboard button from Bots window opens Bots Dashboard tab in primary window.
    await botsPage.getByTestId('bots-open-dashboard').click()
    await recreatedPrimary.getByTestId('bots-dashboard-view').waitFor({ state: 'visible', timeout: 15_000 })

    // Routines timezone link preserves Preferences section='bots' and subTab='about-me'!
    await botsPage.getByTestId('bot-routines-toggle').click()
    await botsPage.getByTestId('bot-routines-timezone-link').click()
    await recreatedPrimary.locator('[data-tab-id="preferences"][aria-selected="true"]').waitFor({ state: 'visible' })
    await expect
      .poll(() => recreatedPrimary.getByTestId('bots-tab-about-me').getAttribute('aria-selected'))
      .toBe('true')

    // Durable bot notification is available in Bell (Show all, since OS click marked it read); clicking it
    // opens Notifications screen and Open source focuses Bots on Alert Bot.
    await recreatedPrimary.getByTestId('notification-bell').click()
    const popover = recreatedPrimary.getByTestId('notification-popover')
    await popover.waitFor()
    await popover.getByTestId('notifications-show-all').click()
    const bellItem = popover.locator('[data-testid="notification-item"]', { hasText: 'Alert Bot replied' }).first()
    await bellItem.waitFor()
    await botsPage.getByTestId('bots-open-skill-library').click()
    await botsPage.getByTestId('skill-library-view').waitFor({ state: 'visible' })
    await bellItem.getByTestId('notification-open').click()
    await recreatedPrimary.getByTestId('notifications-screen').waitFor({ state: 'visible' })
    await recreatedPrimary.getByTestId('notification-open-source').click()
    await botsPage.getByTestId('bot-chat-title').getByText('Alert Bot').waitFor()

    // 5. Closing primary again and delivering an opengit:// link recreates primary and follows the link!
    const recreatedBw = await electron.browserWindow(recreatedPrimary)
    const closedAgain = new Promise<void>((resolve) => recreatedPrimary.once('close', () => resolve()))
    await recreatedBw.evaluate((w) => w.close())
    await closedAgain
    expect(findPrimaryWindow(app)).toBeNull()

    await electron.evaluate(({ app: electronApp }) => {
      electronApp.emit('open-url', { preventDefault() {} } as never, 'opengit://repo?url=https%3A%2F%2Fexample.com%2Forg%2Fdemo.git')
    })
    const linkedPrimary = await waitForPrimaryWindow(app)
    const cloneDialog = linkedPrimary.getByRole('dialog')
    await cloneDialog.getByText('Clone a repository').waitFor({ state: 'visible', timeout: 15_000 })
    expect(await cloneDialog.getByLabel('URL', { exact: true }).inputValue()).toBe('https://example.com/org/demo.git')
  }, 90_000)
})
