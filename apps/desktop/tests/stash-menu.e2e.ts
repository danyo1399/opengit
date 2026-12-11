import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

async function open(dir: string): Promise<LaunchedApp> {
  app = await launchApp({ openPath: dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

describe('stashes in the commit graph and context menu', () => {
  test('renders stashes with an inline node and clean message, and executes all context menu actions', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('shared.txt', 'base\n')
      f.commit('feat(ui): support text filtering in dialog', '2026-11-01T10:00:00Z')

      await f.write('shared.txt', 'stash zero\n')
      f.git(['stash', 'push', '-m', 'testing'])

      await f.write('other.txt', 'branch work\n')
      f.commit('fix(checkout): keep ignored files that are tracked', '2026-11-01T11:00:00Z')

      await f.write('wip.txt', 'uncommitted wip\n')
    })

    const { page, screenshot } = await open(fixture.dir)

    const stashRow = page.locator('[data-testid="graph-row"][data-graph-stash="0"]')
    await stashRow.waitFor()
    await page.getByTestId('graph-wip').waitFor()

    // Stash row shows only the clean message (no "On main:" prefix) and no Branch/Tag ref pill.
    expect(await stashRow.locator('.og-graph-row__summary').innerText()).toBe('testing')
    expect(await stashRow.locator('.og-graph-ref').count()).toBe(0)

    // Hovering the stash graph node shows the "Stash" tooltip.
    await stashRow.getByTestId('graph-node').hover()
    await page.locator('.og-tooltip').waitFor()
    expect(await page.locator('.og-tooltip').innerText()).toBe('Stash')
    await page.mouse.move(2, 2)
    await page.waitForTimeout(150)
    console.log(await screenshot('stash-graph-node'))

    // Right-clicking the stash row shows the exact context menu options.
    await stashRow.click({ button: 'right' })
    const menuItems = await page.getByRole('menuitem').allInnerTexts()
    expect(menuItems).toEqual(['Apply Stash', 'Pop Stash', 'Delete Stash', 'Edit stash message', 'Hide'])
    console.log(await screenshot('stash-context-menu'))

    // 1. Edit stash message
    await page.getByRole('menuitem', { name: 'Edit stash message', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    const input = dialog.getByRole('textbox')
    expect(await input.inputValue()).toBe('testing')
    await input.fill('renamed stash')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => stashRow.locator('.og-graph-row__summary').innerText()).toBe('renamed stash')
    expect(fixture.git(['stash', 'list']).trim()).toBe('stash@{0}: On main: renamed stash')

    // 2. Hide stash from graph and restore via Show all
    await stashRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Hide', exact: true }).click()
    await stashRow.waitFor({ state: 'detached' })
    await page.getByTestId('graph-ref-filter').click()
    await stashRow.waitFor()

    // 3. Apply Stash keeps the stash and applies its changes
    await stashRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Apply Stash', exact: true }).click()
    await waitFor(() => fixture.read('shared.txt'), (content) => content === 'stash zero\n', 'stash changes to be applied')
    expect(fixture.git(['stash', 'list']).trim()).toBe('stash@{0}: On main: renamed stash')

    // Clean shared.txt before testing Pop Stash
    fixture.git(['checkout', '--', 'shared.txt'])

    // 4. Pop Stash applies changes and drops the stash
    await stashRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Pop Stash', exact: true }).click()
    await waitFor(() => fixture.read('shared.txt'), (content) => content === 'stash zero\n', 'stash changes to be popped')
    await stashRow.waitFor({ state: 'detached' })
    expect(fixture.git(['stash', 'list']).trim()).toBe('')

    // Create another stash to test Delete Stash
    fixture.git(['stash', 'push', '-m', 'to delete'])
    await stashRow.waitFor()
    await stashRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Delete Stash', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Delete stash', exact: true }).click()
    await stashRow.waitFor({ state: 'detached' })
    expect(fixture.git(['stash', 'list']).trim()).toBe('')
  })
})
