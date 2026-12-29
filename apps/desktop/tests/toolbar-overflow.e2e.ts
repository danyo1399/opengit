import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

describe('toolbar right-hand menu overflow collapse', () => {
  test('collapses all seven right buttons into a More menu when narrow and restores them when wide', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app

    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const rightToolbar = page.locator('.og-toolbar__end')
    const centerToolbar = page.locator('.og-toolbar__center')
    const overflowButton = rightToolbar.getByTestId('toolbar-right-overflow')

    // At default width, all 7 buttons render in order and the overflow button is absent.
    await expect
      .poll(() =>
        rightToolbar
          .locator('button.og-tool__main')
          .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label'))),
      )
      .toEqual(['Graph', 'Files', 'Chat', 'Bots', 'Agent', 'Actions', 'Search'])
    expect(await overflowButton.count()).toBe(0)
    expect(await rightToolbar.getByTestId('toolbar-graph').getAttribute('aria-pressed')).toBe('true')

    // Resize narrow so the right toolbar section cannot fit all 7 buttons.
    const browserWindow = await app.electron.browserWindow(page)
    await browserWindow.evaluate((win) => win.setContentSize(960, 800))

    await overflowButton.waitFor({ state: 'visible' })
    expect(await rightToolbar.getByTestId('toolbar-graph').count()).toBe(0)
    expect(await rightToolbar.getByTestId('toolbar-explorer').count()).toBe(0)
    expect(await rightToolbar.getByTestId('toolbar-chat').count()).toBe(0)
    expect(await rightToolbar.getByTestId('toolbar-bots').count()).toBe(0)
    expect(await rightToolbar.getByTestId('toolbar-agent').count()).toBe(0)
    expect(await overflowButton.getAttribute('aria-label')).toBe('More')
    expect(await overflowButton.getAttribute('aria-haspopup')).toBe('menu')
    expect(await overflowButton.getAttribute('aria-expanded')).toBe('false')
    expect(await overflowButton.getAttribute('data-tip')).toBe('More tools')
    expect(await overflowButton.isEnabled()).toBe(true)

    const [endBox, centerBox, moreBox] = await Promise.all([
      rightToolbar.boundingBox(),
      centerToolbar.boundingBox(),
      overflowButton.boundingBox(),
    ])
    expect(endBox).not.toBeNull()
    expect(centerBox).not.toBeNull()
    expect(moreBox).not.toBeNull()
    expect(moreBox!.x).toBeGreaterThanOrEqual(endBox!.x - 1)
    expect(moreBox!.x + moreBox!.width).toBeLessThanOrEqual(endBox!.x + endBox!.width + 1)
    expect(moreBox!.x).toBeGreaterThanOrEqual(centerBox!.x + centerBox!.width - 1)

    // Hovering displays the descriptive tooltip.
    await overflowButton.hover()
    const tooltip = page.locator('.og-tooltip')
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe('More tools')

    // Clicking opens the menu within the viewport with all 7 items, icons, and shortcuts.
    await overflowButton.click()
    const menu = page.locator('.og-menu')
    await menu.waitFor({ state: 'visible' })
    expect(await overflowButton.getAttribute('aria-expanded')).toBe('true')

    const labels = await menu
      .locator('.og-menu__item-label')
      .evaluateAll((items) => items.map((el) => el.textContent?.trim()))
    expect(labels).toEqual(['Graph', 'Files', 'Chat', 'Bots', 'Agent', 'Actions', 'Search'])

    const itemDetails = await menu.locator('[role="menuitem"]').evaluateAll((items) =>
      items.map((item) => ({
        label: item.querySelector('.og-menu__item-label')?.textContent?.trim() ?? '',
        hasIcon: Boolean(item.querySelector('.og-menu__icon svg, .og-menu__check svg')),
        shortcut: item.querySelector('.og-menu__shortcut')?.textContent?.trim() ?? '',
      })),
    )
    expect(itemDetails.every((item) => item.hasIcon)).toBe(true)
    expect(itemDetails.find((item) => item.label === 'Graph')?.shortcut).not.toBe('')
    expect(itemDetails.find((item) => item.label === 'Files')?.shortcut).not.toBe('')
    expect(itemDetails.find((item) => item.label === 'Actions')?.shortcut).not.toBe('')
    expect(itemDetails.find((item) => item.label === 'Search')?.shortcut).not.toBe('')
    expect(await menu.getByRole('menuitem', { name: /Graph/ }).locator('.og-menu__check').count()).toBe(1)

    const menuBox = await menu.boundingBox()
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
    expect(menuBox).not.toBeNull()
    expect(menuBox!.x).toBeGreaterThanOrEqual(7.5)
    expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(viewport.width - 7.5)

    // Clicking the overflow button while the menu is open toggles it closed.
    await overflowButton.click()
    await menu.waitFor({ state: 'hidden' })
    expect(await overflowButton.getAttribute('aria-expanded')).toBe('false')

    // 1. Files: opens explorer and reflects checked state in the collapsed menu.
    await overflowButton.click()
    await menu.waitFor({ state: 'visible' })
    await menu.getByRole('menuitem', { name: /Files/ }).click()
    await page.getByTestId('file-explorer-panel').waitFor({ state: 'visible' })

    await overflowButton.click()
    await menu.waitFor({ state: 'visible' })
    expect(await menu.getByRole('menuitem', { name: /Files/ }).locator('.og-menu__check').count()).toBe(1)
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })

    // 2. Chat: opens agent chat and reflects checked state in the collapsed menu.
    await overflowButton.click()
    await menu.waitFor({ state: 'visible' })
    await menu.getByRole('menuitem', { name: /Chat/ }).click()
    await page.getByTestId('agent-chat').waitFor({ state: 'visible' })

    await overflowButton.click()
    await menu.waitFor({ state: 'visible' })
    expect(await menu.getByRole('menuitem', { name: /Chat/ }).locator('.og-menu__check').count()).toBe(1)
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })

    // 2b. Bots: opens bots panel and reflects checked state in the collapsed menu.
    await overflowButton.click()
    await menu.waitFor({ state: 'visible' })
    await menu.getByRole('menuitem', { name: /Bots/ }).click()
    await page.getByTestId('bots-panel').waitFor({ state: 'visible' })

    await overflowButton.click()
    await menu.waitFor({ state: 'visible' })
    expect(await menu.getByRole('menuitem', { name: /Bots/ }).locator('.og-menu__check').count()).toBe(1)
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })

    // 2c. Graph: hides the commit graph pane when right panels are open and reflects unchecked state in the More menu.
    await overflowButton.click()
    await menu.waitFor({ state: 'visible' })
    await menu.getByRole('menuitem', { name: /Graph/ }).click()
    await expect.poll(() => page.locator('.og-graph').count()).toBe(0)

    await overflowButton.click()
    await menu.waitFor({ state: 'visible' })
    expect(await menu.getByRole('menuitem', { name: /Graph/ }).locator('.og-menu__check').count()).toBe(0)
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })

    // 3. Agent: opens Start an Agent Session dialog.
    await overflowButton.click()
    await menu.waitFor({ state: 'visible' })
    await menu.getByRole('menuitem', { name: /Agent/ }).click()
    const agentDialog = page.getByRole('dialog', { name: 'Start an Agent Session' })
    await agentDialog.waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    await agentDialog.waitFor({ state: 'hidden' })

    // 4. Actions: opens Fuzzy Finder.
    await overflowButton.click()
    await menu.waitFor({ state: 'visible' })
    await menu.getByRole('menuitem', { name: /Actions/ }).click()
    const fuzzyDialog = page.getByRole('dialog', { name: 'Fuzzy finder' })
    await fuzzyDialog.waitFor({ state: 'visible' })
    await expect
      .poll(() =>
        fuzzyDialog.locator('.og-fuzzy__input').evaluate((el) => document.activeElement === el),
      )
      .toBe(true)
    await page.keyboard.press('Escape')
    await fuzzyDialog.waitFor({ state: 'hidden' })

    // 5. Search: reveals the commit graph and focuses the commit history search input.
    await overflowButton.click()
    await menu.waitFor({ state: 'visible' })
    await menu.getByRole('menuitem', { name: /Search/ }).click()
    await expect.poll(() => page.locator('.og-graph').count()).toBe(1)
    await expect
      .poll(() =>
        page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null),
      )
      .toBe('Search commits')

    // Reopen the More menu, then widen the window back to default size:
    // the menu must close, the overflow button must vanish, and pressed states must persist.
    await overflowButton.click()
    await menu.waitFor({ state: 'visible' })
    await browserWindow.evaluate((win) => win.setContentSize(1440, 900))

    await menu.waitFor({ state: 'hidden' })
    await overflowButton.waitFor({ state: 'detached' })
    await expect
      .poll(() =>
        rightToolbar
          .locator('button.og-tool__main')
          .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label'))),
      )
      .toEqual(['Graph', 'Files', 'Chat', 'Bots', 'Agent', 'Actions', 'Search'])

    expect(await rightToolbar.getByTestId('toolbar-graph').getAttribute('aria-pressed')).toBe('true')
    expect(await rightToolbar.getByTestId('toolbar-explorer').getAttribute('aria-pressed')).toBe('true')
    expect(await rightToolbar.getByTestId('toolbar-chat').getAttribute('aria-pressed')).toBe('true')
    expect(await rightToolbar.getByTestId('toolbar-bots').getAttribute('aria-pressed')).toBe('true')
  })
})
