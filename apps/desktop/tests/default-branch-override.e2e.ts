import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

async function setupOverrideFixture(): Promise<Fixture> {
  return createFixture(async (f) => {
    const remoteDir = f.path('origin.git')
    f.git(['init', '--bare', '-q', '-b', 'main', remoteDir])
    f.git(['remote', 'add', 'origin', remoteDir])

    await f.write('base.txt', 'base\n')
    f.commit('Base commit', '2026-11-01T09:00:00Z')
    f.git(['push', '-q', '-u', 'origin', 'main'])

    f.git(['checkout', '-q', '-b', 'develop'])
    await f.write('dev.txt', 'dev\n')
    f.commit('Develop commit', '2026-11-01T10:00:00Z')
    f.git(['push', '-q', '-u', 'origin', 'develop'])

    f.git(['checkout', '-q', '-b', 'feat/work'])
    await f.write('feat.txt', 'feat\n')
    f.commit('Feature commit', '2026-11-01T11:00:00Z')

    f.git(['remote', 'set-head', 'origin', 'main'])
    f.git(['fetch', '-q', 'origin'])
  })
}

async function openRepo(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

async function openPreferencesGit(page: LaunchedApp['page']): Promise<void> {
  const preferencesTab = page.getByRole('tab', { name: 'Preferences' })
  if (await preferencesTab.count()) await preferencesTab.click()
  else await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
  await page.getByTestId('preferences').waitFor()
  await page.locator('.og-pref__nav').getByRole('button', { name: 'Git', exact: true }).click()
  await page.getByTestId('preferences-git').waitFor()
}

describe('per-repository default branch override', () => {
  test('sets via context menu, updates Left Panel, Preferences, and Cleanup without modifying remote HEAD, warns when stale, and clears cleanly', async () => {
    const fixture = await setupOverrideFixture()
    const { page } = await openRepo(fixture)

    // 1. Set override via the Left Panel branch context menu on `develop`.
    const localDevelopRow = page.locator('.og-side__section [data-branch="develop"]').first()
    await localDevelopRow.waitFor()
    await localDevelopRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Set as default branch', exact: true }).click()

    // Left Panel row gets subtle indicator; Commit Graph ref pill remains uncluttered.
    await localDevelopRow.getByTestId('default-branch-indicator').waitFor()
    const graphPill = page.locator('[data-ref-kind="local"][data-ref-name="develop"]')
    await graphPill.waitFor()
    expect(await graphPill.getByTestId('default-branch-indicator').count()).toBe(0)

    // Local git config is set, while refs/remotes/origin/HEAD stays pointed at main.
    expect(fixture.git(['config', '--local', '--get', 'opengit.defaultBranch']).trim()).toBe('develop')
    expect(fixture.git(['symbolic-ref', 'refs/remotes/origin/HEAD']).trim()).toBe('refs/remotes/origin/main')

    // Context menu now offers "Clear default branch override".
    await localDevelopRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Clear default branch override', exact: true }).waitFor()
    await page.keyboard.press('Escape')

    // 2. Downstream Merged Branch Cleanup prioritizes `develop` in quick picks.
    await page.getByTestId('cleanup-merged-branches-btn').click()
    await page.getByTestId('branch-cleanup-view').waitFor()
    const firstQuickPick = page.getByTestId('cleanup-quick-pick').first()
    await firstQuickPick.waitFor()
    expect(await firstQuickPick.getAttribute('data-branch')).toBe('develop')
    await page.getByTestId('close-view').click()

    // 3. Open Preferences -> Git and verify override state + source helper text.
    await openPreferencesGit(page)
    const selectTrigger = page.getByTestId('preferences-default-branch')
    await selectTrigger.waitFor()
    await page.getByText('Effective branch: develop (repository override).').waitFor()
    await page.getByTestId('preferences-default-branch-clear').waitFor()
    expect(await selectTrigger.textContent()).toContain('develop')

    // 4. External `.git/config` edit to a missing branch refreshes the open repo and triggers the stale warning.
    fixture.git(['config', '--local', 'opengit.defaultBranch', 'deleted-branch'])
    await page.getByTestId('preferences-default-branch-stale').waitFor()
    expect(await selectTrigger.textContent()).toContain('deleted-branch (missing)')

    // 5. Clear override from Preferences -> Git and verify clean restoration.
    await page.getByTestId('preferences-default-branch-clear').click()
    await page.getByTestId('preferences-default-branch-stale').waitFor({ state: 'detached' })
    await page.getByTestId('preferences-default-branch-clear').waitFor({ state: 'detached' })
    await waitFor(
      async () => {
        try {
          return fixture.git(['config', '--local', '--get', 'opengit.defaultBranch']).trim()
        } catch {
          return ''
        }
      },
      (value) => value === '',
      'opengit.defaultBranch unset',
    )
    expect(await page.getByTestId('preferences-default-branch-stale').count()).toBe(0)
    expect(await page.getByTestId('preferences-default-branch-clear').count()).toBe(0)
    await expect.poll(() => selectTrigger.textContent()).toContain('Auto (main)')
    expect(fixture.git(['symbolic-ref', 'refs/remotes/origin/HEAD']).trim()).toBe('refs/remotes/origin/main')

    // Return to repo tab and verify Left Panel indicator is gone.
    await page.locator('[data-tab-id^="repo:"]').first().click()
    await localDevelopRow.waitFor()
    expect(await localDevelopRow.getByTestId('default-branch-indicator').count()).toBe(0)
  })
})
