import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, type LaunchedApp } from './harness'

/** Two commits on main, then an uncommitted edit, so the graph has a WIP row above them. */
async function editedFixture(): Promise<Fixture> {
  return createFixture(async (fixture) => {
    await fixture.write('a.txt', 'one\n')
    fixture.commit('First', '2026-11-01T10:00:00Z')
    await fixture.write('a.txt', 'two\n')
    fixture.commit('Second', '2026-11-02T10:00:00Z')
    await fixture.write('a.txt', 'three\n')
    await fixture.write('b.txt', 'new\n')
  })
}

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

async function open(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-wip').waitFor()
  return app
}

describe('the side panels', () => {
  test('the right panel is closed until a row is clicked, and clicking the row again closes it', async () => {
    const fixture = await editedFixture()
    const { page, screenshot } = await open(fixture)
    const changes = page.getByTestId('commit-panel')
    const commitTitle = page.getByTestId('commit-title')
    const row = (summary: string) => page.getByTestId('graph-row').filter({ hasText: summary })

    // Nothing is open at first: the graph has the room.
    expect(await changes.count()).toBe(0)
    expect(await commitTitle.count()).toBe(0)
    // The WIP row counts the changed files by kind.
    expect(await page.getByTestId('wip-changes').locator('[aria-label="1 modified"]').count()).toBe(1)
    expect(await page.getByTestId('wip-changes').locator('[aria-label="1 added"]').count()).toBe(1)
    await screenshot('panels-closed')

    // A commit opens its details; clicking it again closes them and clears the selection.
    await row('Second').click()
    await commitTitle.waitFor()
    expect(await row('Second').getAttribute('aria-selected')).toBe('true')
    await row('Second').click()
    await commitTitle.waitFor({ state: 'detached' })
    expect(await row('Second').getAttribute('aria-selected')).toBe('false')

    // Another commit while one is open moves the panel along, rather than closing it.
    await row('Second').click()
    await commitTitle.waitFor()
    await row('First').click()
    await expect.poll(() => commitTitle.innerText()).toContain('Commit')
    expect(await row('First').getAttribute('aria-selected')).toBe('true')

    // The WIP row opens the staged and unstaged files, and closes them again.
    await page.getByTestId('graph-wip').click()
    await changes.waitFor()
    expect(await page.getByTestId('graph-wip').getAttribute('aria-selected')).toBe('true')
    expect(await row('First').getAttribute('aria-selected')).toBe('false')
    await screenshot('panels-changes')
    await page.getByTestId('graph-wip').click()
    await changes.waitFor({ state: 'detached' })

    // Escape on the graph closes the panel too, and so does its close button.
    await row('First').click()
    await commitTitle.waitFor()
    await page.getByTestId('commit-graph').focus()
    await page.keyboard.press('Escape')
    await commitTitle.waitFor({ state: 'detached' })
    await row('First').click()
    await page.getByTestId('close-commit').click()
    await commitTitle.waitFor({ state: 'detached' })

    // The changes panel has its own close button too.
    await page.getByTestId('graph-wip').click()
    await changes.waitFor()
    await page.getByTestId('close-changes').click()
    await changes.waitFor({ state: 'detached' })
  })

  test('closes a stale working-tree diff after committing and lets the clean changes panel be closed', async () => {
    const fixture = await editedFixture()
    const { page } = await open(fixture)
    const changes = page.getByTestId('commit-panel')
    const left = page.locator('.og-side--left')
    const rail = page.getByTestId('left-rail')

    // Open the changes panel, stage only a.txt, and open the unstaged diff of b.txt.
    await page.getByTestId('graph-wip').click()
    await changes.waitFor()
    const unstagedA = page.locator('[data-testid="unstaged-files"] [data-file="a.txt"]')
    await unstagedA.hover()
    await unstagedA.getByRole('button', { name: 'Stage file' }).click()
    await page.locator('[data-testid="staged-files"] [data-file="a.txt"]').waitFor()

    const unstagedB = page.locator('[data-testid="unstaged-files"] [data-file="b.txt"]')
    await unstagedB.click()
    await page.getByTestId('diff-view').waitFor()
    await rail.waitFor()

    // Committing a.txt leaves b.txt's unstaged diff open since b.txt still has changes.
    await page.getByTestId('commit-summary').fill('Commit a')
    await page.getByTestId('commit-button').click()
    await page.getByTestId('staged-files').waitFor({ state: 'detached' })
    expect(fixture.git(['log', '--format=%s', '-1']).trim()).toBe('Commit a')
    expect(await page.getByTestId('diff-view').isVisible()).toBe(true)

    // Stage b.txt and open its staged diff, then commit it.
    await unstagedB.hover()
    await unstagedB.getByRole('button', { name: 'Stage file' }).click()
    const stagedB = page.locator('[data-testid="staged-files"] [data-file="b.txt"]')
    await stagedB.waitFor()
    await stagedB.click()
    await page.getByTestId('diff-unstage-file').waitFor()
    await page.getByTestId('diff-view').waitFor()
    await rail.waitFor()

    await page.getByTestId('commit-summary').fill('Commit b')
    await page.getByTestId('commit-button').click()

    // The stale diff closes back to the graph and left panel, while the changes panel stays open and can be closed.
    await page.getByTestId('diff-view').waitFor({ state: 'detached' })
    await left.waitFor()
    expect(await rail.count()).toBe(0)
    await page.getByTestId('graph-row').filter({ hasText: 'Commit b' }).waitFor()
    await expect.poll(() => changes.innerText()).toContain('Working directory clean')

    await page.getByTestId('close-changes').click()
    await changes.waitFor({ state: 'detached' })
  })

  test('a diff folds the left panel to a strip of icons, which opens it again', async () => {
    const fixture = await editedFixture()
    const { page, screenshot } = await open(fixture)
    const left = page.locator('.og-side--left')
    const rail = page.getByTestId('left-rail')
    expect(await left.isVisible()).toBe(true)
    expect(await rail.count()).toBe(0)

    // A file opened from the working tree's changes shows its diff, with the left panel folded away.
    await page.getByTestId('graph-wip').click()
    await page.locator('[data-testid="unstaged-files"] [data-file="a.txt"]').click()
    await page.getByTestId('diff-view').waitFor()
    await rail.waitFor()
    expect(await left.count()).toBe(0)
    expect(await rail.locator('[data-rail-section="local"]').getAttribute('aria-label')).toBe('Local branches: 1')
    await screenshot('panels-diff-rail')

    // It can be opened while the diff stays, and folded again from its own button.
    await page.getByTestId('expand-left').click()
    await left.waitFor()
    expect(await page.getByTestId('diff-view').isVisible()).toBe(true)
    await page.getByTestId('collapse-left').click()
    await rail.waitFor()

    // Back on the graph, the panel is open again.
    await page.keyboard.press('Escape')
    await page.getByTestId('diff-view').waitFor({ state: 'detached' })
    await left.waitFor()
    expect(await rail.count()).toBe(0)
  })

  test('customizes left side panel sections via context menu, drag-to-reorder, collapse, and heights globally across repos and restarts', async () => {
    const tallSidebarFixture = (): Promise<Fixture> =>
      createFixture(async (fixture) => {
        await fixture.write('a.txt', 'one\n')
        fixture.commit('First', '2026-11-01T10:00:00Z')
        for (let i = 1; i <= 25; i++) {
          const n = String(i).padStart(2, '0')
          fixture.git(['branch', `topic-${n}`])
          fixture.git(['tag', `v1.0.${n}`])
        }
        await fixture.write('a.txt', 'two\n')
      })

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-left-panel-'))
    try {
      const fixture1 = await tallSidebarFixture()
      app = await launchApp({ openPath: fixture1.dir, userDataDir })
      await app.page.getByTestId('repo-view').waitFor()
      await app.page.getByTestId('graph-wip').waitFor()

      const sectionIds = (page: LaunchedApp['page']) =>
        page.locator('.og-side__sections [data-section-id]').evaluateAll((els) => els.map((el) => el.getAttribute('data-section-id')))

      const remoteHeader = app.page.locator('[data-section="remote"] > header')
      const remoteToggle = remoteHeader.locator('.og-side__toggle')
      const prToggle = app.page.locator('[data-section="pull requests"] > header .og-side__toggle')
      await remoteHeader.click({ button: 'right' })

      const menu = app.page.locator('.og-menu')
      await menu.waitFor()
      for (const title of ['Local', 'Remote', 'Pull requests', 'Stash', 'Tags', 'Submodules', 'Worktrees']) {
        const item = menu.getByRole('menuitem', { name: title, exact: true })
        await item.waitFor()
        expect(await item.locator('.og-menu__check').count()).toBe(1)
      }

      // Hide Submodules and Stash via the context menu.
      await menu.getByRole('menuitem', { name: 'Submodules', exact: true }).click()
      await app.page.locator('[data-section="submodules"]').waitFor({ state: 'detached' })

      await remoteHeader.click({ button: 'right' })
      await app.page.getByRole('menuitem', { name: 'Stash', exact: true }).click()
      await app.page.locator('[data-section="stash"]').waitFor({ state: 'detached' })

      // Collapsed LeftRail respects hidden sections.
      await app.page.getByTestId('graph-wip').click()
      await app.page.locator('[data-testid="unstaged-files"] [data-file="a.txt"]').click()
      await app.page.getByTestId('diff-view').waitFor()
      const rail = app.page.getByTestId('left-rail')
      await rail.waitFor()
      expect(await rail.locator('[data-rail-section="stashes"]').count()).toBe(0)
      expect(await rail.locator('[data-rail-section="local"]').count()).toBe(1)
      await app.page.keyboard.press('Escape')
      await app.page.getByTestId('diff-view').waitFor({ state: 'detached' })
      await app.page.getByTestId('graph-wip').click()

      // Collapse Remote and Pull requests.
      await remoteToggle.click()
      await prToggle.click()
      await expect.poll(() => remoteToggle.getAttribute('aria-expanded')).toBe('false')
      await expect.poll(() => prToggle.getAttribute('aria-expanded')).toBe('false')

      // Drag Worktrees header onto the top edge of Remote without toggling Worktrees' collapse state.
      const worktreesHeader = app.page.locator('[data-section="worktrees"] > header')
      const worktreesToggle = worktreesHeader.locator('.og-side__toggle')
      const expandedBefore = await worktreesToggle.getAttribute('aria-expanded')
      const fromBox = (await worktreesHeader.boundingBox())!
      const toBox = (await remoteHeader.boundingBox())!

      await app.page.mouse.move(fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2)
      await app.page.mouse.down()
      await app.page.mouse.move(toBox.x + toBox.width / 2, toBox.y + 4, { steps: 6 })
      await app.page.mouse.up()

      await expect.poll(() => sectionIds(app!.page)).toEqual(['local', 'worktrees', 'remote', 'pull-requests', 'tags'])
      expect(await worktreesToggle.getAttribute('aria-expanded')).toBe(expandedBefore)

      // Drag the splitter between Local and Tags to resize both bodies.
      const splitter = app.page.getByTestId('section-splitter-local-tags')
      const localBody = app.page.locator('[data-section="local"] .og-side__items')
      const tagsBody = app.page.locator('[data-section="tags"] .og-side__items')
      await splitter.waitFor()
      const beforeLocal = (await localBody.boundingBox())!.height
      const splitterBox = (await splitter.boundingBox())!
      const sx = splitterBox.x + splitterBox.width / 2
      const sy = splitterBox.y + splitterBox.height / 2

      await app.page.mouse.move(sx, sy)
      await app.page.mouse.down()
      await app.page.mouse.move(sx, sy + 120, { steps: 6 })
      await app.page.mouse.up()

      await expect.poll(async () => (await localBody.boundingBox())!.height).toBeGreaterThanOrEqual(beforeLocal + 80)
      const localHeight = (await localBody.boundingBox())!.height
      const tagsHeight = (await tagsBody.boundingBox())!.height
      expect(localHeight).toBeGreaterThan(tagsHeight + 120)

      // Relaunch with the same profile on a second fresh repository: visibility, order, collapse states, and heights persist globally.
      await app.close()
      app = null

      const fixture2 = await tallSidebarFixture()
      app = await launchApp({ openPath: fixture2.dir, userDataDir })
      await app.page.getByTestId('repo-view').waitFor()
      await app.page.getByTestId('graph-wip').waitFor()

      await expect.poll(() => sectionIds(app!.page)).toEqual(['local', 'worktrees', 'remote', 'pull-requests', 'tags'])
      expect(await app.page.locator('[data-section="submodules"]').count()).toBe(0)
      expect(await app.page.locator('[data-section="stash"]').count()).toBe(0)
      expect(await app.page.locator('[data-section="remote"] > header .og-side__toggle').getAttribute('aria-expanded')).toBe('false')
      expect(await app.page.locator('[data-section="pull requests"] > header .og-side__toggle').getAttribute('aria-expanded')).toBe('false')

      const localBody2 = app.page.locator('[data-section="local"] .og-side__items')
      const tagsBody2 = app.page.locator('[data-section="tags"] .og-side__items')
      await expect.poll(async () => (await localBody2.boundingBox())!.height).toBeGreaterThan((await tagsBody2.boundingBox())!.height + 120)
      const localHeight2 = (await localBody2.boundingBox())!.height
      expect(Math.abs(localHeight2 - localHeight)).toBeLessThanOrEqual(10)

      // Hide all remaining sections except Local, then verify the last visible section cannot be hidden.
      for (const title of ['Worktrees', 'Remote', 'Pull requests', 'Tags']) {
        await app.page.locator('[data-section="local"] > header').click({ button: 'right' })
        await app.page.getByRole('menuitem', { name: title, exact: true }).click()
      }
      await expect.poll(() => sectionIds(app!.page)).toEqual(['local'])

      await app.page.locator('[data-section="local"] > header').click({ button: 'right' })
      const lastItem = app.page.getByRole('menuitem', { name: 'Local', exact: true })
      expect(await lastItem.getAttribute('aria-disabled')).toBe('true')

      // Reset restores all sections in their default order, open states, and auto-balanced heights.
      await app.page.getByRole('menuitem', { name: 'Reset side panel layout', exact: true }).click()
      await expect.poll(() => sectionIds(app!.page)).toEqual([
        'local',
        'remote',
        'pull-requests',
        'stash',
        'tags',
        'submodules',
        'worktrees',
      ])
      expect(await app.page.locator('[data-section="remote"] > header .og-side__toggle').getAttribute('aria-expanded')).toBe('true')
      expect(await app.page.locator('[data-section="pull requests"] > header .og-side__toggle').getAttribute('aria-expanded')).toBe('true')
      await expect
        .poll(async () => {
          const l = (await localBody2.boundingBox())!.height
          const t = (await tagsBody2.boundingBox())!.height
          return Math.abs(l - t)
        })
        .toBeLessThanOrEqual(10)
    } finally {
      await app?.close()
      app = null
      await fs.rm(userDataDir, { recursive: true, force: true })
    }
  })
})
