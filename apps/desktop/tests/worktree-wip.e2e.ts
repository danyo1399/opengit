import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { ensureSectionOpen, launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

describe('worktree WIP rows in the graph', () => {
  test('places dirty worktrees directly above their base commit, marks them in the sidebar, and opens their changes on click', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await f.write('app.txt', 'one\n')
      f.commit('Base commit for worktrees', '2026-11-02T10:00:00Z')
    })
    const baseSha = fixture.git(['rev-parse', 'HEAD']).trim()
    // Two worktrees branched off the older base commit, each with pending changes.
    const wtOne = fixture.path('repo.worktrees/pending-changes')
    const wtTwo = fixture.path('repo.worktrees/startup-command')
    fixture.git(['worktree', 'add', '-b', 'pending-changes', wtOne, baseSha])
    fixture.git(['worktree', 'add', '-b', 'startup-command', wtTwo, baseSha])
    await fs.writeFile(path.join(wtOne, 'app.txt'), 'two\n')
    await fs.writeFile(path.join(wtOne, 'new.txt'), 'new\n')
    await fs.writeFile(path.join(wtTwo, 'README.md'), '# updated\n')

    // Advance main ahead of the worktrees so their WIP rows sit inline mid-graph above Base commit.
    await fixture.write('later.txt', 'three\n')
    fixture.commit('Newer work on main', '2026-11-03T10:00:00Z')
    await fixture.write('latest.txt', 'four\n')
    fixture.commit('Latest commit on main', '2026-11-04T10:00:00Z')

    const realWtOne = await fs.realpath(wtOne)
    const realWtTwo = await fs.realpath(wtTwo)

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const rows = page.getByTestId('graph-worktree-wip')
    await expect.poll(() => rows.count()).toBe(2)

    const wtOneRow = page.locator(`[data-testid="graph-worktree-wip"][data-worktree="${realWtOne}"]`)
    const wtTwoRow = page.locator(`[data-testid="graph-worktree-wip"][data-worktree="${realWtTwo}"]`)
    expect(await wtOneRow.textContent()).toContain('// WIP')
    expect(await wtOneRow.textContent()).toContain('on pending-changes')
    expect(await wtOneRow.getByLabel('1 modified').count()).toBe(1)
    expect(await wtOneRow.getByLabel('1 added').count()).toBe(1)
    expect(await wtTwoRow.textContent()).toContain('on startup-command')
    expect(await wtTwoRow.getByLabel('1 modified').count()).toBe(1)
    // The main checkout has no changes, so it has no WIP row of its own.
    expect(await page.getByTestId('graph-wip').count()).toBe(0)

    // Both worktree WIP rows sit directly above their base commit, below the newer commits on main.
    const topOf = async (locator: ReturnType<typeof page.locator>) => Number.parseFloat(await locator.evaluate((el) => getComputedStyle(el).top))
    const latestTop = await topOf(page.locator('[data-testid="graph-row"]', { hasText: 'Latest commit on main' }))
    const newerTop = await topOf(page.locator('[data-testid="graph-row"]', { hasText: 'Newer work on main' }))
    const wtOneTop = await topOf(wtOneRow)
    const wtTwoTop = await topOf(wtTwoRow)
    const baseTop = await topOf(page.locator(`[data-testid="graph-row"][data-sha="${baseSha}"]`))
    expect(latestTop).toBeLessThan(newerTop)
    expect(newerTop).toBeLessThan(wtOneTop)
    expect(wtOneTop).toBeLessThan(wtTwoTop)
    expect(wtTwoTop).toBeLessThan(baseTop)
    expect(baseTop - wtTwoTop).toBe(30)

    // Sidebar marks dirty worktrees with a pending-changes dot.
    await ensureSectionOpen(page, 'worktrees')
    const sidebar = page.locator('[data-section="worktrees"]')
    await expect.poll(() => sidebar.locator(`[data-worktree="${realWtOne}"] [data-testid="worktree-dirty"]`).count()).toBe(1)
    await expect.poll(() => sidebar.locator(`[data-worktree="${realWtTwo}"] [data-testid="worktree-dirty"]`).count()).toBe(1)

    // Even in a narrow column, `// WIP` and the change icons must never overlap; only the branch name truncates.
    const wipBox = await wtOneRow.locator('.og-graph-row__wip-box').boundingBox()
    const changesBox = await wtOneRow.getByTestId('wip-changes').boundingBox()
    expect(wipBox).not.toBeNull()
    expect(changesBox).not.toBeNull()
    expect(wipBox!.x + wipBox!.width).toBeLessThanOrEqual(changesBox!.x)

    await app.screenshot('worktree-wip')

    // Clicking a worktree WIP row selects it and reveals "Open Worktree" without opening the tab yet.
    await wtOneRow.click()
    const wtOneTab = page.locator(`[data-tab-id="repo:${realWtOne}"]`)
    expect(await wtOneTab.count()).toBe(0)
    const openButton = wtOneRow.getByTestId('open-worktree')
    await openButton.waitFor({ state: 'visible' })
    await app.screenshot('worktree-wip-selected')

    // Clicking "Open Worktree" switches this tab to that worktree and shows its pending changes in the right panel.
    await openButton.click()
    await wtOneTab.waitFor()
    await expect.poll(() => wtOneTab.getAttribute('aria-selected')).toBe('true')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
    await page.locator('[data-testid="unstaged-files"] [data-file="app.txt"]').waitFor()
    await page.locator('[data-testid="unstaged-files"] [data-file="new.txt"]').waitFor()

    // Return to the main tab and verify the preference still toggles worktree WIP rows.
    await page.getByTestId('toolbar-worktree-close').click()
    await expect.poll(() => rows.count()).toBe(2)

    const settings = await page.evaluate(() => window.opengit.invoke('app.updateSettings', [{ agents: { showWorktreeWip: false } }]))
    expect(settings.ok).toBe(true)
    await waitFor(() => rows.count(), (count) => count === 0, 'the worktree WIP rows to go once the setting is off')

    await page.evaluate(() => window.opengit.invoke('app.updateSettings', [{ agents: { showWorktreeWip: true } }]))
    await expect.poll(() => rows.count()).toBe(2)

    // Committing a worktree's changes removes its WIP row and clears its sidebar dirty dot.
    fixture.git(['-C', wtOne, 'add', '-A'])
    fixture.git(['-C', wtOne, 'commit', '-m', 'Work in wtOne'])
    await waitFor(() => wtOneRow.count(), (count) => count === 0, 'wtOne WIP row to go once clean', 15_000)
    await expect.poll(() => sidebar.locator(`[data-worktree="${realWtOne}"] [data-testid="worktree-dirty"]`).count()).toBe(0)
    expect(await wtTwoRow.count()).toBe(1)
  })

  test('finds a worktree commit in the commit graph from the Agents card menu and the sidebar worktrees menu', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('Initial commit', '2026-11-01T10:00:00Z')
    })

    const wtDir = fixture.path('repo.worktrees/feat-graph-find')
    fixture.git(['worktree', 'add', '-b', 'feat/graph-find', wtDir])
    await fs.writeFile(path.join(wtDir, 'feature.txt'), 'feature work\n')
    fixture.git(['-C', wtDir, 'add', '-A'])
    fixture.git(['-C', wtDir, 'commit', '-m', 'Feature commit in linked worktree'], {
      GIT_AUTHOR_DATE: '2026-11-02T10:00:00Z',
      GIT_COMMITTER_DATE: '2026-11-02T10:00:00Z',
    })
    const featSha = fixture.git(['-C', wtDir, 'rev-parse', 'HEAD']).trim()

    await fixture.write('main1.txt', '1\n')
    fixture.commit('Main commit 1', '2026-11-03T10:00:00Z')
    await fixture.write('main2.txt', '2\n')
    fixture.commit('Main commit 2', '2026-11-04T10:00:00Z')
    const mainHeadSha = fixture.git(['rev-parse', 'HEAD']).trim()

    const realMain = await fs.realpath(fixture.dir)
    const realWt = await fs.realpath(wtDir)

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Enable Auto mode so the linked worktree's branch commit is hidden from the graph.
    const autoToggle = page.getByTestId('graph-auto-toggle')
    await autoToggle.click()
    await expect.poll(() => autoToggle.getAttribute('aria-pressed')).toBe('true')
    await waitFor(
      () => page.locator(`[data-testid="graph-row"][data-sha="${featSha}"]`).count(),
      (count) => count === 0,
      'feat/graph-find commit to be hidden in Auto mode',
    )

    // Switch to the Agents view and use "Find in commit graph" on the linked worktree card.
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    const wtCard = page.locator(`[data-testid="agent-card"][data-checkout="${realWt}"]`)
    await wtCard.waitFor()
    await wtCard.getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Find in commit graph', exact: true }).click()

    // Tab stays on main, Auto mode turns off, and the linked worktree's commit is selected & inspected.
    await expect.poll(() => page.locator(`[data-tab-id="repo:${realMain}"]`).getAttribute('aria-selected')).toBe('true')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
    await expect.poll(() => autoToggle.getAttribute('aria-pressed')).toBe('false')
    const featRow = page.locator(`[data-testid="graph-row"][data-sha="${featSha}"]`)
    await featRow.waitFor()
    await expect.poll(() => featRow.getAttribute('aria-selected')).toBe('true')
    await expect.poll(() => page.getByTestId('commit-details').innerText()).toContain('Feature commit in linked worktree')

    // Switch back to the List sidebar and use "Find in commit graph" from the Worktrees section context menu.
    await page.getByRole('radio', { name: 'List' }).click()
    await ensureSectionOpen(page, 'worktrees')
    const mainWorktreeRow = page.locator(`[data-section="worktrees"] [data-worktree="${realMain}"]`)
    await mainWorktreeRow.waitFor()
    await mainWorktreeRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Find in commit graph', exact: true }).click()

    const mainRow = page.locator(`[data-testid="graph-row"][data-sha="${mainHeadSha}"]`)
    await expect.poll(() => mainRow.getAttribute('aria-selected')).toBe('true')
  })

  test('hides worktree WIP rows for clean worktrees even with a running agent session, and shows them once changes appear', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('Initial commit', '2026-11-01T10:00:00Z')
      await f.write('app.txt', 'one\n')
      f.commit('Second commit', '2026-11-02T10:00:00Z')
    })

    const startedFile = fixture.path('agent-started')
    const stopFile = fixture.path('stop-agent')
    const agent = fixture.path('clean-running-agent')
    await fs.writeFile(
      agent,
      [
        '#!/bin/sh',
        `printf started > ${JSON.stringify(startedFile)}`,
        `while [ ! -f ${JSON.stringify(stopFile)} ]; do sleep 0.05; done`,
        '',
      ].join('\n'),
    )
    await fs.chmod(agent, 0o755)

    try {
      app = await launchApp({ openPath: fixture.dir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await page.getByTestId('graph-row').first().waitFor()

      await page.getByRole('radio', { name: 'Agents' }).click()
      await page.getByTestId('agents-view').waitFor()
      await page.getByTestId('start-agent-session').click()
      const dialog = page.getByRole('dialog')
      await dialog.getByLabel('Coding agent', { exact: true }).selectOption('custom')
      await dialog.getByLabel('Command', { exact: true }).fill(`${agent}; exit`)
      await dialog.getByTestId('session-new-branch').fill('clean-agent-wt')
      await dialog.getByRole('button', { name: 'Start an Agent Session' }).click()

      await waitFor(
        () => fs.access(startedFile).then(() => true, () => false),
        (ready) => ready,
        'the clean running agent to start',
      )
      // Return to main so clean-agent-wt is tracked as another worktree's WIP row.
      await page.getByTestId('toolbar-worktree-close').click()
      await page.getByTestId('toolbar-worktree-close').waitFor({ state: 'detached' })
      await expect.poll(() => page.getByTestId('agents-running-group').innerText()).toBe('Running (1)')

      // A clean worktree with an active agent session must not show a // WIP row in the graph.
      expect(await page.getByTestId('graph-worktree-wip').count()).toBe(0)

      const wtDir = path.join(await fs.realpath(fixture.root), 'repo.worktrees', 'clean-agent-wt')
      const wtRow = page.locator(`[data-testid="graph-worktree-wip"][data-worktree="${wtDir}"]`)

      // Once pending changes exist in the worktree, its // WIP row appears.
      const draftFile = path.join(wtDir, 'draft.txt')
      await fs.writeFile(draftFile, 'pending work\n')
      await waitFor(() => wtRow.count(), (count) => count === 1, 'worktree WIP row to appear with pending changes', 15_000)
      expect(await wtRow.textContent()).toContain('// WIP')
      expect(await wtRow.getByLabel('1 added').count()).toBe(1)

      // Once pending changes are removed, the // WIP row hides again even while the agent session is still running.
      await fs.unlink(draftFile)
      await waitFor(() => wtRow.count(), (count) => count === 0, 'worktree WIP row to hide once clean again', 15_000)
    } finally {
      await fs.writeFile(stopFile, 'stop').catch(() => undefined)
    }
  })
})
