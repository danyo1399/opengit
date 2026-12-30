import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

describe('application shell', () => {
  test('has an application menu whose items reach the interface', async () => {
    app = await launchApp()
    const { page, electron } = app
    await page.getByTestId('welcome-view').waitFor()

    const menus = await electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.map((item) => item.label))
    expect(menus).toEqual(['opengit', 'File', 'Edit', 'View', 'Window', 'Help'])

    const view = await electron.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('view')!.submenu!.items.map((item) => item.label))
    expect(view.slice(0, 11)).toEqual([
      'Launchpad',
      'Fuzzy finder…',
      'Terminal',
      'Toggle Commit Graph',
      'Activity log',
      'Background jobs',
      'Bots',
      'Bots Dashboard',
      'CLI Sessions',
      'Workflows',
      'Toggle light/dark theme',
    ])

    // Activating "Toggle light/dark theme" as the menu does switches the theme in the window.
    await electron.evaluate(({ BrowserWindow, Menu }) => {
      Menu.getApplicationMenu()!.getMenuItemById('view')!.submenu!.items.find((item) => item.label === 'Toggle light/dark theme')!.click(undefined as never, BrowserWindow.getAllWindows()[0], BrowserWindow.getAllWindows()[0].webContents)
    })
    await waitFor(() => page.evaluate(() => document.documentElement.dataset.theme), (theme) => theme === 'light', 'light theme from the menu')

    // "About opengit" lives in the application menu and opens the about dialog.
    await electron.evaluate(({ BrowserWindow, Menu }) => {
      Menu.getApplicationMenu()!.items[0].submenu!.items[0].click(undefined as never, BrowserWindow.getAllWindows()[0], BrowserWindow.getAllWindows()[0].webContents)
    })
    await page.getByRole('dialog').getByRole('heading', { name: 'About opengit' }).waitFor()
  })

  test('Cmd+Z undoes typing in a text field and redo puts it back', async () => {
    app = await launchApp()
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    await page.keyboard.press('Meta+p')
    const search = page.locator('.og-fuzzy__input')
    await search.waitFor()
    await search.pressSequentially('branch')
    await expect.poll(() => search.inputValue()).toBe('branch')

    // In a text field the shortcut belongs to the field: it edits the text, not a repository.
    await page.keyboard.press('Meta+z')
    await expect.poll(() => search.inputValue().then((value) => value.length)).toBeLessThan('branch'.length)
    await page.keyboard.press('Meta+Shift+z')
    await expect.poll(() => search.inputValue()).toBe('branch')
  })

  test('opens on the welcome screen and offers to open a repository', async () => {
    app = await launchApp()
    const { page, screenshot } = app
    await page.getByTestId('welcome-view').waitFor()
    await expect.poll(() => page.getByRole('heading', { name: 'Welcome to opengit' }).count()).toBeGreaterThan(0)
    await page.getByRole('button', { name: 'Open a repository' }).waitFor()
    await page.getByRole('button', { name: 'Clone a repository' }).waitFor()
    await screenshot('welcome')
  })

  test('switches between the dark and light themes', async () => {
    app = await launchApp()
    const { page, screenshot } = app
    await page.getByTestId('welcome-view').waitFor()
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')

    await page.getByRole('button', { name: 'Application menu' }).click()
    await page.getByRole('menuitem', { name: 'Switch to light theme' }).click()
    await waitFor(
      () => page.evaluate(() => document.documentElement.dataset.theme),
      (t) => t === 'light',
      'light theme',
    )
    await screenshot('welcome-light')
  })

  test('opens preferences and toggles a graph setting', async () => {
    app = await launchApp()
    const { page, screenshot } = app
    await page.getByTestId('welcome-view').waitFor()
    await page.getByRole('button', { name: 'Preferences' }).click()

    await page.getByTestId('preferences').waitFor()
    await page.getByRole('button', { name: 'Commit graph' }).click()
    const toggle = page.getByRole('switch', { name: 'Show tags' })
    await toggle.waitFor()
    expect(await toggle.getAttribute('aria-checked')).toBe('true')
    await toggle.click()
    expect(await toggle.getAttribute('aria-checked')).toBe('false')

    const compactToggle = page.getByRole('switch', { name: 'Compact graph column' })
    await compactToggle.waitFor()
    expect(await compactToggle.getAttribute('aria-checked')).toBe('false')
    await compactToggle.click()
    expect(await compactToggle.getAttribute('aria-checked')).toBe('true')

    const authorToggle = page.getByRole('switch', { name: 'Show author' })
    await authorToggle.waitFor()
    expect(await authorToggle.getAttribute('aria-checked')).toBe('false')
    await authorToggle.click()
    expect(await authorToggle.getAttribute('aria-checked')).toBe('true')

    const shaToggle = page.getByRole('switch', { name: 'Show SHA' })
    await shaToggle.waitFor()
    expect(await shaToggle.getAttribute('aria-checked')).toBe('false')
    await shaToggle.click()
    expect(await shaToggle.getAttribute('aria-checked')).toBe('true')
    await screenshot('preferences')
  })

  test('lists a recent repository on the welcome screen and in the Launchpad', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# Demo\n')
      f.commit('Initial commit')
    })
    app = await launchApp({ openPath: fixture.dir })
    await app.page.getByTestId('repo-view').waitFor()

    // Go to the welcome screen: the repository is now in the recent list.
    await app.page.keyboard.press('Meta+t')
    await app.page.getByTestId('welcome-view').waitFor()
    await app.page.locator('.og-recent', { hasText: fixture.dir.split('/').at(-1) ?? '' }).waitFor()

    await app.page.getByRole('tab', { name: 'Launchpad' }).click()
    await app.page.getByTestId('launchpad').waitFor()
    await app.page.getByTestId(/launchpad-repo-/).first().waitFor()
    await app.screenshot('launchpad')
  })
})
