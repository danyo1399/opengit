import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { configureAi, launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const extraDirs: string[] = []

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
  for (const dir of extraDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function triggerViewMenuToggleGraph(launched: LaunchedApp): Promise<void> {
  await launched.electron.evaluate(({ BrowserWindow, Menu }) => {
    const viewMenu = Menu.getApplicationMenu()!.getMenuItemById('view')!
    const item = viewMenu.submenu!.items.find((entry) => entry.label === 'Toggle Commit Graph')!
    const win = BrowserWindow.getAllWindows()[0]
    item.click(undefined as never, win, win.webContents)
  })
}

async function runPaletteCommand(launched: LaunchedApp, label: string): Promise<void> {
  const { page } = launched
  await page.keyboard.press('ControlOrMeta+p')
  const input = page.locator('.og-fuzzy__input')
  await input.waitFor({ state: 'visible' })
  await input.fill(label)
  const item = page.locator('.og-fuzzy__item', { hasText: label }).first()
  await item.waitFor({ state: 'visible' })
  await item.click()
}

describe('show/hide commit graph pane', () => {
  test('guards empty/left-only workspace, toggles via all five controls, and preserves preference across last-panel close', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# Demo\n')
      f.commit('Initial commit', '2026-11-01T10:00:00Z')
      await f.write('notes.txt', 'hello\n')
      f.commit('Add notes', '2026-11-02T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app

    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const graphButton = page.getByTestId('toolbar-graph')
    expect(await graphButton.getAttribute('aria-pressed')).toBe('true')
    expect(await graphButton.getAttribute('data-tip')).toContain('Hide commit graph')

    // 1. No right panel open (LeftPanel alone does not count): requesting hide shows hint and keeps graph visible & pref false.
    await graphButton.click()
    await page.locator('.og-toast', { hasText: 'Open Bots, Chat, or Files to hide the commit graph.' }).waitFor({ state: 'visible' })
    expect(await page.locator('.og-graph').count()).toBe(1)
    expect(await graphButton.getAttribute('aria-pressed')).toBe('true')
    expect(await page.evaluate(() => localStorage.getItem('opengit.graph-hidden'))).toBeNull()

    // 2. Open Bots and toggle via Toolbar button.
    await page.getByTestId('toolbar-bots').click()
    await page.getByTestId('bots-panel').waitFor({ state: 'visible' })

    await graphButton.click()
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)
    await expect.poll(() => page.getByTestId('repo-center').evaluate((el) => getComputedStyle(el).display)).toBe('none')
    expect(await graphButton.getAttribute('aria-pressed')).toBe('false')
    expect(await graphButton.getAttribute('data-tip')).toContain('Show commit graph')
    expect(await page.evaluate(() => localStorage.getItem('opengit.graph-hidden'))).toBe('true')

    // 3. Closing last right panel reveals graph automatically while preserving opengit.graph-hidden = 'true'.
    await page.getByTestId('toolbar-bots').click()
    await expect.poll(() => page.getByTestId('bots-panel').count()).toBe(0)
    await expect.poll(() => page.locator('.og-graph').count()).toBe(1)
    expect(await graphButton.getAttribute('aria-pressed')).toBe('true')
    expect(await page.evaluate(() => localStorage.getItem('opengit.graph-hidden'))).toBe('true')

    // Reopening Files immediately returns to the hidden-graph full-width layout.
    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('explorer-panel').waitFor({ state: 'visible' })
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)
    expect(await graphButton.getAttribute('aria-pressed')).toBe('false')

    // 4. Toggle via View -> Toggle Commit Graph menu action (stateless).
    await triggerViewMenuToggleGraph(app)
    await expect.poll(() => page.locator('.og-graph').count()).toBe(1)
    expect(await graphButton.getAttribute('aria-pressed')).toBe('true')
    expect(await page.evaluate(() => localStorage.getItem('opengit.graph-hidden'))).toBe('false')

    // 5. Toggle via Command Palette contextual Hide Commit Graph / Show Commit Graph.
    await runPaletteCommand(app, 'Hide Commit Graph')
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)
    expect(await graphButton.getAttribute('aria-pressed')).toBe('false')

    await runPaletteCommand(app, 'Show Commit Graph')
    await expect.poll(() => page.locator('.og-graph').count()).toBe(1)
    expect(await graphButton.getAttribute('aria-pressed')).toBe('true')

    // 6. Toggle via Mod+Alt+G while typing inside Agent Chat composer and Bots input (WHILE_TYPING).
    await configureAi(page, 'http://127.0.0.1:1')
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor({ state: 'visible' })
    const chatComposer = page.getByTestId('chat-input')
    await chatComposer.waitFor({ state: 'visible' })
    await expect.poll(() => chatComposer.isEnabled()).toBe(true)
    await chatComposer.click()
    await chatComposer.fill('draft prompt')
    await page.keyboard.press('ControlOrMeta+Alt+g')
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)
    // Agent Chat stayed mounted and kept its draft intact.
    expect(await chatComposer.inputValue()).toBe('draft prompt')
    await page.keyboard.press('ControlOrMeta+Alt+g')
    await expect.poll(() => page.locator('.og-graph').count()).toBe(1)
    expect(await chatComposer.inputValue()).toBe('draft prompt')

    await page.getByTestId('toolbar-bots').click()
    await page.getByTestId('bots-panel').waitFor({ state: 'visible' })
    const botsSearchInput = page.getByTestId('bots-panel').locator('input, textarea').first()
    if ((await botsSearchInput.count()) > 0 && (await botsSearchInput.isVisible()) && (await botsSearchInput.isEnabled())) {
      await botsSearchInput.click()
      await page.keyboard.press('ControlOrMeta+Alt+g')
      await expect.poll(() => page.locator('.og-graph').count()).toBe(0)
      await page.keyboard.press('ControlOrMeta+Alt+g')
      await expect.poll(() => page.locator('.og-graph').count()).toBe(1)
    }
    await page.getByTestId('toolbar-bots').click()

    // 7. Graph background context menu offers "Hide commit graph", distinct from column-header lane "Graph" checkbox.
    const graphHeader = page.getByTestId('commit-graph-header')
    await graphHeader.click({ button: 'right', position: { x: 80, y: 10 } })
    const headerMenu = page.locator('.og-menu')
    await headerMenu.waitFor({ state: 'visible' })
    expect(await headerMenu.getByRole('menuitem', { name: 'Graph', exact: true }).count()).toBe(1)
    expect(await headerMenu.getByRole('menuitem', { name: /Hide commit graph/i }).count()).toBe(0)
    await page.keyboard.press('Escape')
    await headerMenu.waitFor({ state: 'hidden' })

    const graphBody = page.getByTestId('commit-graph')
    const box = await graphBody.boundingBox()
    expect(box).not.toBeNull()
    await graphBody.click({ button: 'right', position: { x: Math.round(box!.width / 2), y: Math.round(box!.height - 24) } })
    const bgMenu = page.locator('.og-menu')
    await bgMenu.waitFor({ state: 'visible' })
    await bgMenu.getByRole('menuitem', { name: /Hide commit graph/i }).click()
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)
  })

  test('expands beyond 80% with LeftRail collapsed, applies multi-pane priority, suppresses duplicate seam, and preserves saved widths', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# Layout\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app

    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Seed custom saved widths and reload so RepoView loads them cleanly.
    const savedBefore = { left: 260, right: 320, explorer: 250, chat: 340, bots: 410 }
    await page.evaluate((widths) => localStorage.setItem('opengit.panel-widths', JSON.stringify(widths)), savedBefore)
    await page.reload()
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Open Bots, collapse LeftPanel to LeftRail (Mod+J), and hide commit graph.
    await page.getByTestId('toolbar-bots').click()
    await page.getByTestId('bots-panel').waitFor({ state: 'visible' })
    await page.keyboard.press('ControlOrMeta+j')
    await page.getByTestId('left-rail').waitFor({ state: 'visible' })

    const botsWidthBefore = (await page.getByTestId('bots-panel').boundingBox())!.width
    expect(Math.round(botsWidthBefore)).toBe(410)

    await page.getByTestId('toolbar-graph').click()
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)

    // Bots fills beyond the old 80% cap, omits its resizer, and suppresses its left border seam against LeftRail.
    const columnsBox = (await page.locator('.og-repo__columns').boundingBox())!
    const botsFillBox = (await page.getByTestId('bots-panel').boundingBox())!
    expect(botsFillBox.width).toBeGreaterThan(columnsBox.width * 0.85)
    expect(await page.getByTestId('bots-resizer').count()).toBe(0)
    expect(
      await page.getByTestId('bots-panel').locator('> .og-side--right').evaluate((el) => getComputedStyle(el).borderLeftWidth),
    ).toBe('0px')

    // Saved widths must not have been mutated while filling.
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('opengit.panel-widths') ?? '{}'))).toEqual(savedBefore)

    // Open Chat alongside Bots: Bots stays fill pane, Chat keeps its saved width (340) and suppresses seam, and Chat gets a right-edge resizer.
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('chat-panel').waitFor({ state: 'visible' })
    await expect.poll(() => page.getByTestId('chat-resizer').count()).toBe(1)
    expect(await page.getByTestId('bots-resizer').count()).toBe(0)

    const chatBox = (await page.getByTestId('chat-panel').boundingBox())!
    const botsBoxWithChat = (await page.getByTestId('bots-panel').boundingBox())!
    expect(Math.round(chatBox.width)).toBe(340)
    expect(botsBoxWithChat.width).toBeGreaterThan(410)
    expect(
      await page.getByTestId('chat-panel').locator('> .og-side--right').evaluate((el) => getComputedStyle(el).borderLeftWidth),
    ).toBe('0px')
    expect(
      await page
        .getByTestId('bots-panel')
        .locator('> .og-side--right')
        .evaluate((el) => Number.parseFloat(getComputedStyle(el).borderLeftWidth)),
    ).toBeGreaterThan(0)

    // Drag Chat's resizer rightward (+60px): Chat widens to ~400 while Bots's saved width stays 410.
    const resizerBox = (await page.getByTestId('chat-resizer').boundingBox())!
    const startX = resizerBox.x + resizerBox.width / 2
    const startY = resizerBox.y + resizerBox.height / 2
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(startX + 60, startY)
    await page.mouse.up()

    await expect.poll(async () => Math.round((await page.getByTestId('chat-panel').boundingBox())!.width)).toBe(400)
    const afterDragSaved = await page.evaluate(() => JSON.parse(localStorage.getItem('opengit.panel-widths') ?? '{}'))
    expect(afterDragSaved.chat).toBe(400)
    expect(afterDragSaved.bots).toBe(410)

    // Close Bots -> Chat becomes the fill pane; open Files & Commit details and close higher-priority panes to verify Files -> Commit details fill priority.
    await page.getByTestId('toolbar-bots').click()
    await expect.poll(() => page.getByTestId('bots-panel').count()).toBe(0)
    expect(await page.getByTestId('chat-resizer').count()).toBe(0)
    await expect.poll(async () => (await page.getByTestId('chat-panel').boundingBox())!.width).toBeGreaterThan(columnsBox.width * 0.85)

    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('explorer-panel').waitFor({ state: 'visible' })
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByTestId('details-panel').waitFor({ state: 'visible' })
    // Chat still wins over Files and Commit details.
    expect(await page.getByTestId('chat-resizer').count()).toBe(0)
    expect(await page.getByTestId('explorer-resizer').count()).toBe(1)
    expect(await page.getByTestId('details-resizer').count()).toBe(1)

    // Close Chat -> Files becomes fill pane while Commit details keeps its saved width (320).
    await page.getByTestId('toolbar-chat').click()
    await expect.poll(() => page.getByTestId('chat-panel').count()).toBe(0)
    expect(await page.getByTestId('explorer-resizer').count()).toBe(0)
    expect(Math.round((await page.getByTestId('details-panel').boundingBox())!.width)).toBe(320)

    // Close Files -> Commit details becomes fill pane beyond 80%.
    await page.getByTestId('toolbar-explorer').click()
    await expect.poll(() => page.getByTestId('explorer-panel').count()).toBe(0)
    expect(await page.getByTestId('details-resizer').count()).toBe(0)
    await expect.poll(async () => (await page.getByTestId('details-panel').boundingBox())!.width).toBeGreaterThan(columnsBox.width * 0.85)

    // Close Commit details (reopen Chat first to keep graph hidden), then show graph: saved widths of Chat (400) and Bots (410) are restored accurately.
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('chat-panel').waitFor({ state: 'visible' })
    await page.keyboard.press('ControlOrMeta+k')
    await expect.poll(() => page.getByTestId('details-panel').count()).toBe(0)
    await page.getByTestId('toolbar-graph').click()
    await expect.poll(() => page.locator('.og-graph').count()).toBe(1)
    await expect.poll(async () => Math.round((await page.getByTestId('chat-panel').boundingBox())!.width)).toBe(400)
    await page.getByTestId('toolbar-bots').click()
    await page.getByTestId('bots-panel').waitFor({ state: 'visible' })
    await expect.poll(async () => Math.round((await page.getByTestId('bots-panel').boundingBox())!.width)).toBe(410)
  })

  test('handles non-graph views, active and maximized terminals, and commit graph search focus', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('hello.txt', 'alpha\nbeta\ngamma\n')
      f.commit('Initial hello commit', '2026-11-01T10:00:00Z')
      await f.write('hello.txt', 'alpha\nbeta changed\ngamma\n')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app

    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Open Files and hide commit graph.
    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('explorer-panel').waitFor({ state: 'visible' })
    await page.getByTestId('toolbar-graph').click()
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)

    // 1. Open a file over the hidden graph -> FileView appears temporarily; Mod+F inside FileView opens in-file find, NOT graph search.
    await page.locator('[data-explorer-file="hello.txt"]').click()
    await page.getByTestId('file-title').waitFor({ state: 'visible' })
    const fileContent = page.getByTestId('repo-center').getByText('beta changed')
    await fileContent.waitFor({ state: 'visible' })
    expect(await page.getByTestId('toolbar-graph').getAttribute('aria-pressed')).toBe('false')

    await fileContent.click()
    await page.keyboard.press('ControlOrMeta+f')
    await page.getByTestId('file-find-input').waitFor({ state: 'visible' })
    expect(await page.locator('.og-graph').count()).toBe(0)

    // Closing the file view returns to the hidden graph.
    await page.getByTestId('close-view').click()
    await expect.poll(() => page.getByTestId('file-title').count()).toBe(0)
    expect(await page.locator('.og-graph').count()).toBe(0)
    expect(await page.getByTestId('repo-center').evaluate((el) => getComputedStyle(el).display)).toBe('none')

    // 2. Open a diff over the hidden graph (via Mod+K to open Commit details panel while graph stays hidden),
    // then click Graph toolbar button -> closes diff and shows graph.
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByTestId('commit-panel').waitFor({ state: 'visible' })
    await page.locator('[data-testid="unstaged-files"] [data-file="hello.txt"]').click()
    await page.getByTestId('diff-view').waitFor({ state: 'visible' })
    expect(await page.getByTestId('toolbar-graph').getAttribute('aria-pressed')).toBe('false')

    await page.getByTestId('toolbar-graph').click()
    await expect.poll(() => page.getByTestId('diff-view').count()).toBe(0)
    await expect.poll(() => page.locator('.og-graph').count()).toBe(1)
    expect(await page.getByTestId('toolbar-graph').getAttribute('aria-pressed')).toBe('true')

    // 3. Active terminal stays mounted and visible while graph is suppressed; hiding terminal collapses center and expands right pane.
    await page.keyboard.press('Control+`')
    await page.getByTestId('terminal-panel').waitFor({ state: 'visible' })
    await page.getByTestId('toolbar-graph').click()
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)
    expect(await page.getByTestId('terminal-panel').isVisible()).toBe(true)
    expect(await page.getByTestId('repo-center').evaluate((el) => getComputedStyle(el).display)).not.toBe('none')

    // Hide terminal -> center collapses, terminal stays mounted (hidden), right pane fills.
    await page.getByTestId('terminal-hide').click()
    await expect.poll(() => page.getByTestId('repo-center').evaluate((el) => getComputedStyle(el).display)).toBe('none')
    expect(await page.getByTestId('terminal-panel').count()).toBe(1)

    // Reopen terminal and maximize it -> clicking Graph unmaximizes terminal and reveals graph.
    await page.keyboard.press('Control+`')
    await page.getByTestId('terminal-panel').waitFor({ state: 'visible' })
    await page.getByTestId('terminal-maximize').click()
    await expect.poll(() => page.getByTestId('terminal-panel').evaluate((el) => el.classList.contains('og-terminal--maximized'))).toBe(true)
    expect(await page.getByTestId('toolbar-graph').getAttribute('aria-pressed')).toBe('false')

    await page.getByTestId('toolbar-graph').click()
    await expect.poll(() => page.getByTestId('terminal-panel').evaluate((el) => el.classList.contains('og-terminal--maximized'))).toBe(false)
    await expect.poll(() => page.locator('.og-graph').count()).toBe(1)
    expect(await page.getByTestId('toolbar-graph').getAttribute('aria-pressed')).toBe('true')

    // 4. Search reveals graph, unmaximizes terminal, and focuses "Search commits".
    await page.getByTestId('terminal-maximize').click()
    await expect.poll(() => page.getByTestId('terminal-panel').evaluate((el) => el.classList.contains('og-terminal--maximized'))).toBe(true)
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    await expect.poll(() => page.getByTestId('terminal-panel').evaluate((el) => el.classList.contains('og-terminal--maximized'))).toBe(false)
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null)).toBe('Search commits')

    // Hide terminal, hide graph, then trigger Mod+F from repo workspace -> reveals graph and focuses "Search commits".
    await page.getByTestId('terminal-hide').click()
    await page.getByTestId('toolbar-graph').click()
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)

    await page.locator('[data-testid="explorer-panel"]').click({ position: { x: 12, y: 12 } })
    await page.keyboard.press('ControlOrMeta+f')
    await expect.poll(() => page.locator('.og-graph').count()).toBe(1)
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null)).toBe('Search commits')

    // Command Palette "Search the commit history" from a non-graph center view over a hidden graph closes the view, reveals graph, and focuses "Search commits".
    await page.getByTestId('toolbar-graph').click()
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)
    await page.locator('[data-explorer-file="hello.txt"]').click()
    await page.getByTestId('file-title').waitFor({ state: 'visible' })
    await runPaletteCommand(app, 'Search the commit history')
    await expect.poll(() => page.getByTestId('file-title').count()).toBe(0)
    await expect.poll(() => page.locator('.og-graph').count()).toBe(1)
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null)).toBe('Search commits')

    // Commit loading and fuzzy-finder commit search remain intact while the graph is suppressed.
    await page.getByTestId('toolbar-graph').click()
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)
    await page.keyboard.press('ControlOrMeta+p')
    const fuzzyInput = page.locator('.og-fuzzy__input')
    await fuzzyInput.waitFor({ state: 'visible' })
    await fuzzyInput.fill('Initial hello')
    await page.locator('.og-fuzzy__item', { hasText: 'Initial hello commit' }).first().waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
  })

  test('persists preference across reload and repository tab switches while leaving Welcome view unaffected', async () => {
    const repoA = await createFixture(async (f) => {
      await f.write('a.txt', 'repo a\n')
      f.commit('Commit A', '2026-11-01T10:00:00Z')
    })
    const repoB = await createFixture(async (f) => {
      await f.write('b.txt', 'repo b\n')
      f.commit('Commit B', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-e2e-graph-persist-'))
    extraDirs.push(userDataDir)

    app = await launchApp({ openPath: `${repoA.dir}${path.delimiter}${repoB.dir}`, userDataDir })
    let { page } = app

    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Open Bots (global across repo tabs) and hide the commit graph.
    await page.getByTestId('toolbar-bots').click()
    await page.getByTestId('bots-panel').waitFor({ state: 'visible' })
    await page.getByTestId('toolbar-graph').click()
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)

    // Switch to the other repository tab -> preference applies there too.
    const repoTabs = page.locator('[data-tab-id^="repo:"]')
    expect(await repoTabs.count()).toBe(2)
    await repoTabs.first().click()
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)
    expect(await page.getByTestId('toolbar-graph').getAttribute('aria-pressed')).toBe('false')

    // Welcome view is unaffected when opening a new tab.
    await page.keyboard.press('ControlOrMeta+t')
    await page.getByTestId('welcome-view').waitFor({ state: 'visible' })
    expect(await page.getByTestId('welcome-view').isVisible()).toBe(true)
    expect(await page.getByTestId('bots-panel').isVisible()).toBe(true)

    // Close and relaunch app with the same profile directory -> preference persists across restart.
    await app.close()
    app = null

    app = await launchApp({ openPath: repoA.dir, userDataDir })
    page = app.page
    await page.getByTestId('repo-view').waitFor()
    await expect.poll(() => page.evaluate(() => localStorage.getItem('opengit.graph-hidden'))).toBe('true')

    // Open Bots (or Files) -> hidden preference immediately hides the graph without needing to toggle again.
    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('explorer-panel').waitFor({ state: 'visible' })
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)
    expect(await page.getByTestId('toolbar-graph').getAttribute('aria-pressed')).toBe('false')
  })
})
