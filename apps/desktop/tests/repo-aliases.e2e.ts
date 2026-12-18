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

async function setupAliasFixture() {
  const fixture = await createFixture(async (f) => {
    await f.write('README.md', '# alpha\n')
    f.commit('Initial commit', '2026-12-01T09:00:00Z')
  })
  const alphaDir = fixture.path('alpha')
  await fs.rename(fixture.dir, alphaDir)

  const wtDir = fixture.path('feat-wt')
  fixture.gitIn(alphaDir, ['worktree', 'add', '-q', '-b', 'feat-wt', wtDir])

  const betaDir = fixture.path('beta')
  await fs.mkdir(betaDir, { recursive: true })
  fixture.gitIn(betaDir, ['init', '-q', '-b', 'main'])
  await fs.writeFile(path.join(betaDir, 'README.md'), '# beta\n')
  fixture.gitIn(betaDir, ['add', '.'])
  fixture.gitIn(betaDir, ['commit', '-q', '-m', 'Initial beta'])

  const [alphaReal, wtReal, betaReal] = await Promise.all([
    fs.realpath(alphaDir),
    fs.realpath(wtDir),
    fs.realpath(betaDir),
  ])
  const alphaCommonDir = path.join(alphaReal, '.git').replace(/\\/g, '/')
  const betaCommonDir = path.join(betaReal, '.git').replace(/\\/g, '/')

  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-alias-e2e-'))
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
  await fs.writeFile(
    path.join(userDataDir, 'workspaces.json'),
    JSON.stringify([{ id: 'ws-1', name: 'Platform', repoPaths: [betaReal] }]),
  )
  await fs.writeFile(
    path.join(userDataDir, 'profiles.json'),
    JSON.stringify([
      { id: 'default', name: 'Default', authorName: '', email: '', syncGitconfig: false },
      { id: 'work', name: 'Work', authorName: '', email: '', syncGitconfig: false },
    ]),
  )
  await fs.mkdir(path.join(userDataDir, 'profiles', 'work'), { recursive: true })

  return { userDataDir, alphaReal, wtReal, betaReal, alphaCommonDir, betaCommonDir }
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await fs.readFile(file, 'utf8')) as T
}

const mod = process.platform === 'darwin' ? 'Meta' : 'Control'

describe('per-repository display aliases', () => {
  test('renames across tab, toolbar, linked worktree, Repo Management, fuzzy finder, Welcome, and Launchpad; persists per profile; and resets cleanly', async () => {
    const { userDataDir, alphaReal, wtReal, betaReal, alphaCommonDir, betaCommonDir } = await setupAliasFixture()
    const settingsPath = path.join(userDataDir, 'settings.json')
    const recentsPath = path.join(userDataDir, 'recent-repos.json')
    const favoritesPath = path.join(userDataDir, 'favorites.json')

    app = await launchApp({ openPath: alphaReal, userDataDir, mockClipboard: true })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const alphaTab = page.locator(`[data-tab-id="repo:${alphaReal}"]`)
    await alphaTab.waitFor()
    expect(await alphaTab.locator('.og-tab__label').textContent()).toBe('alpha')
    expect(await alphaTab.getAttribute('data-tip')).toBe(alphaReal)

    // 1. Tab context menu has Rename… and omits Reset alias when unaliased.
    await alphaTab.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).waitFor()
    expect(await page.getByRole('menuitem', { name: 'Reset alias', exact: true }).count()).toBe(0)

    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    const input = dialog.getByLabel('Display name')
    expect(await input.inputValue()).toBe('alpha')
    await input.fill('  Backend API  ')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })

    // Tab label replaced with no inline original name; tab id and tooltip remain path-based.
    await expect.poll(() => alphaTab.locator('.og-tab__label').textContent()).toBe('Backend API')
    expect(await alphaTab.getAttribute('data-tab-id')).toBe(`repo:${alphaReal}`)
    expect(await alphaTab.getAttribute('data-tip')).toBe(alphaReal)

    // Toolbar repository header reflects alias and keeps real-path tooltip.
    const repoPicker = page.getByTestId('toolbar-repository')
    expect(await repoPicker.locator('.og-picker__name').textContent()).toBe('Backend API')
    expect(await repoPicker.getAttribute('data-tip')).toBe(alphaReal)

    // Toolbar repo menu shows Rename…, Reset alias, and recent repo with real-path tooltip.
    await repoPicker.click()
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).waitFor()
    await page.getByRole('menuitem', { name: 'Reset alias', exact: true }).waitFor()
    const betaMenuItem = page.getByRole('menuitem', { name: 'beta', exact: true })
    await betaMenuItem.waitFor()
    expect(await betaMenuItem.getAttribute('data-tip')).toBe(betaReal)
    await page.keyboard.press('Escape')

    // Copy path still copies the real filesystem path.
    await alphaTab.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Reset alias', exact: true }).waitFor()
    await page.getByRole('menuitem', { name: 'Copy path', exact: true }).click()
    await waitFor(
      () => page.evaluate(() => window.opengit.invoke<string>('app.readClipboardText', []).then((r) => (r.ok ? r.value : ''))),
      (value) => value === alphaReal,
      'clipboard holds real repo path',
    )

    // Settings store alias keyed by commonDir; recent-repos.json is untouched.
    await waitFor(
      async () => (await readJson<{ repoAliases?: Record<string, string> }>(settingsPath)).repoAliases?.[alphaCommonDir],
      (value) => value === 'Backend API',
      'alias persisted under commonDir',
    )
    const recentsAfter = await readJson<Array<{ path: string; name: string }>>(recentsPath)
    expect(recentsAfter.find((item) => item.path === alphaReal)?.name).toBe('alpha')

    // 2. Switch to linked worktree: shares alias as `alias · worktree`.
    const worktreesSection = page.locator('[data-section="worktrees"]')
    await worktreesSection.waitFor()
    const wtToggle = worktreesSection.locator('.og-side__head, button').first()
    if ((await wtToggle.getAttribute('aria-expanded')) === 'false') await wtToggle.click()
    const wtRow = worktreesSection.locator(`[data-worktree="${wtReal}"]`)
    await wtRow.waitFor()
    await wtRow.click()
    const wtTab = page.locator(`[data-tab-id="repo:${wtReal}"]`)
    await wtTab.waitFor()
    await expect.poll(() => wtTab.locator('.og-tab__label').textContent()).toBe('Backend API · feat-wt')
    expect(await wtTab.getAttribute('data-tip')).toBe(wtReal)
    expect(await page.getByTestId('toolbar-repository').locator('.og-picker__name').textContent()).toBe('Backend API')

    // Rename from toolbar repository menu while on linked worktree.
    await page.getByTestId('toolbar-repository').click()
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click()
    await dialog.waitFor()
    expect(await input.inputValue()).toBe('Backend API')
    await input.fill('Core Service')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await expect.poll(() => wtTab.locator('.og-tab__label').textContent()).toBe('Core Service · feat-wt')

    // 3. Fuzzy finder: tabs mode and repos mode show aliases + real-path tooltips + match original name.
    await page.keyboard.press(`${mod}+Shift+A`)
    const fuzzy = page.locator('.og-fuzzy')
    await fuzzy.waitFor()
    const tabOption = fuzzy.getByRole('option', { name: /Core Service · feat-wt/ })
    await tabOption.waitFor()
    expect(await tabOption.getAttribute('data-tip')).toBe(wtReal)
    await page.keyboard.press('Escape')

    await page.keyboard.press(`${mod}+Shift+O`)
    await fuzzy.waitFor()
    const repoOption = fuzzy.getByRole('option', { name: /Core Service/ })
    await repoOption.waitFor()
    expect(await repoOption.getAttribute('data-tip')).toBe(alphaReal)
    await fuzzy.locator('.og-fuzzy__input').fill('alpha')
    await expect.poll(() => fuzzy.getByRole('option', { name: /Core Service/ }).count()).toBe(1)
    await page.keyboard.press('Escape')

    // 4. Repo Management: open, favorites, recents, workspaces, and renaming an unopened repo.
    await page.getByTestId('tab-repo-management').click()
    await page.getByTestId('repo-management').waitFor()
    const openSection = page.getByTestId('repo-section-open')
    const favSection = page.getByTestId('repo-section-favorites')
    const wsSection = page.getByTestId('repo-section-workspace:ws-1')
    const recentSection = page.getByTestId('repo-section-recent')

    await expect.poll(() => openSection.locator(`[data-repo="${wtReal}"] .og-repomgmt__cell-name`).textContent()).toBe('Core Service · feat-wt')
    await expect.poll(() => recentSection.locator(`[data-repo="${alphaReal}"] .og-repomgmt__cell-name`).textContent()).toBe('Core Service')
    expect(await recentSection.locator(`[data-repo="${alphaReal}"] .og-repomgmt__cell-name`).getAttribute('data-tip')).toBe(alphaReal)

    const betaFavRow = favSection.locator(`[data-repo="${betaReal}"]`)
    await betaFavRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click()
    await dialog.waitFor()
    expect(await input.inputValue()).toBe('beta')
    await input.fill('Frontend Web')
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })

    await expect.poll(() => favSection.locator(`[data-repo="${betaReal}"] .og-repomgmt__cell-name`).textContent()).toBe('Frontend Web')
    await expect.poll(() => wsSection.locator(`[data-repo="${betaReal}"] .og-repomgmt__cell-name`).textContent()).toBe('Frontend Web')
    await expect.poll(() => recentSection.locator(`[data-repo="${betaReal}"] .og-repomgmt__cell-name`).textContent()).toBe('Frontend Web')
    expect(await favSection.locator(`[data-repo="${betaReal}"] .og-repomgmt__cell-name`).getAttribute('data-tip')).toBe(betaReal)

    // Favorites JSON still holds original snapshot name.
    await waitFor(
      async () => (await readJson<{ repoAliases?: Record<string, string> }>(settingsPath)).repoAliases?.[betaCommonDir],
      (value) => value === 'Frontend Web',
      'beta alias persisted under commonDir',
    )
    const favsAfter = await readJson<Array<{ path: string; name: string }>>(favoritesPath)
    expect(favsAfter.find((item) => item.path === betaReal)?.name).toBe('beta')

    // 5. Welcome view and Launchpad repo tiles reflect aliases and real-path tooltips.
    await page.getByRole('button', { name: 'New tab', exact: true }).click()
    const welcome = page.getByTestId('welcome-view')
    await welcome.waitFor()
    const welcomeBeta = welcome.locator(`[data-repo="${betaReal}"] .og-recent`).first()
    expect(await welcomeBeta.locator('.og-recent__name').textContent()).toBe('Frontend Web')
    expect(await welcomeBeta.getAttribute('data-tip')).toBe(betaReal)

    await page.getByRole('tab', { name: 'Launchpad' }).click()
    const launchpadAlpha = page.getByTestId('launchpad-repo-alpha')
    await launchpadAlpha.waitFor()
    expect(await launchpadAlpha.locator('.og-repotile__name').textContent()).toBe('Core Service')
    expect(await launchpadAlpha.getAttribute('data-tip')).toBe(alphaReal)

    // 6. Restart in a different profile: aliases are isolated per profile.
    await app.close()
    app = null

    app = await launchApp({ openPath: alphaReal, userDataDir, profile: 'work' })
    await app.page.getByTestId('repo-view').waitFor()
    await expect.poll(() => app!.page.locator(`[data-tab-id="repo:${alphaReal}"] .og-tab__label`).textContent()).toBe('alpha')
    await app.close()
    app = null

    // 7. Restart in default profile: aliases persist.
    app = await launchApp({ openPath: alphaReal, userDataDir })
    const page2 = app.page
    await page2.getByTestId('repo-view').waitFor()
    const alphaTab2 = page2.locator(`[data-tab-id="repo:${alphaReal}"]`)
    await expect.poll(() => alphaTab2.locator('.og-tab__label').textContent()).toBe('Core Service')

    // Reset beta alias via Repo Management `Reset alias`.
    await page2.getByTestId('tab-repo-management').click()
    const favBeta2 = page2.getByTestId('repo-section-favorites').locator(`[data-repo="${betaReal}"]`)
    await expect.poll(() => favBeta2.locator('.og-repomgmt__cell-name').textContent()).toBe('Frontend Web')
    await favBeta2.click({ button: 'right' })
    await page2.getByRole('menuitem', { name: 'Reset alias', exact: true }).click()
    await expect.poll(() => favBeta2.locator('.og-repomgmt__cell-name').textContent()).toBe('beta')
    await favBeta2.click({ button: 'right' })
    expect(await page2.getByRole('menuitem', { name: 'Reset alias', exact: true }).count()).toBe(0)
    await page2.keyboard.press('Escape')

    // Clear alpha alias by emptying the Rename modal.
    await alphaTab2.click({ button: 'right' })
    await page2.getByRole('menuitem', { name: 'Rename…', exact: true }).click()
    const dialog2 = page2.getByRole('dialog')
    await dialog2.waitFor()
    const input2 = dialog2.getByLabel('Display name')
    expect(await input2.inputValue()).toBe('Core Service')
    await input2.fill('')
    await dialog2.getByRole('button', { name: 'Save', exact: true }).click()
    await dialog2.waitFor({ state: 'detached' })
    await expect.poll(() => alphaTab2.locator('.og-tab__label').textContent()).toBe('alpha')

    await waitFor(
      async () => Object.keys((await readJson<{ repoAliases?: Record<string, string> }>(settingsPath)).repoAliases ?? {}).length,
      (count) => count === 0,
      'repoAliases emptied after clear and reset',
    )
  })
})
