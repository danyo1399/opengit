import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures } from './fixture'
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

  test('zooms the window from its menu, the keys and the application menu, and keeps the zoom', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-e2e-profile-'))
    app = await launchApp({ userDataDir })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    expect(await zoomLabel(page)).toBe('100%')

    // The menu rises above the bar, the zoom it is at checked, and picks another.
    await page.getByTestId('status-zoom').click()
    const menu = page.getByRole('menu')
    const items = await menu.getByRole('menuitem').allInnerTexts()
    expect(items.map((item) => item.trim())).toEqual(['300%', '250%', '200%', '175%', '150%', '140%', '130%', '120%', '110%', '100%', '90%', '80%'])
    const menuBox = await menu.boundingBox()
    const barBox = await page.getByTestId('status-bar').boundingBox()
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(barBox!.y)
    await menu.getByRole('menuitem', { name: '150%' }).click()
    await waitFor(() => zoomFactor(app!), (factor) => Math.abs(factor - 1.5) < 0.001, 'the window at 150%')
    expect(await zoomLabel(page)).toBe('150%')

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
    await waitFor(() => zoomFactor(app!), (factor) => Math.abs(factor - 1.4) < 0.001, 'the window at 140%')

    // The application menu's items zoom as well.
    await app.electron.evaluate(({ BrowserWindow, Menu }) => {
      Menu.getApplicationMenu()!.getMenuItemById('view')!.submenu!.items.find((item) => item.label === 'Actual Size')!.click(undefined as never, BrowserWindow.getAllWindows()[0], BrowserWindow.getAllWindows()[0].webContents)
    })
    await waitFor(() => zoomLabel(page), (label) => label === '100%', 'the zoom reset from the menu')
    await waitFor(() => zoomFactor(app!), (factor) => Math.abs(factor - 1) < 0.001, 'the window back at 100%')

    // The zoom is a setting: the next start comes up at it.
    await page.keyboard.press('ControlOrMeta+=')
    await waitFor(() => zoomLabel(page), (label) => label === '110%', 'the zoom one step in')
    await waitFor(() => zoomFactor(app!), (factor) => Math.abs(factor - 1.1) < 0.001, 'the window at 110% before restart')
    await app.close()
    app = await launchApp({ userDataDir })
    await app.page.getByTestId('welcome-view').waitFor()
    expect(await zoomLabel(app.page)).toBe('110%')
    await waitFor(() => zoomFactor(app!), (factor) => Math.abs(factor - 1.1) < 0.001, 'the window at 110% again')
    await app.close()
    app = null
    await fs.rm(userDataDir, { recursive: true, force: true })
  })
})
