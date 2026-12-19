import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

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

async function setupContextMenuFixture() {
  const fixture = await createFixture(async (f) => {
    await f.write('README.md', '# alpha\n')
    f.commit('Initial commit', '2026-12-01T09:00:00Z')
    f.git(['remote', 'add', 'origin', 'git@github.com:octocat/alpha.git'])
    f.git(['checkout', '-b', 'feature-a'])
    await f.write('feature.txt', 'feature work\n')
    f.commit('Feature commit', '2026-12-01T10:00:00Z')
  })

  const alphaDir = fixture.path('alpha')
  await fs.rename(fixture.dir, alphaDir)

  const wtDir = fixture.path('feat-wt')
  fixture.gitIn(alphaDir, ['worktree', 'add', '-q', '-b', 'feat-wt', wtDir, 'main'])

  const betaDir = fixture.path('beta')
  await fs.mkdir(betaDir, { recursive: true })
  fixture.gitIn(betaDir, ['init', '-q', '-b', 'main'])
  await fs.writeFile(path.join(betaDir, 'README.md'), '# beta\n')
  fixture.gitIn(betaDir, ['add', '.'])
  fixture.gitIn(betaDir, ['commit', '-q', '-m', 'Initial beta'])
  fixture.gitIn(betaDir, ['checkout', '-q', '-b', 'dev'])

  const [alphaReal, wtReal, betaReal] = await Promise.all([
    fs.realpath(alphaDir),
    fs.realpath(wtDir),
    fs.realpath(betaDir),
  ])

  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-repo-ctx-e2e-'))
  extraDirs.push(userDataDir)

  await fs.writeFile(
    path.join(userDataDir, 'recent-repos.json'),
    JSON.stringify([
      { path: alphaReal, name: 'alpha', lastOpened: Date.now() },
      { path: betaReal, name: 'beta', lastOpened: Date.now() - 1000 },
    ]),
  )
  await fs.writeFile(
    path.join(userDataDir, 'favorites.json'),
    JSON.stringify([{ path: betaReal, name: 'beta', lastOpened: Date.now() - 1000 }]),
  )

  return { fixture, userDataDir, alphaReal, wtReal, betaReal }
}

describe('repository context menu', () => {
  test('opens shared menu across toolbar header, tabs, Repo Management, Welcome, and Launchpad; switches main worktree from linked worktree; renames alias; and hides Open in browser without a remote', async () => {
    const { fixture, userDataDir, alphaReal, wtReal, betaReal } = await setupContextMenuFixture()

    app = await launchApp({ openPath: alphaReal, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const repoPicker = page.getByTestId('toolbar-repository')
    const alphaTab = page.locator(`[data-tab-id="repo:${alphaReal}"]`)
    await repoPicker.waitFor()
    await alphaTab.waitFor()

    // 1. Right-click toolbar header opens the same shared menu as left-click picker, including Open in browser and Switch to main.
    await repoPicker.click({ button: 'right' })
    for (const label of [
      'Open in terminal',
      'Open in editor',
      'Reveal in file manager',
      'Copy path',
      'Open in browser',
      'Switch to main',
      'Rename…',
    ]) {
      await page.getByRole('menuitem', { name: label, exact: true }).waitFor()
    }
    await page.getByRole('menuitem', { name: /^Open repository…/ }).waitFor()
    expect(await page.getByRole('menuitem', { name: 'Switch to main', exact: true }).isDisabled()).toBe(false)

    // Clicking Open in browser launches the derived GitHub URL.
    await page.getByRole('menuitem', { name: 'Open in browser', exact: true }).click()
    const openedLinksPath = path.join(userDataDir, 'opened-links.txt')
    await waitFor(
      () => fs.readFile(openedLinksPath, 'utf8').catch(() => ''),
      (content) => content === 'https://github.com/octocat/alpha\n',
      'alpha GitHub URL opened from toolbar header context menu',
    )

    // Left-click toolbar header shows the same extended menu.
    await repoPicker.click()
    await page.getByRole('menuitem', { name: 'Open in browser', exact: true }).waitFor()
    await page.getByRole('menuitem', { name: 'Switch to main', exact: true }).waitFor()
    await page.keyboard.press('Escape')

    // 2. Switch to linked worktree tab; "Switch to main" targets the main worktree and leaves the linked worktree untouched.
    const worktreesSection = page.locator('[data-section="worktrees"]')
    await worktreesSection.waitFor()
    const wtToggle = worktreesSection.locator('.og-side__head, button').first()
    if ((await wtToggle.getAttribute('aria-expanded')) === 'false') await wtToggle.click()
    const wtRow = worktreesSection.locator(`[data-worktree="${wtReal}"]`)
    await wtRow.waitFor()
    await wtRow.click()

    const wtTab = page.locator(`[data-tab-id="repo:${wtReal}"]`)
    await wtTab.waitFor()

    // Right-click the linked worktree tab: Switch to main is enabled because main worktree is on feature-a.
    await wtTab.click({ button: 'right' })
    const switchFromTab = page.getByRole('menuitem', { name: 'Switch to main', exact: true })
    await switchFromTab.waitFor()
    expect(await switchFromTab.isDisabled()).toBe(false)
    await page.getByRole('menuitem', { name: 'Open in browser', exact: true }).waitFor()
    await switchFromTab.click()

    // Main worktree tab is opened/focused and checked out on `main`; linked worktree remains on `feat-wt`.
    await alphaTab.waitFor()
    await expect.poll(() => page.getByTestId('toolbar-branch').locator('.og-picker__name').textContent()).toBe('main')
    expect(fixture.gitIn(alphaReal, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main')
    expect(fixture.gitIn(wtReal, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('feat-wt')

    // Now that main worktree is already on `main`, Switch to main is disabled on toolbar header and tab.
    await repoPicker.click({ button: 'right' })
    const disabledOnToolbar = page.getByRole('menuitem', { name: 'Switch to main', exact: true })
    await disabledOnToolbar.waitFor()
    expect(await disabledOnToolbar.isDisabled()).toBe(true)
    await page.keyboard.press('Escape')

    await alphaTab.click({ button: 'right' })
    const disabledOnTab = page.getByRole('menuitem', { name: 'Switch to main', exact: true })
    await disabledOnTab.waitFor()
    expect(await disabledOnTab.isDisabled()).toBe(true)
    await page.keyboard.press('Escape')

    // 2b. Switch back to linked worktree while main worktree is ALREADY on `main`:
    //     "Switch to main" must remain enabled and clicking it navigates back to the main worktree without creating a new worktree.
    const worktreeCountBefore = fixture.gitIn(alphaReal, ['worktree', 'list', '--porcelain']).split('\n\n').filter(Boolean).length
    await worktreesSection.waitFor()
    if ((await wtToggle.getAttribute('aria-expanded')) === 'false') await wtToggle.click()
    await wtRow.waitFor()
    await wtRow.click()
    await wtTab.waitFor()

    // Enabled on the linked worktree tab right-click menu.
    await wtTab.click({ button: 'right' })
    const enabledOnWtTab = page.getByRole('menuitem', { name: 'Switch to main', exact: true })
    await enabledOnWtTab.waitFor()
    expect(await enabledOnWtTab.isDisabled()).toBe(false)
    await page.keyboard.press('Escape')

    // Enabled on the toolbar repository picker while on the linked worktree, and clicking it focuses the main worktree.
    await repoPicker.click()
    const enabledOnWtToolbar = page.getByRole('menuitem', { name: 'Switch to main', exact: true })
    await enabledOnWtToolbar.waitFor()
    expect(await enabledOnWtToolbar.isDisabled()).toBe(false)
    await enabledOnWtToolbar.click()

    await alphaTab.waitFor()
    await expect.poll(() => page.getByTestId('toolbar-branch').locator('.og-picker__name').textContent()).toBe('main')
    expect(fixture.gitIn(alphaReal, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main')
    expect(fixture.gitIn(wtReal, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('feat-wt')
    const worktreeCountAfter = fixture.gitIn(alphaReal, ['worktree', 'list', '--porcelain']).split('\n\n').filter(Boolean).length
    expect(worktreeCountAfter).toBe(worktreeCountBefore)

    // 3. Rename / Reset alias still work from the new shared context menu.
    await repoPicker.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await dialog.getByLabel('Display name').fill('Core Repo')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await expect.poll(() => alphaTab.locator('.og-tab__label').textContent()).toBe('Core Repo')

    await alphaTab.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Reset alias', exact: true }).click()
    await expect.poll(() => alphaTab.locator('.og-tab__label').textContent()).toBe('alpha')

    // 4. Unopened repository without a remote hides Open in browser across Repo Management and Welcome,
    //    while Launchpad shows the shared menu with Open in browser for alpha.
    await page.getByTestId('tab-repo-management').click()
    await page.getByTestId('repo-management').waitFor()
    const betaFavRow = page.getByTestId('repo-section-favorites').locator(`[data-repo="${betaReal}"]`)
    await betaFavRow.waitFor()
    await betaFavRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open repository', exact: true }).waitFor()
    await page.getByRole('menuitem', { name: 'Switch to main', exact: true }).waitFor()
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).waitFor()
    expect(await page.getByRole('menuitem', { name: 'Open in browser', exact: true }).count()).toBe(0)
    await page.keyboard.press('Escape')

    // Welcome view list right-click.
    await page.getByRole('button', { name: 'New tab', exact: true }).click()
    const welcome = page.getByTestId('welcome-view')
    await welcome.waitFor()
    const welcomeBeta = welcome.locator(`[data-repo="${betaReal}"] .og-recent`).first()
    await welcomeBeta.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open repository', exact: true }).waitFor()
    await page.getByRole('menuitem', { name: 'Switch to main', exact: true }).waitFor()
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).waitFor()
    expect(await page.getByRole('menuitem', { name: 'Open in browser', exact: true }).count()).toBe(0)
    await page.keyboard.press('Escape')

    // Launchpad tile right-click.
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    const launchpadAlpha = page.getByTestId('launchpad-repo-alpha')
    await launchpadAlpha.waitFor()
    await launchpadAlpha.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open repository', exact: true }).waitFor()
    await page.getByRole('menuitem', { name: 'Open in browser', exact: true }).waitFor()
    await page.getByRole('menuitem', { name: 'Switch to main', exact: true }).waitFor()
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).waitFor()
    await page.keyboard.press('Escape')
  })

  test('disables Switch to default branch when the default branch is checked out on a secondary worktree', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# gamma\n')
      f.commit('Initial commit', '2026-12-01T09:00:00Z')
      f.git(['checkout', '-b', 'feature-main'])
      await f.write('feature.txt', 'feature work\n')
      f.commit('Feature commit', '2026-12-01T10:00:00Z')
    })

    const gammaDir = fixture.path('gamma')
    await fs.rename(fixture.dir, gammaDir)

    const mainWtDir = fixture.path('main-wt')
    fixture.gitIn(gammaDir, ['worktree', 'add', '-q', mainWtDir, 'main'])

    const featWtDir = fixture.path('feat-wt')
    fixture.gitIn(gammaDir, ['worktree', 'add', '-q', '-b', 'feat-wt', featWtDir, 'feature-main'])

    const [gammaReal, mainWtReal, featWtReal] = await Promise.all([
      fs.realpath(gammaDir),
      fs.realpath(mainWtDir),
      fs.realpath(featWtDir),
    ])

    app = await launchApp({ openPath: gammaReal })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const repoPicker = page.getByTestId('toolbar-repository')
    const gammaTab = page.locator(`[data-tab-id="repo:${gammaReal}"]`)
    await repoPicker.waitFor()
    await gammaTab.waitFor()

    // 1. Primary worktree (on feature-main) disables Switch to main because `main` is checked out in `main-wt`.
    await repoPicker.click({ button: 'right' })
    const disabledOnPrimaryToolbar = page.getByRole('menuitem', { name: 'Switch to main', exact: true })
    await disabledOnPrimaryToolbar.waitFor()
    expect(await disabledOnPrimaryToolbar.isDisabled()).toBe(true)
    await page.keyboard.press('Escape')

    await gammaTab.click({ button: 'right' })
    const disabledOnPrimaryTab = page.getByRole('menuitem', { name: 'Switch to main', exact: true })
    await disabledOnPrimaryTab.waitFor()
    expect(await disabledOnPrimaryTab.isDisabled()).toBe(true)
    await page.keyboard.press('Escape')

    // 2. Another secondary worktree (`feat-wt`) also disables Switch to main.
    const worktreesSection = page.locator('[data-section="worktrees"]')
    await worktreesSection.waitFor()
    const wtToggle = worktreesSection.locator('.og-side__head, button').first()
    if ((await wtToggle.getAttribute('aria-expanded')) === 'false') await wtToggle.click()
    await worktreesSection.locator(`[data-worktree="${featWtReal}"]`).click()

    const featWtTab = page.locator(`[data-tab-id="repo:${featWtReal}"]`)
    await featWtTab.waitFor()

    await repoPicker.click()
    const disabledOnFeatToolbar = page.getByRole('menuitem', { name: 'Switch to main', exact: true })
    await disabledOnFeatToolbar.waitFor()
    expect(await disabledOnFeatToolbar.isDisabled()).toBe(true)
    await page.keyboard.press('Escape')

    // 3. The secondary worktree holding `main` (`main-wt`) also disables Switch to main.
    if ((await wtToggle.getAttribute('aria-expanded')) === 'false') await wtToggle.click()
    await worktreesSection.locator(`[data-worktree="${mainWtReal}"]`).click()

    const mainWtTab = page.locator(`[data-tab-id="repo:${mainWtReal}"]`)
    await mainWtTab.waitFor()

    await mainWtTab.click({ button: 'right' })
    const disabledOnMainWtTab = page.getByRole('menuitem', { name: 'Switch to main', exact: true })
    await disabledOnMainWtTab.waitFor()
    expect(await disabledOnMainWtTab.isDisabled()).toBe(true)
    await page.keyboard.press('Escape')
  })
})
