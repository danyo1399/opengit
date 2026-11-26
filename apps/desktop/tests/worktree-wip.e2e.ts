import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

describe('worktree WIP rows in the graph', () => {
  test('a linked worktree with changes has a WIP row of its own, until the setting turns them off', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await f.write('app.txt', 'one\n')
      f.commit('Second', '2026-11-02T10:00:00Z')
    })
    // A worktree beside the repository, as an agent session makes one, with a change of its own.
    const worktree = fixture.path('repo.worktrees/main-1')
    fixture.git(['worktree', 'add', '-b', 'main-1', worktree])
    await fs.writeFile(path.join(worktree, 'app.txt'), 'two\n')
    await fs.writeFile(path.join(worktree, 'new.txt'), 'new\n')

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const row = page.getByTestId('graph-worktree-wip')
    await row.waitFor()
    expect(await row.count()).toBe(1)
    expect(await row.textContent()).toContain('main-1')
    expect(await row.textContent()).toContain('2 changed')
    // The main checkout has no changes, so it has no WIP row: the worktree's is the only one.
    expect(await page.getByTestId('graph-wip').count()).toBe(0)
    await app.screenshot('worktree-wip')

    // Turned off in the preferences, the rows go.
    const settings = await page.evaluate(() => window.opengit.invoke('app.updateSettings', [{ agents: { showWorktreeWip: false } }]))
    expect(settings.ok).toBe(true)
    await waitFor(() => row.count(), (count) => count === 0, 'the worktree WIP row to go once the setting is off')

    await page.evaluate(() => window.opengit.invoke('app.updateSettings', [{ agents: { showWorktreeWip: true } }]))
    await row.waitFor()
    // A worktree with nothing changed and no agent at work has no row.
    fixture.git(['-C', worktree, 'add', '-A'])
    fixture.git(['-C', worktree, 'commit', '-m', 'Work in the worktree'])
    await waitFor(() => row.count(), (count) => count === 0, 'the row to go once the worktree is clean', 15_000)
  })
})
