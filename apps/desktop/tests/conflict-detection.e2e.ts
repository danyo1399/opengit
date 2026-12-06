import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

describe('proactive target-branch conflict indicator and Conflict Prevention preferences', () => {
  test('shows toolbar conflict indicator, tooltip, popover, and per-repo Conflict Prevention settings', async () => {
    const fixture = await createFixture(async (f) => {
      const originBare = f.path('origin.git')
      await f.mkdir('../origin.git')
      f.gitIn(originBare, ['init', '--bare', '-b', 'main'])
      f.git(['remote', 'add', 'origin', originBare])

      await f.write('shared.txt', 'base line\n')
      f.commit('base', '2026-11-01T10:00:00Z')
      f.git(['push', '-u', 'origin', 'main'])

      // Create feature branch off origin/main with a conflicting edit.
      f.git(['checkout', '-b', 'feat/conflict', 'origin/main'])
      await f.write('shared.txt', 'feature change\n')
      f.commit('feature change', '2026-11-02T10:00:00Z')

      // Advance origin/main with a conflicting edit on shared.txt.
      f.git(['checkout', 'main'])
      await f.write('shared.txt', 'main change\n')
      f.commit('main change', '2026-11-03T10:00:00Z')
      f.git(['push', 'origin', 'main'])
      f.git(['fetch', 'origin'])

      // Return to feature branch.
      f.git(['checkout', 'feat/conflict'])
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Old top banner must no longer exist; toolbar conflict indicator appears instead.
    const indicator = page.getByTestId('toolbar-conflict-indicator')
    await indicator.waitFor()
    expect(await page.getByTestId('target-conflict-banner').count()).toBe(0)

    // Hovering displays the rich tooltip mentioning origin/main.
    await indicator.hover()
    const tooltip = page.getByTestId('target-conflict-tooltip')
    await tooltip.waitFor()
    expect(await tooltip.innerText()).toContain('A conflict is detected with origin/main. Click to view details and resolve.')

    // Clicking opens the popover with branch details and all four action rows.
    await indicator.click()
    const popover = page.getByTestId('target-conflict-popover')
    await popover.waitFor()
    const popoverText = await popover.innerText()
    expect(popoverText).toContain('Conflict detected with target branch')
    expect(popoverText).toContain('Your branch:')
    expect(popoverText).toContain('feat/conflict')
    expect(popoverText).toContain('Merge target:')
    expect(popoverText).toContain('origin/main')
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
    expect(norm(await page.getByTestId('target-conflict-rebase').innerText())).toContain('Rebase feat/conflict onto origin/main')
    expect(norm(await page.getByTestId('target-conflict-merge').innerText())).toContain('Merge origin/main into feat/conflict')
    expect(norm(await page.getByTestId('target-conflict-stop-detecting').innerText())).toContain('Stop detecting conflicts with remote origin')

    // "Set target branches in settings" opens Preferences > Conflict Prevention.
    await page.getByTestId('target-conflict-settings').click()
    await page.getByTestId('preferences-conflict-prevention').waitFor()
    const repoToggle = page.getByRole('switch', { name: 'Enable proactive conflict detection with target branch' })
    expect(await repoToggle.getAttribute('aria-checked')).toBe('true')
    const baseBranchesInput = page.getByTestId('conflict-base-branches')
    expect(await baseBranchesInput.inputValue()).toBe('**')

    // Return to repository tab and click "Stop detecting conflicts with remote origin".
    await page.locator('[data-tab-id^="repo:"]').first().click()
    await page.getByTestId('repo-view').waitFor()
    await indicator.click()
    await page.getByTestId('target-conflict-stop-detecting').click()
    await expect.poll(() => indicator.count()).toBe(0)

    // Verify !origin/** was persisted in Preferences > Conflict Prevention, then restore **.
    await page.getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByRole('button', { name: 'Conflict Prevention', exact: true }).click()
    await page.getByTestId('preferences-conflict-prevention').waitFor()
    expect(await baseBranchesInput.inputValue()).toBe('**\n!origin/**')

    await baseBranchesInput.fill('**')
    await baseBranchesInput.blur()
    await page.locator('[data-tab-id^="repo:"]').first().click()
    await page.getByTestId('repo-view').waitFor()
    await indicator.waitFor()

    // Disabling the per-repository toggle hides the indicator; re-enabling restores it.
    await page.getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByRole('button', { name: 'Conflict Prevention', exact: true }).click()
    await page.getByTestId('preferences-conflict-prevention').waitFor()
    await repoToggle.click()
    await expect.poll(() => repoToggle.getAttribute('aria-checked')).toBe('false')

    await page.locator('[data-tab-id^="repo:"]').first().click()
    await page.getByTestId('repo-view').waitFor()
    await expect.poll(() => indicator.count()).toBe(0)

    await page.getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByRole('button', { name: 'Conflict Prevention', exact: true }).click()
    await page.getByTestId('preferences-conflict-prevention').waitFor()
    await repoToggle.click()
    await expect.poll(() => repoToggle.getAttribute('aria-checked')).toBe('true')

    await page.locator('[data-tab-id^="repo:"]').first().click()
    await page.getByTestId('repo-view').waitFor()
    await indicator.waitFor()
  })
})
