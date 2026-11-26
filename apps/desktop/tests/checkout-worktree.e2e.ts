import { promises as fs } from 'node:fs'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

describe('checking out a branch', () => {
  test('one checked out in another worktree offers that worktree instead of failing', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const worktree = fixture.path('repo.worktrees/feature')
    fixture.git(['worktree', 'add', '-b', 'feature', worktree])

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    await page.locator('.og-ref[data-branch="feature"]').dblclick()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    expect(await dialog.innerText()).toContain('feature is checked out in another worktree')
    await dialog.getByRole('button', { name: 'Open worktree' }).click()

    // The worktree opens in the same tab, and this checkout stays where it was.
    await page.locator('[data-tab-id^="repo:"][data-tab-id$="repo.worktrees/feature"]').waitFor()
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
    expect(fixture.git(['branch', '--show-current']).trim()).toBe('main')
    expect(await page.locator('.og-toast', { hasText: 'failed' }).count()).toBe(0)
  })

  test('a remote branch whose local branch exists checks out the local branch', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      f.git(['branch', 'feature'])
      f.git(['remote', 'add', 'origin', 'https://example.invalid/demo.git'])
      f.git(['update-ref', 'refs/remotes/origin/feature', 'feature'])
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    await page.locator('.og-ref--remote[data-branch="origin/feature"]').dblclick()
    await waitFor(() => fixture.git(['branch', '--show-current']).trim(), (current) => current === 'feature', 'the local branch to be checked out')
    expect(await page.locator('.og-toast', { hasText: 'failed' }).count()).toBe(0)
  })
})

describe('opening a linked worktree', () => {
  test('keeps the repository name in the toolbar, shows a worktree breadcrumb to switch or leave it, and highlights it in the sidebar', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    const footerPath = fixture.path('repo.worktrees/footer')
    const profilePath = fixture.path('repo.worktrees/profile-wt')
    fixture.git(['worktree', 'add', '-b', 'footer', footerPath])
    fixture.git(['worktree', 'add', '-b', 'new-profile', profilePath])
    const realMain = await fs.realpath(fixture.dir)
    const realFooter = await fs.realpath(footerPath)
    const realProfile = await fs.realpath(profilePath)

    app = await launchApp({ openPath: fixture.dir })
    const { page, screenshot } = app
    await page.getByTestId('repo-view').waitFor()

    // On the main checkout: repository is "repo", branch is "main", and there is no worktree breadcrumb.
    await expect.poll(() => page.getByTestId('toolbar-repository').getAttribute('aria-label')).toBe('repository: repo')
    expect(await page.getByTestId('toolbar-worktree').count()).toBe(0)
    await expect.poll(() => page.getByTestId('toolbar-branch').getAttribute('aria-label')).toBe('branch: main')

    // Sidebar lists all worktrees including the main checkout, with the current one highlighted.
    const worktreesSection = page.locator('[data-section="worktrees"]')
    await worktreesSection.locator(`[data-worktree="${realFooter}"]`).waitFor()
    expect(await worktreesSection.locator(`[data-worktree="${realMain}"]`).getAttribute('class')).toContain('og-ref--current')

    // Open the "footer" worktree from the sidebar: it replaces the repository tab in place.
    await worktreesSection.locator(`[data-worktree="${realFooter}"]`).click()
    const footerTab = page.locator(`[data-tab-id="repo:${realFooter}"]`)
    await footerTab.waitFor()
    await expect.poll(() => footerTab.getAttribute('aria-selected')).toBe('true')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
    expect(await footerTab.innerText()).toContain('repo · footer')

    // Toolbar keeps repository "repo" and shows only the "worktree" breadcrumb when the branch matches its name.
    await expect.poll(() => page.getByTestId('toolbar-repository').getAttribute('aria-label')).toBe('repository: repo')
    await expect.poll(() => page.getByTestId('toolbar-worktree').getAttribute('aria-label')).toBe('worktree: footer')
    expect(await page.getByTestId('toolbar-branch').count()).toBe(0)
    await expect.poll(() => page.locator(`[data-section="worktrees"] [data-worktree="${realFooter}"]`).getAttribute('class')).toContain('og-ref--current')
    await screenshot('worktree-breadcrumb')

    // Switching to a worktree whose branch differs from its folder name keeps the same tab and shows both worktree and branch breadcrumbs.
    await page.getByTestId('toolbar-worktree').click()
    await page.getByRole('menuitem', { name: 'profile-wt (new-profile)' }).click()
    const profileTab = page.locator(`[data-tab-id="repo:${realProfile}"]`)
    await profileTab.waitFor()
    await expect.poll(() => profileTab.getAttribute('aria-selected')).toBe('true')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
    await expect.poll(() => page.getByTestId('toolbar-repository').getAttribute('aria-label')).toBe('repository: repo')
    await expect.poll(() => page.getByTestId('toolbar-worktree').getAttribute('aria-label')).toBe('worktree: profile-wt')
    await expect.poll(() => page.getByTestId('toolbar-branch').getAttribute('aria-label')).toBe('branch: new-profile')

    // Clicking the worktree close button leaves the worktree and returns to the main repository in the same tab.
    await page.getByTestId('toolbar-worktree-close').click()
    const mainTab = page.locator(`[data-tab-id="repo:${realMain}"]`)
    await expect.poll(() => mainTab.getAttribute('aria-selected')).toBe('true')
    await expect.poll(() => profileTab.count()).toBe(0)
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
    expect(await page.getByTestId('toolbar-worktree').count()).toBe(0)
    await expect.poll(() => page.getByTestId('toolbar-repository').getAttribute('aria-label')).toBe('repository: repo')

    // Opening worktrees does not add them as separate recent repositories.
    const recents = await page.evaluate(async () => {
      const result = await window.opengit.invoke<{ path: string; name: string }[]>('app.getRecentRepos', [])
      return result.ok ? result.value : []
    })
    expect(recents.map((item) => item.path)).toEqual([realMain])
  })
})
