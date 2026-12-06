import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

describe('preview features settings', () => {
  test('hides the overlapping lines warning by default and toggles it from Preferences > Preview features', async () => {
    const initial = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
    const fixture = await createFixture(async (f) => {
      await f.write('shared.ts', initial)
      f.commit('base', '2026-11-01T10:00:00Z')
    })

    // Linked worktree with an uncommitted edit near line 21 of shared.ts.
    const wtDir = fixture.path('repo.worktrees/worktree-b')
    fixture.git(['worktree', 'add', '-b', 'feat/worktree-b', wtDir, 'main'])
    await fs.writeFile(path.join(wtDir, 'shared.ts'), initial.replace('line 21', 'worktree-b-uncommitted'))

    // Main checkout on a branch touching line 19 of shared.ts (within line-overlap proximity).
    fixture.git(['checkout', '-b', 'feat/current'])
    await fixture.write('shared.ts', initial.replace('line 19', 'current-edit'))
    fixture.commit('current edit', '2026-11-02T10:00:00Z')

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Give background conflict checks a moment to settle and confirm the overlap banner stays hidden by default.
    await page.waitForTimeout(400)
    expect(await page.getByTestId('overlap-alert-banner').count()).toBe(0)

    // Open Preferences > Preview features and verify the toggle defaults to off.
    await page.getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByRole('button', { name: 'Preview features' }).click()
    await page.getByTestId('preferences-preview-features').waitFor()

    const overlapToggle = page.getByRole('switch', { name: 'Overlapping lines warning' })
    expect(await overlapToggle.getAttribute('aria-checked')).toBe('false')

    // Enable the preview feature, return to the repository tab, and verify the overlap banner appears.
    await overlapToggle.click()
    await expect.poll(() => overlapToggle.getAttribute('aria-checked')).toBe('true')

    await page.locator('[data-tab-id^="repo:"]').first().click()
    await page.getByTestId('repo-view').waitFor()
    const banner = page.getByTestId('overlap-alert-banner')
    await banner.waitFor()
    expect(await banner.innerText()).toContain('Overlapping lines')

    // Disable the preview feature again and verify the overlap banner disappears.
    await page.getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByRole('button', { name: 'Preview features' }).click()
    await page.getByTestId('preferences-preview-features').waitFor()
    await overlapToggle.click()
    await expect.poll(() => overlapToggle.getAttribute('aria-checked')).toBe('false')

    await page.locator('[data-tab-id^="repo:"]').first().click()
    await page.getByTestId('repo-view').waitFor()
    await expect.poll(() => page.getByTestId('overlap-alert-banner').count()).toBe(0)
  })
})
