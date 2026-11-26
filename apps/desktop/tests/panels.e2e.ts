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
})
