import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { ensureSectionOpen, launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

interface Shas {
  base: string
  dep: string
  feature: string
}

async function overloadedRepo(): Promise<{ fixture: Fixture; shas: Shas; profile: string }> {
  const shas: Shas = { base: '', dep: '', feature: '' }
  const fixture = await createFixture(async (f) => {
    await f.write('README.md', '# overload demo\n')
    shas.base = f.commit('Base commit', '2026-11-01T10:00:00Z')
    f.git(['tag', 'v1.0.0'])

    // Branch with its own commit under dependabot/npm_and_yarn.
    f.git(['checkout', '-q', '-b', 'dependabot/npm_and_yarn/pkg-01'])
    await f.write('dep.txt', 'pkg-01\n')
    shas.dep = f.commit('Bump dep 01', '2026-11-01T11:00:00Z')

    // Branch with its own commit under feature.
    f.git(['checkout', '-q', '-b', 'feature/item-01', 'main'])
    await f.write('feature.txt', 'item-01\n')
    shas.feature = f.commit('Add item 01', '2026-11-01T12:00:00Z')

    f.git(['checkout', '-q', 'main'])

    // Fill out > 20 local branches across nested folders and flat branches.
    for (let i = 2; i <= 10; i++) {
      f.git(['branch', `dependabot/npm_and_yarn/pkg-${String(i).padStart(2, '0')}`, shas.base])
    }
    for (let i = 2; i <= 8; i++) {
      f.git(['branch', `feature/item-${String(i).padStart(2, '0')}`, shas.base])
    }
    for (let i = 1; i <= 5; i++) {
      f.git(['branch', `cursor/task-${String(i).padStart(2, '0')}`, shas.base])
    }
    for (const flat of ['develop', 'staging', 'release-cand', 'hotfix-base']) {
      f.git(['branch', flat, shas.base])
    }

    // Add origin remote with > 20 remote branches.
    f.git(['remote', 'add', 'origin', 'https://example.invalid/overload.git'])
    f.git(['update-ref', 'refs/remotes/origin/main', shas.base])
    for (let i = 1; i <= 10; i++) {
      f.git(['update-ref', `refs/remotes/origin/dependabot/npm_and_yarn/r-pkg-${String(i).padStart(2, '0')}`, shas.base])
    }
    for (let i = 1; i <= 8; i++) {
      f.git(['update-ref', `refs/remotes/origin/feature/r-item-${String(i).padStart(2, '0')}`, shas.base])
    }
    for (let i = 1; i <= 5; i++) {
      f.git(['update-ref', `refs/remotes/origin/cursor/r-task-${String(i).padStart(2, '0')}`, shas.base])
    }
    for (const flat of ['develop', 'staging', 'release-cand', 'hotfix-base']) {
      f.git(['update-ref', `refs/remotes/origin/${flat}`, shas.base])
    }

    // Add a stash so the Stash section is non-empty too.
    await f.write('README.md', '# overload demo\nstashed edit\n')
    f.git(['stash', '-q'])
  })
  const profile = fixture.path('profile')
  await fs.mkdir(profile, { recursive: true })
  return { fixture, shas, profile }
}

async function open(fixture: Fixture, profile: string): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir, userDataDir: profile })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

describe('branch overload handling', () => {
  test('collapses slash folders on large repos, keeps lower sections visible, and persists folder state', async () => {
    const { fixture, profile } = await overloadedRepo()
    const { page } = await open(fixture, profile)

    const local = page.locator('[data-section="local"]')
    const depFolder = local.locator('[data-branch-folder="dependabot/npm_and_yarn"]')
    await depFolder.waitFor()
    expect(await depFolder.getAttribute('aria-expanded')).toBe('false')
    expect(await depFolder.innerText()).toContain('dependabot/npm_and_yarn')
    expect(await depFolder.innerText()).toContain('10')

    // Collapsed folder hides its children, while the current flat branch remains visible.
    expect(await local.locator('[data-branch="dependabot/npm_and_yarn/pkg-01"]').count()).toBe(0)
    await local.locator('[data-branch="main"]').waitFor()

    // Sticky sections keep every section header visible inside the left sidebar viewport.
    const sidebarBox = await page.locator('.og-side--left').boundingBox()
    expect(sidebarBox).not.toBeNull()
    for (const sectionName of ['local', 'remote', 'pull requests', 'stash', 'tags', 'submodules', 'worktrees']) {
      const headerBox = await page.locator(`[data-section="${sectionName}"] > header`).boundingBox()
      expect(headerBox, `header box for ${sectionName}`).not.toBeNull()
      expect(headerBox!.y).toBeGreaterThanOrEqual(sidebarBox!.y - 1)
      expect(headerBox!.y + headerBox!.height).toBeLessThanOrEqual(sidebarBox!.y + sidebarBox!.height + 1)
    }

    // Expand the compacted folder: leaf displays only its short leaf segment.
    await depFolder.click()
    await expect.poll(() => depFolder.getAttribute('aria-expanded')).toBe('true')
    const pkgRow = local.locator('[data-branch="dependabot/npm_and_yarn/pkg-01"]')
    await pkgRow.waitFor()
    expect(await pkgRow.innerText()).toContain('pkg-01')

    // Local section scrolls independently when expanded past its allocated pane height.
    await expect
      .poll(() => local.locator('.og-side__items').evaluate((el) => el.scrollHeight > el.clientHeight))
      .toBe(true)

    // Persists folder expansion across app restarts.
    await app!.close()
    app = null
    const again = await open(fixture, profile)
    const depFolderAgain = again.page.locator('[data-section="local"] [data-branch-folder="dependabot/npm_and_yarn"]')
    await depFolderAgain.waitFor()
    expect(await depFolderAgain.getAttribute('aria-expanded')).toBe('true')
    await again.page.locator('[data-branch="dependabot/npm_and_yarn/pkg-01"]').waitFor()
  })

  test('hides and solos an entire branch folder from the commit graph', async () => {
    const { fixture, shas, profile } = await overloadedRepo()
    const { page } = await open(fixture, profile)

    const depCommit = page.locator(`[data-testid="graph-row"][data-sha="${shas.dep}"]`)
    const featureCommit = page.locator(`[data-testid="graph-row"][data-sha="${shas.feature}"]`)
    await depCommit.waitFor()
    await featureCommit.waitFor()

    const depFolder = page.locator('[data-section="local"] [data-branch-folder="dependabot/npm_and_yarn"]')
    await depFolder.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Hide folder in graph', exact: true }).click()

    await depCommit.waitFor({ state: 'detached' })
    await featureCommit.waitFor()

    await depFolder.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Show folder in graph', exact: true }).click()
    await depCommit.waitFor()

    await depFolder.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Solo folder', exact: true }).click()
    await depCommit.waitFor()
    await featureCommit.waitFor({ state: 'detached' })

    // Clearing via the graph notice restores all commits.
    await page.getByTestId('graph-ref-filter').click()
    await featureCommit.waitFor()
  })

  test('maximizes sections, drags splitters, and filters branches with Mod+Alt+F', async () => {
    const { fixture, profile } = await overloadedRepo()
    const { page } = await open(fixture, profile)

    const localToggle = page.locator('[data-section="local"] > header .og-side__toggle')
    const remoteToggle = page.locator('[data-section="remote"] > header .og-side__toggle')
    const prToggle = page.locator('[data-section="pull requests"] > header .og-side__toggle')

    expect(await remoteToggle.getAttribute('aria-expanded')).toBe('true')
    expect(await prToggle.getAttribute('aria-expanded')).toBe('false')
    await localToggle.dblclick()
    await expect.poll(() => localToggle.getAttribute('aria-expanded')).toBe('true')
    await expect.poll(() => remoteToggle.getAttribute('aria-expanded')).toBe('false')
    await expect.poll(() => prToggle.getAttribute('aria-expanded')).toBe('false')

    await localToggle.dblclick()
    await expect.poll(() => remoteToggle.getAttribute('aria-expanded')).toBe('true')
    await expect.poll(() => prToggle.getAttribute('aria-expanded')).toBe('false')

    // Expand branch folders so Local overflows its balanced share and the splitter can redistribute space.
    const depFolder = page.locator('[data-section="local"] [data-branch-folder="dependabot/npm_and_yarn"]')
    const featureFolder = page.locator('[data-section="local"] [data-branch-folder="feature"]')
    await depFolder.click()
    await featureFolder.click()
    await expect.poll(() => depFolder.getAttribute('aria-expanded')).toBe('true')
    await expect.poll(() => featureFolder.getAttribute('aria-expanded')).toBe('true')

    // Drag the splitter between Local and Remote to resize both bodies.
    const splitter = page.getByTestId('section-splitter-local-remote')
    const localBody = page.locator('[data-section="local"] .og-side__items')
    const remoteBody = page.locator('[data-section="remote"] .og-side__items')
    await expect.poll(() => localBody.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
    await expect.poll(async () => (await remoteBody.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(160)
    const beforeLocal = (await localBody.boundingBox())!.height
    const beforeRemote = (await remoteBody.boundingBox())!.height
    const splitterBox = (await splitter.boundingBox())!
    const sx = splitterBox.x + splitterBox.width / 2
    const sy = splitterBox.y + splitterBox.height / 2

    await page.mouse.move(sx, sy)
    await page.mouse.down()
    await page.mouse.move(sx, sy + 50, { steps: 5 })
    await page.mouse.up()

    await waitFor(async () => (await localBody.boundingBox())!.height, (h) => h >= beforeLocal + 35, 'local section to grow')
    const afterRemote = (await remoteBody.boundingBox())!.height
    expect(afterRemote).toBeLessThan(beforeRemote - 35)

    // Double-clicking the splitter resets custom heights, then collapse the folders back for the filter test.
    await splitter.dblclick()
    await depFolder.click()
    await featureFolder.click()
    await expect.poll(() => depFolder.getAttribute('aria-expanded')).toBe('false')
    await expect.poll(() => featureFolder.getAttribute('aria-expanded')).toBe('false')

    // Mod+Alt+F focuses the left filter, auto-expands matching local and remote folders, and clears on Escape.
    await page.locator('body').click({ position: { x: 1, y: 1 } })
    await page.keyboard.press('ControlOrMeta+Alt+f')
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('left-filter')

    const filterInput = page.getByTestId('left-filter')
    await filterInput.fill('pkg-01')
    await page.locator('[data-section="local"] [data-branch="dependabot/npm_and_yarn/pkg-01"]').waitFor()
    await page.locator('[data-section="remote"] [data-branch="origin/dependabot/npm_and_yarn/r-pkg-01"]').waitFor()

    await page.keyboard.press('Escape')
    await expect.poll(() => filterInput.inputValue()).toBe('')
    expect(await page.locator('[data-section="local"] [data-branch="dependabot/npm_and_yarn/pkg-01"]').count()).toBe(0)

    // Filtering with a remote prefix matches remote branches specifically.
    await filterInput.fill('origin/dependabot/npm_and_yarn/r-pkg-01')
    await page.locator('[data-section="remote"] [data-branch="origin/dependabot/npm_and_yarn/r-pkg-01"]').waitFor()
    expect(await page.locator('[data-section="local"] [data-branch]').count()).toBe(0)
    await page.getByRole('button', { name: 'Clear filter', exact: true }).click()
    await expect.poll(() => filterInput.inputValue()).toBe('')
  })

  test('persists section, remote group, and branch folder collapse states across views, worktrees, and restarts', async () => {
    const { fixture, profile } = await overloadedRepo()
    const wtDir = path.join(fixture.root, 'repo.worktrees', 'wt-collapse')
    await fs.mkdir(path.dirname(wtDir), { recursive: true })
    fixture.git(['worktree', 'add', '-q', '-b', 'wt-collapse', wtDir, 'main'])
    await fixture.write('README.md', '# overload demo\ndirty\n')

    const realMain = await fs.realpath(fixture.dir)
    const realWt = await fs.realpath(wtDir)

    const first = await open(fixture, profile)
    const { page } = first

    const prToggle = page.locator('[data-section="pull requests"] > header .og-side__toggle')
    const remoteToggle = page.locator('[data-section="remote"] > header .og-side__toggle')
    const stashToggle = page.locator('[data-section="stash"] > header .og-side__toggle')
    const originHeader = page.locator('.og-remote__header', { hasText: 'origin' })
    const depFolder = page.locator('[data-section="local"] [data-branch-folder="dependabot/npm_and_yarn"]')

    await prToggle.waitFor()
    await originHeader.waitFor()
    await depFolder.waitFor()

    expect(await prToggle.getAttribute('aria-expanded')).toBe('false')
    expect(await stashToggle.getAttribute('aria-expanded')).toBe('false')
    expect(await originHeader.getAttribute('aria-expanded')).toBe('true')
    expect(await depFolder.getAttribute('aria-expanded')).toBe('false')

    // 1. Expand Pull requests and Worktrees, collapse the origin remote group, and expand a branch folder.
    await prToggle.click()
    await ensureSectionOpen(page, 'worktrees')
    await originHeader.click()
    await depFolder.click()

    await expect.poll(() => prToggle.getAttribute('aria-expanded')).toBe('true')
    await expect.poll(() => stashToggle.getAttribute('aria-expanded')).toBe('false')
    await expect.poll(() => originHeader.getAttribute('aria-expanded')).toBe('false')
    await expect.poll(() => depFolder.getAttribute('aria-expanded')).toBe('true')

    // 2. Switching List -> Agents -> List preserves all collapse/expand states.
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    await page.getByRole('radio', { name: 'List' }).click()
    await prToggle.waitFor()

    expect(await prToggle.getAttribute('aria-expanded')).toBe('true')
    expect(await stashToggle.getAttribute('aria-expanded')).toBe('false')
    await expect.poll(() => originHeader.getAttribute('aria-expanded')).toBe('false')
    expect(await depFolder.getAttribute('aria-expanded')).toBe('true')

    // 3. Opening a diff (which folds LeftPanel into LeftRail) and closing it preserves states.
    await page.getByTestId('graph-wip').click()
    await page.locator('[data-testid="unstaged-files"] [data-file="README.md"]').click()
    await page.getByTestId('diff-view').waitFor()
    await page.getByTestId('left-rail').waitFor()
    await page.keyboard.press('Escape')
    await page.getByTestId('diff-view').waitFor({ state: 'detached' })
    await prToggle.waitFor()

    expect(await prToggle.getAttribute('aria-expanded')).toBe('true')
    expect(await stashToggle.getAttribute('aria-expanded')).toBe('false')
    expect(await originHeader.getAttribute('aria-expanded')).toBe('false')
    expect(await depFolder.getAttribute('aria-expanded')).toBe('true')

    // 4. Switching to Launchpad tab and back preserves states.
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.locator(`[data-tab-id="repo:${realMain}"]`).click()
    await prToggle.waitFor()

    expect(await prToggle.getAttribute('aria-expanded')).toBe('true')
    expect(await stashToggle.getAttribute('aria-expanded')).toBe('false')
    expect(await originHeader.getAttribute('aria-expanded')).toBe('false')
    expect(await depFolder.getAttribute('aria-expanded')).toBe('true')

    // 5. Switching to the linked worktree remembers all collapse/expand states.
    await page.locator(`[data-section="worktrees"] [data-worktree="${realWt}"]`).click()
    await page.locator(`[data-tab-id="repo:${realWt}"][aria-selected="true"]`).waitFor()
    await prToggle.waitFor()

    expect(await prToggle.getAttribute('aria-expanded')).toBe('true')
    expect(await stashToggle.getAttribute('aria-expanded')).toBe('false')
    expect(await originHeader.getAttribute('aria-expanded')).toBe('false')
    expect(await depFolder.getAttribute('aria-expanded')).toBe('true')

    // 6. Changing collapse states in the linked worktree syncs back to the main worktree.
    await prToggle.click()
    await remoteToggle.click()
    await expect.poll(() => prToggle.getAttribute('aria-expanded')).toBe('false')
    await expect.poll(() => remoteToggle.getAttribute('aria-expanded')).toBe('false')

    await page.locator(`[data-section="worktrees"] [data-worktree="${realMain}"]`).click()
    await page.locator(`[data-tab-id="repo:${realMain}"][aria-selected="true"]`).waitFor()
    await prToggle.waitFor()

    expect(await prToggle.getAttribute('aria-expanded')).toBe('false')
    expect(await remoteToggle.getAttribute('aria-expanded')).toBe('false')
    expect(await stashToggle.getAttribute('aria-expanded')).toBe('false')
    expect(await depFolder.getAttribute('aria-expanded')).toBe('true')

    // 7. Restarting the app preserves section, remote group, and branch folder states.
    await first.close()
    app = null
    const again = await open(fixture, profile)
    const page2 = again.page
    const prToggle2 = page2.locator('[data-section="pull requests"] > header .og-side__toggle')
    const remoteToggle2 = page2.locator('[data-section="remote"] > header .og-side__toggle')
    const stashToggle2 = page2.locator('[data-section="stash"] > header .og-side__toggle')
    const originHeader2 = page2.locator('.og-remote__header', { hasText: 'origin' })
    const depFolder2 = page2.locator('[data-section="local"] [data-branch-folder="dependabot/npm_and_yarn"]')

    await prToggle2.waitFor()
    expect(await prToggle2.getAttribute('aria-expanded')).toBe('false')
    expect(await remoteToggle2.getAttribute('aria-expanded')).toBe('false')
    expect(await stashToggle2.getAttribute('aria-expanded')).toBe('false')
    expect(await depFolder2.getAttribute('aria-expanded')).toBe('true')

    await remoteToggle2.click()
    await originHeader2.waitFor()
    expect(await originHeader2.getAttribute('aria-expanded')).toBe('false')
  })
})
