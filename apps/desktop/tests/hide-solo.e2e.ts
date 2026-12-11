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

interface History {
  base: string
  feature: string
  release: string
}

/**
 * `main` with a tag, a `feature` branch with a commit of its own, a `release` branch with one too,
 * a remote holding all three and a branch of its own, and a stash. The profile is the app's own
 * folder of settings, kept between launches so that what it keeps can be checked.
 */
async function history(): Promise<{ fixture: Fixture; shas: History; profile: string }> {
  const shas: History = { base: '', feature: '', release: '' }
  const fixture = await createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    shas.base = f.commit('Base', '2026-11-01T10:00:00Z')
    f.git(['tag', 'v1'])
    f.git(['checkout', '-q', '-b', 'feature'])
    await f.write('feature.txt', 'feature\n')
    shas.feature = f.commit('Feature work', '2026-11-01T11:00:00Z')
    f.git(['checkout', '-q', '-b', 'release', 'main'])
    await f.write('release.txt', 'release\n')
    shas.release = f.commit('Release prep', '2026-11-01T12:00:00Z')
    f.git(['checkout', '-q', 'main'])
    const origin = f.path('origin.git')
    await fs.mkdir(origin)
    f.gitIn(origin, ['init', '-q', '--bare', '-b', 'main'])
    f.git(['remote', 'add', 'origin', origin])
    f.git(['push', '-q', 'origin', 'main', 'feature', 'release', 'v1'])
    f.git(['push', '-q', 'origin', 'main:refs/heads/only-there'])
    await f.write('README.md', '# demo\nwork in progress\n')
    f.git(['stash', '-q'])
  })
  const profile = fixture.path('profile')
  await fs.mkdir(profile, { recursive: true })
  return { fixture, shas, profile }
}

async function open(fixture: Fixture, profile: string): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir, userDataDir: profile })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.locator('[data-testid="graph-row"]').first().waitFor()
  return app
}

/** A commit's row in the graph. */
const commitRow = (page: LaunchedApp['page'], sha: string) => page.locator(`[data-testid="graph-row"][data-sha="${sha}"]`)
const stashRow = (page: LaunchedApp['page'], index: number) => page.locator(`[data-testid="graph-row"][data-graph-stash="${index}"]`)
/** A ref's label in the graph, or the local branch's label it shares. It may be folded into the "+N" of its row, so it is checked for being there, not for being seen. */
const label = (page: LaunchedApp['page'], name: string) => page.locator(`[data-ref-name="${name}"], [data-ref-remotes~="${name}"]`)
const branch = (page: LaunchedApp['page'], name: string) => page.locator(`[data-branch="${name}"]`)
const header = (page: LaunchedApp['page'], section: string) => page.locator(`[data-section="${section}"] > header`)
const notice = (page: LaunchedApp['page']) => page.getByTestId('graph-ref-filter')

/** Choose an item from the context menu of whatever `target` is. */
async function choose(page: LaunchedApp['page'], target: ReturnType<LaunchedApp['page']['locator']>, item: string): Promise<void> {
  await target.click({ button: 'right' })
  await page.getByRole('menuitem', { name: item, exact: true }).click()
}

describe('hide and solo', () => {
  test('hides a branch from the graph without touching the repository, and shows it again', async () => {
    const { fixture, shas, profile } = await history()
    const { page } = await open(fixture, profile)
    await commitRow(page, shas.release).waitFor()
    await commitRow(page, shas.feature).waitFor()
    await label(page, 'v1').waitFor({ state: 'attached' })
    await label(page, 'origin/only-there').waitFor({ state: 'attached' })
    expect(await notice(page).count()).toBe(0)

    // From the branch's menu: its label leaves the graph.
    await choose(page, branch(page, 'feature'), 'Hide')
    await label(page, 'feature').waitFor({ state: 'detached' })
    // Its commit stays, as the remote's copy of the branch reaches it. So does the history the branches share.
    await commitRow(page, shas.feature).waitFor()
    await commitRow(page, shas.base).waitFor()
    await commitRow(page, shas.release).waitFor()
    await label(page, 'origin/feature').waitFor({ state: 'attached' })
    // The branch is still listed, marked as hidden, and still in the repository.
    expect(fixture.git(['branch', '--list', 'feature']).trim()).toBe('feature')
    await branch(page, 'feature').locator('[data-visibility="hidden"]').waitFor()
    await notice(page).filter({ hasText: 'Some refs hidden' }).waitFor()

    // The mark shows it again.
    await branch(page, 'feature').getByRole('button', { name: 'Show in graph' }).click()
    await label(page, 'feature').waitFor({ state: 'attached' })
    await notice(page).waitFor({ state: 'detached' })

    // The mark hides it again; with the remote hidden as a whole, no ref reaches its commit, and it leaves.
    await branch(page, 'feature').hover()
    await branch(page, 'feature').getByRole('button', { name: 'Hide', exact: true }).click()
    await label(page, 'feature').waitFor({ state: 'detached' })
    const origin = page.locator('.og-remote__header', { hasText: 'origin' })
    await origin.hover()
    await origin.getByRole('button', { name: 'Hide', exact: true }).click()
    await commitRow(page, shas.feature).waitFor({ state: 'detached' })
    await commitRow(page, shas.base).waitFor()
    await commitRow(page, shas.release).waitFor()

    // The section headers' menus show them again.
    await choose(page, header(page, 'local'), 'Show all branches')
    await choose(page, header(page, 'remote'), 'Show all remotes')
    await commitRow(page, shas.feature).waitFor()
    await label(page, 'feature').waitFor({ state: 'attached' })
    expect(await notice(page).count()).toBe(0)
  })

  test('solos a branch, so that the graph shows it alone, until everything is shown again', async () => {
    const { fixture, shas, profile } = await history()
    const { page, screenshot } = await open(fixture, profile)
    await commitRow(page, shas.release).waitFor()

    await choose(page, branch(page, 'feature'), 'Solo')
    // Its history, and nothing beside it: not the other branches, nor their labels, nor the stash.
    await commitRow(page, shas.release).waitFor({ state: 'detached' })
    await commitRow(page, shas.feature).waitFor()
    await commitRow(page, shas.base).waitFor()
    for (const name of ['main', 'release', 'v1', 'origin/feature']) await label(page, name).waitFor({ state: 'detached' })
    await stashRow(page, 0).waitFor({ state: 'detached' })
    await label(page, 'feature').waitFor({ state: 'attached' })
    await notice(page).filter({ hasText: 'Solo mode' }).waitFor()
    // The others are still listed, with a mark that solos them; the soloed one with a mark that un-solos it.
    await branch(page, 'feature').locator('[data-visibility="solo"]').waitFor()
    await branch(page, 'main').locator('[data-visibility="other"]').waitFor()
    expect(fixture.git(['branch', '--list']).trim().split('\n')).toHaveLength(3)
    await screenshot('solo-mode')

    // A second branch soloed from its mark, then taken out again from its menu.
    await branch(page, 'main').getByRole('button', { name: 'Solo', exact: true }).click()
    await label(page, 'main').waitFor({ state: 'attached' })
    await choose(page, branch(page, 'main'), 'Un-solo')
    await label(page, 'main').waitFor({ state: 'detached' })
    await commitRow(page, shas.feature).waitFor()

    // The notice in the graph shows everything again.
    await notice(page).click()
    await commitRow(page, shas.release).waitFor()
    await label(page, 'main').waitFor({ state: 'attached' })
    await stashRow(page, 0).waitFor({ state: 'attached' })
    await notice(page).waitFor({ state: 'detached' })
  })

  test('hides all tags and a whole remote from the section headers, keeps that for the repository, and forgets a branch that is deleted', async () => {
    const { fixture, shas, profile } = await history()
    const { page } = await open(fixture, profile)
    await commitRow(page, shas.release).waitFor()

    await choose(page, header(page, 'tags'), 'Hide all tags')
    await label(page, 'v1').waitFor({ state: 'detached' })
    // The remote as a whole, from the mark on its header.
    const origin = page.locator('.og-remote__header', { hasText: 'origin' })
    await origin.hover()
    await origin.getByRole('button', { name: 'Hide', exact: true }).click()
    for (const name of ['origin/main', 'origin/feature', 'origin/release', 'origin/only-there']) await label(page, name).waitFor({ state: 'detached' })
    // The commits stay: the local branches reach them.
    await commitRow(page, shas.release).waitFor()
    await commitRow(page, shas.feature).waitFor()

    // Hidden by name: a branch deleted outside the app is no longer anything to hide.
    await choose(page, branch(page, 'release'), 'Hide')
    await commitRow(page, shas.release).waitFor({ state: 'detached' })
    fixture.git(['branch', '-D', 'release'])
    await branch(page, 'release').waitFor({ state: 'detached' })
    await waitFor(
      () => page.evaluate(() => JSON.stringify(Object.entries(localStorage).filter(([key]) => key.startsWith('opengit.ref-visibility:')))),
      (stored) => !stored.includes('refs/heads/release'),
      'the rule for the deleted branch to be dropped',
    )

    // Kept for the repository: closed and opened again, the tags and the remote are still hidden.
    await (app as LaunchedApp).close()
    app = null
    const again = await open(fixture, profile)
    const page2 = again.page
    await commitRow(page2, shas.feature).waitFor()
    await label(page2, 'v1').waitFor({ state: 'detached' })
    await label(page2, 'origin/feature').waitFor({ state: 'detached' })
    // A branch with nothing done to it carries no mark in view.
    await branch(page2, 'feature').locator('[data-visibility="shown"]').waitFor({ state: 'attached' })

    // And shown again from the headers' menus.
    await choose(page2, header(page2, 'remote'), 'Show all remotes')
    await label(page2, 'origin/feature').waitFor({ state: 'attached' })
    await choose(page2, header(page2, 'tags'), 'Show all tags')
    await label(page2, 'v1').waitFor({ state: 'attached' })
    await notice(page2).waitFor({ state: 'detached' })
  })

  test('toggles Auto mode to focus on the current branch, its upstream, and its base branch, and follows checkout', async () => {
    const { fixture, shas, profile } = await history()
    fixture.git(['branch', '--set-upstream-to=origin/main', 'main'])
    fixture.git(['branch', '--set-upstream-to=origin/feature', 'feature'])
    fixture.git(['checkout', '-q', 'feature'])

    const first = await open(fixture, profile)
    const { page } = first
    const autoToggle = page.getByTestId('graph-auto-toggle')
    expect(await autoToggle.getAttribute('aria-pressed')).toBe('false')
    await commitRow(page, shas.release).waitFor()
    await commitRow(page, shas.feature).waitFor()

    // Toggle Auto mode on: shows feature, origin/feature, and base main and origin/main; hides release, tags, stashes, and unrelated remote branches.
    await autoToggle.click()
    await waitFor(() => autoToggle.getAttribute('aria-pressed'), (value) => value === 'true', 'Auto mode to turn on')
    await commitRow(page, shas.feature).waitFor()
    await commitRow(page, shas.base).waitFor()
    await commitRow(page, shas.release).waitFor({ state: 'detached' })
    await label(page, 'feature').waitFor({ state: 'attached' })
    await label(page, 'main').waitFor({ state: 'attached' })
    await label(page, 'origin/main').waitFor({ state: 'attached' })
    for (const name of ['release', 'v1', 'origin/only-there']) await label(page, name).waitFor({ state: 'detached' })
    await stashRow(page, 0).waitFor({ state: 'detached' })

    // Checking out another branch dynamically updates Auto mode to focus on the new branch.
    await branch(page, 'release').dblclick()
    await commitRow(page, shas.release).waitFor()
    await commitRow(page, shas.feature).waitFor({ state: 'detached' })
    await label(page, 'release').waitFor({ state: 'attached' })

    // Persists Auto mode across app restarts.
    await (app as LaunchedApp).close()
    app = null
    const again = await open(fixture, profile)
    const page2 = again.page
    const autoToggle2 = page2.getByTestId('graph-auto-toggle')
    expect(await autoToggle2.getAttribute('aria-pressed')).toBe('true')
    await commitRow(page2, shas.release).waitFor()
    await commitRow(page2, shas.feature).waitFor({ state: 'detached' })

    // Toggle Auto mode off: restores the full graph.
    await autoToggle2.click()
    await waitFor(() => autoToggle2.getAttribute('aria-pressed'), (value) => value === 'false', 'Auto mode to turn off')
    await commitRow(page2, shas.feature).waitFor()
    await commitRow(page2, shas.release).waitFor()
    await label(page2, 'v1').waitFor({ state: 'attached' })
    await stashRow(page2, 0).waitFor({ state: 'attached' })
  })

  test('keeps pinned branches in Auto mode and across branches and worktrees of the same repository', async () => {
    const { fixture, shas, profile } = await history()
    fixture.git(['branch', '--set-upstream-to=origin/main', 'main'])
    fixture.git(['branch', '--set-upstream-to=origin/feature', 'feature'])
    fixture.git(['checkout', '-q', 'feature'])

    const wtDir = path.join(fixture.root, 'repo.worktrees', 'wt-feature')
    await fs.mkdir(path.dirname(wtDir), { recursive: true })
    fixture.git(['worktree', 'add', '-q', '-b', 'wt-branch', wtDir, 'main'])

    const first = await open(fixture, profile)
    const { page } = first
    const autoToggle = page.getByTestId('graph-auto-toggle')
    await autoToggle.click()
    await waitFor(() => autoToggle.getAttribute('aria-pressed'), (value) => value === 'true', 'Auto mode to turn on')
    await commitRow(page, shas.release).waitFor({ state: 'detached' })

    // Pinning `release` while Auto mode is active immediately includes it in the graph.
    await choose(page, branch(page, 'release'), 'Pin to Left')
    await commitRow(page, shas.release).waitFor()
    await label(page, 'release').waitFor({ state: 'attached' })
    await branch(page, 'release').locator('[data-pinned="true"]').waitFor({ state: 'attached' })

    // Switching to another branch keeps `release` pinned and visible in Auto mode.
    await branch(page, 'main').dblclick()
    await commitRow(page, shas.release).waitFor()
    await label(page, 'release').waitFor({ state: 'attached' })
    await branch(page, 'release').locator('[data-pinned="true"]').waitFor({ state: 'attached' })

    // Opening a linked worktree of the same repository preserves the pinned branch and Auto mode inclusion.
    await (app as LaunchedApp).close()
    app = null
    app = await launchApp({ openPath: wtDir, userDataDir: profile })
    await app.page.getByTestId('repo-view').waitFor()
    await app.page.locator('[data-testid="graph-row"]').first().waitFor()

    const wtAutoToggle = app.page.getByTestId('graph-auto-toggle')
    await waitFor(() => wtAutoToggle.getAttribute('aria-pressed'), (value) => value === 'true', 'Auto mode on worktree')
    await commitRow(app.page, shas.release).waitFor()
    await label(app.page, 'release').waitFor({ state: 'attached' })
    await branch(app.page, 'release').locator('[data-pinned="true"]').waitFor({ state: 'attached' })

    // Unpinning `release` removes it from Auto mode when it isn't the active/base branch.
    await branch(app.page, 'release').locator('[data-pinned="true"]').click({ force: true })
    await branch(app.page, 'release').locator('[data-pinned="true"]').waitFor({ state: 'detached' })
    await commitRow(app.page, shas.release).waitFor({ state: 'detached' })
  })

  test('remembers Auto branch filter toggle on and off across worktrees of the same repository and restarts', async () => {
    const { fixture, shas, profile } = await history()
    const wtDir = path.join(fixture.root, 'repo.worktrees', 'wt-auto')
    await fs.mkdir(path.dirname(wtDir), { recursive: true })
    fixture.git(['worktree', 'add', '-q', '-b', 'wt-auto', wtDir, 'feature'])
    const realMain = await fs.realpath(fixture.dir)
    const realWt = await fs.realpath(wtDir)

    const first = await open(fixture, profile)
    const { page } = first
    const autoToggle = page.getByTestId('graph-auto-toggle')
    expect(await autoToggle.getAttribute('aria-pressed')).toBe('false')
    await commitRow(page, shas.release).waitFor()

    // 1. Turning Auto ON in main worktree and switching to linked worktree keeps Auto ON and filters to wt-auto.
    await autoToggle.click()
    await waitFor(() => autoToggle.getAttribute('aria-pressed'), (value) => value === 'true', 'Auto mode to turn on')
    await commitRow(page, shas.release).waitFor({ state: 'detached' })

    await ensureSectionOpen(page, 'worktrees')
    const worktreesSection = page.locator('[data-section="worktrees"]')
    await worktreesSection.locator(`[data-worktree="${realWt}"]`).click()
    await page.locator(`[data-tab-id="repo:${realWt}"][aria-selected="true"]`).waitFor()
    await waitFor(() => autoToggle.getAttribute('aria-pressed'), (value) => value === 'true', 'Auto mode preserved on linked worktree')
    await commitRow(page, shas.feature).waitFor()
    await commitRow(page, shas.release).waitFor({ state: 'detached' })
    await label(page, 'wt-auto').waitFor({ state: 'attached' })

    // 2. Turning Auto OFF in the linked worktree and switching back to cached main worktree keeps Auto OFF and shows all branches.
    await autoToggle.click()
    await waitFor(() => autoToggle.getAttribute('aria-pressed'), (value) => value === 'false', 'Auto mode to turn off on linked worktree')
    await commitRow(page, shas.release).waitFor()

    await worktreesSection.locator(`[data-worktree="${realMain}"]`).click()
    await page.locator(`[data-tab-id="repo:${realMain}"][aria-selected="true"]`).waitFor()
    await waitFor(() => autoToggle.getAttribute('aria-pressed'), (value) => value === 'false', 'Auto mode synced OFF on main worktree')
    await commitRow(page, shas.release).waitFor()
    await commitRow(page, shas.feature).waitFor()

    // 3. Restarting on the main worktree (and switching to the linked worktree) remembers Auto OFF.
    await first.close()
    app = null
    const restartedOff = await open(fixture, profile)
    const page2 = restartedOff.page
    const autoToggle2 = page2.getByTestId('graph-auto-toggle')
    expect(await autoToggle2.getAttribute('aria-pressed')).toBe('false')
    await commitRow(page2, shas.release).waitFor()

    await ensureSectionOpen(page2, 'worktrees')
    await page2.locator(`[data-section="worktrees"] [data-worktree="${realWt}"]`).click()
    await page2.locator(`[data-tab-id="repo:${realWt}"][aria-selected="true"]`).waitFor()
    expect(await autoToggle2.getAttribute('aria-pressed')).toBe('false')
    await commitRow(page2, shas.release).waitFor()

    // 4. Turning Auto ON in the linked worktree, restarting, and opening the main worktree remembers Auto ON.
    await autoToggle2.click()
    await waitFor(() => autoToggle2.getAttribute('aria-pressed'), (value) => value === 'true', 'Auto mode to turn on in linked worktree')
    await commitRow(page2, shas.release).waitFor({ state: 'detached' })

    await restartedOff.close()
    app = null
    const restartedOn = await open(fixture, profile)
    const page3 = restartedOn.page
    const autoToggle3 = page3.getByTestId('graph-auto-toggle')
    expect(await autoToggle3.getAttribute('aria-pressed')).toBe('true')
    await commitRow(page3, shas.base).waitFor()
    await commitRow(page3, shas.release).waitFor({ state: 'detached' })
    await label(page3, 'main').waitFor({ state: 'attached' })
  })
})
