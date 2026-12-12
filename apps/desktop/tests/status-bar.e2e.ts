import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { zoomToFactor } from '../src/shared/settings'
import { cleanupFixtures, createFixture } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

/** The zoom of the window's page, as Chromium has it. */
const zoomFactor = (launched: LaunchedApp) => launched.electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())
const zoomLabel = (page: Page) => page.getByTestId('status-zoom').innerText()

describe('the status bar', () => {
  test('opens the activity log, the shortcuts and the about box, and shows the version', async () => {
    app = await launchApp()
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    const bar = page.getByTestId('status-bar')
    expect(await page.getByTestId('status-sync').count()).toBe(0)

    const version = await app.electron.evaluate(({ app: electronApp }) => electronApp.getVersion())
    const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    expect(await page.getByTestId('status-version').innerText()).toMatch(new RegExp(`^${escaped}( \\([0-9a-f]{7,}(-dirty)?\\))?$`))

    await bar.getByRole('button', { name: 'Activity log' }).click()
    await page.getByTestId('activity-view').waitFor()

    await bar.getByRole('button', { name: 'Keyboard shortcuts' }).click()
    await page.getByRole('dialog').getByRole('heading', { name: 'Keyboard Shortcuts' }).waitFor()
    await page.keyboard.press('Escape')
    await waitFor(() => page.getByRole('dialog').count(), (count) => count === 0, 'the shortcuts to close')

    await page.getByTestId('status-version').click()
    await page.getByRole('dialog').getByRole('heading', { name: 'About opengit' }).waitFor()
  })

  test('shows system and application info in About opengit, copies it to clipboard, and opens a pre-filled bug report', async () => {
    app = await launchApp({ mockClipboard: true })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()

    await page.getByTestId('status-version').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('heading', { name: 'About opengit' }).waitFor()

    const appTable = dialog.getByTestId('about-application-table')
    const sysTable = dialog.getByTestId('about-system-table')
    const appText = await appTable.innerText()
    const sysText = await sysTable.innerText()

    for (const label of ['Version', 'Install', 'Git', 'Electron', 'Chromium', 'Node', 'V8', 'Locale', 'Appearance']) {
      expect(appText).toContain(label)
    }
    for (const label of ['OS', 'Architecture', 'CPU', 'Memory']) {
      expect(sysText).toContain(label)
    }

    const copyBtn = dialog.getByTestId('about-copy')
    await copyBtn.click()
    await expect.poll(() => copyBtn.innerText()).toBe('Copied')
    await page.locator('.og-toast', { hasText: 'System info copied' }).waitFor()

    const copiedResult = await page.evaluate(() => window.opengit.invoke<string>('app.readClipboardText', []))
    if (!copiedResult.ok) throw new Error(copiedResult.error.message)
    const copiedText = copiedResult.value
    expect(copiedText).toContain('### Application')
    expect(copiedText).toContain('- **Version:**')
    expect(copiedText).toContain('- **Electron:**')
    expect(copiedText).toContain('### System')
    expect(copiedText).toContain('- **OS:**')
    expect(copiedText).toContain('- **Architecture:**')
    expect(copiedText).toContain('- **CPU:**')
    expect(copiedText).toContain('- **Memory:**')

    await dialog.getByTestId('about-report-bug').click()
    const openedLinksPath = path.join(app.userDataDir, 'opened-links.txt')
    await waitFor(
      () => fs.readFile(openedLinksPath, 'utf8').catch(() => ''),
      (content) => content.trim().length > 0,
      'bug report URL to open externally',
    )
    const openedUrl = new URL((await fs.readFile(openedLinksPath, 'utf8')).trim().split('\n').at(-1)!)
    expect(`${openedUrl.origin}${openedUrl.pathname}`).toBe('https://github.com/danyo1399/opengit/issues/new')
    expect(openedUrl.searchParams.get('template')).toBe('bug_report.yml')
    expect(openedUrl.searchParams.get('system-info')).toBe(copiedText)

    await page.keyboard.press('Escape')
    await waitFor(() => page.getByRole('dialog').count(), (count) => count === 0, 'the about dialog to close')

    await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByRole('navigation', { name: 'Preferences sections' }).getByRole('button', { name: 'About', exact: true }).click()
    const prefAbout = page.getByTestId('preferences-about')
    await prefAbout.waitFor()
    await prefAbout.getByTestId('about-application-table').waitFor()
    await prefAbout.getByTestId('about-system-table').waitFor()
    await prefAbout.getByTestId('about-copy').waitFor()
    await prefAbout.getByTestId('about-report-bug').waitFor()
  })

  test('opens the GitHub repository from the footer link', async () => {
    app = await launchApp()
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    const bar = page.getByTestId('status-bar')

    const githubLink = bar.getByRole('link', { name: 'GitHub repository' })
    await githubLink.waitFor()
    expect(await page.getByTestId('status-github').getAttribute('href')).toBe('https://github.com/danyo1399/opengit')
    expect(await githubLink.locator('svg').count()).toBe(1)

    await githubLink.click()
    const openedLinksPath = path.join(app.userDataDir, 'opened-links.txt')
    await waitFor(
      () => fs.readFile(openedLinksPath, 'utf8').catch(() => ''),
      (content) => content === 'https://github.com/danyo1399/opengit\n',
      'GitHub repository URL to open externally',
    )
  })

  test('zooms the window from its menu, the keys and the application menu, and keeps the zoom', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-e2e-profile-'))
    app = await launchApp({ userDataDir })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    expect(await zoomLabel(page)).toBe('100%')
    await waitFor(() => zoomFactor(app!), (factor) => Math.abs(factor - zoomToFactor(100)) < 0.001, 'the window at 100% baseline (1.1x)')

    // The menu rises above the bar, the zoom it is at checked, and picks another.
    await page.getByTestId('status-zoom').click()
    const menu = page.getByRole('menu')
    const items = await menu.getByRole('menuitem').allInnerTexts()
    expect(items.map((item) => item.trim())).toEqual(['300%', '250%', '200%', '175%', '150%', '140%', '130%', '120%', '110%', '100%', '90%', '80%', '70%', '60%', '50%'])
    const menuBox = await menu.boundingBox()
    const barBox = await page.getByTestId('status-bar').boundingBox()
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(barBox!.y)
    await menu.getByRole('menuitem', { name: '150%' }).click()
    await waitFor(() => zoomFactor(app!), (factor) => Math.abs(factor - zoomToFactor(150)) < 0.001, 'the window at 150%')
    expect(await zoomLabel(page)).toBe('150%')

    // Newly added lower zoom levels (70%, 60%, 50%) are selectable from the menu.
    await page.getByTestId('status-zoom').click()
    await page.getByRole('menu').getByRole('menuitem', { name: '50%', exact: true }).click()
    await waitFor(() => zoomFactor(app!), (factor) => Math.abs(factor - zoomToFactor(50)) < 0.001, 'the window at 50%')
    expect(await zoomLabel(page)).toBe('50%')

    // Reset back to 150% via menu before stepping, or step from 150% via menu.
    await page.getByTestId('status-zoom').click()
    await page.getByRole('menu').getByRole('menuitem', { name: '150%', exact: true }).click()
    await waitFor(() => zoomFactor(app!), (factor) => Math.abs(factor - zoomToFactor(150)) < 0.001, 'the window back at 150%')

    // The keys step through the same zooms, wherever the focus is — including inside a dialog's text field.
    await page.getByTestId('status-bar').getByRole('button', { name: 'Keyboard shortcuts' }).click()
    await page.getByTestId('shortcuts-filter').waitFor()
    await page.keyboard.press('ControlOrMeta+=')
    await waitFor(() => zoomLabel(page), (label) => label === '175%', 'the zoom one step in')
    await page.keyboard.press('Escape')
    await waitFor(() => page.getByRole('dialog').count(), (count) => count === 0, 'the shortcuts to close')
    await page.keyboard.press('ControlOrMeta+-')
    await page.keyboard.press('ControlOrMeta+-')
    await waitFor(() => zoomLabel(page), (label) => label === '140%', 'the zoom two steps out')
    await waitFor(() => zoomFactor(app!), (factor) => Math.abs(factor - zoomToFactor(140)) < 0.001, 'the window at 140%')

    // The application menu's items zoom as well.
    await app.electron.evaluate(({ BrowserWindow, Menu }) => {
      Menu.getApplicationMenu()!.getMenuItemById('view')!.submenu!.items.find((item) => item.label === 'Actual Size')!.click(undefined as never, BrowserWindow.getAllWindows()[0], BrowserWindow.getAllWindows()[0].webContents)
    })
    await waitFor(() => zoomLabel(page), (label) => label === '100%', 'the zoom reset from the menu')
    await waitFor(() => zoomFactor(app!), (factor) => Math.abs(factor - zoomToFactor(100)) < 0.001, 'the window back at 100%')

    // The zoom is a setting: the next start comes up at it.
    await page.keyboard.press('ControlOrMeta+=')
    await waitFor(() => zoomLabel(page), (label) => label === '110%', 'the zoom one step in')
    await waitFor(() => zoomFactor(app!), (factor) => Math.abs(factor - zoomToFactor(110)) < 0.001, 'the window at 110% before restart')
    await app.close()
    app = await launchApp({ userDataDir })
    await app.page.getByTestId('welcome-view').waitFor()
    expect(await zoomLabel(app.page)).toBe('110%')
    await waitFor(() => zoomFactor(app!), (factor) => Math.abs(factor - zoomToFactor(110)) < 0.001, 'the window at 110% again')
    await app.close()
    app = null
    await fs.rm(userDataDir, { recursive: true, force: true })
  })

  test('syncs all remotes from the left side of the footer and updates the repository', async () => {
    let originMainSha = ''
    let upstreamBranchSha = ''
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.gitIn(f.root, ['init', '--bare', '-q', '-b', 'main', 'origin.git'])
      f.gitIn(f.root, ['init', '--bare', '-q', '-b', 'main', 'upstream.git'])
      f.git(['remote', 'add', 'origin', f.path('origin.git')])
      f.git(['remote', 'add', 'upstream', f.path('upstream.git')])
      f.git(['push', '-q', '-u', 'origin', 'main'])
      f.git(['push', '-q', 'upstream', 'main'])
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    const syncButton = page.getByTestId('status-sync')
    await syncButton.waitFor()

    const syncBox = await syncButton.boundingBox()
    const zoomBox = await page.getByTestId('status-zoom').boundingBox()
    expect(syncBox!.x + syncBox!.width).toBeLessThan(zoomBox!.x)

    // Advance both origin and upstream from separate clones outside the app.
    const otherOrigin = fixture.path('other-origin')
    fixture.gitIn(fixture.root, ['clone', '-q', fixture.path('origin.git'), otherOrigin])
    await fs.writeFile(path.join(otherOrigin, 'origin.txt'), 'origin\n')
    fixture.gitIn(otherOrigin, ['add', '-A'])
    fixture.gitIn(otherOrigin, ['commit', '-q', '-m', 'Origin update'])
    originMainSha = fixture.gitIn(otherOrigin, ['rev-parse', 'HEAD']).trim()
    fixture.gitIn(otherOrigin, ['push', '-q', 'origin', 'main'])

    const otherUpstream = fixture.path('other-upstream')
    fixture.gitIn(fixture.root, ['clone', '-q', fixture.path('upstream.git'), otherUpstream])
    fixture.gitIn(otherUpstream, ['checkout', '-q', '-b', 'upstream-branch'])
    await fs.writeFile(path.join(otherUpstream, 'upstream.txt'), 'upstream\n')
    fixture.gitIn(otherUpstream, ['add', '-A'])
    fixture.gitIn(otherUpstream, ['commit', '-q', '-m', 'Upstream branch'])
    upstreamBranchSha = fixture.gitIn(otherUpstream, ['rev-parse', 'HEAD']).trim()
    fixture.gitIn(otherUpstream, ['push', '-q', 'origin', 'upstream-branch'])

    await syncButton.click()
    await page.locator('.og-toast', { hasText: 'Fetched all remotes' }).waitFor()

    expect(fixture.git(['rev-parse', 'refs/remotes/origin/main']).trim()).toBe(originMainSha)
    expect(fixture.git(['rev-parse', 'refs/remotes/upstream/upstream-branch']).trim()).toBe(upstreamBranchSha)
    await expect.poll(() => syncButton.innerText()).toContain('↓1')
    await expect.poll(() => page.locator('[data-branch="main"]').innerText()).toContain('↓1')
    // Non-default remotes start collapsed in the sidebar; expand upstream to verify its fetched branch appears.
    await page.locator('.og-remote__header', { hasText: 'upstream' }).click()
    await page.locator('[data-branch="upstream/upstream-branch"]').waitFor()
  })

  test('refreshes repository state when syncing with no remotes configured', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    const syncButton = page.getByTestId('status-sync')
    await syncButton.waitFor()

    fixture.git(['branch', 'external-branch'])
    await syncButton.click()

    await page.locator('.og-toast', { hasText: 'Repository updated' }).waitFor()
    await page.locator('[data-branch="external-branch"]').waitFor()
  })
})
