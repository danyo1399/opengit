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

  test('warns before checking out a branch in a linked worktree when its name does not match the worktree', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('Main commit', '2026-11-01T10:00:00Z')
      f.git(['checkout', '-b', 'develop'])
      await f.write('develop.txt', 'develop\n')
      f.commit('Develop commit', '2026-11-02T10:00:00Z')
    })
    const linkedPath = fixture.path('repo.worktrees/feat-worktree-warn')
    fixture.git(['worktree', 'add', '-b', 'feat/worktree-warn', linkedPath, 'main'])
    await fs.writeFile(path.join(linkedPath, 'feature.txt'), 'feature\n')
    fixture.git(['-C', linkedPath, 'add', 'feature.txt'])
    fixture.git(['-C', linkedPath, 'commit', '-m', 'Feature commit'])

    const realMain = await fs.realpath(fixture.dir)
    const realLinked = await fs.realpath(linkedPath)

    app = await launchApp({ openPath: realLinked })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Double-clicking main (not checked out anywhere) while in linked worktree feat-worktree-warn shows a warning dialog.
    const mainLabel = page.locator('[data-ref-kind="local"][data-ref-name="main"]')
    await mainLabel.waitFor()
    await mainLabel.dblclick()

    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    expect(await dialog.innerText()).toContain('Check out "main" in worktree "feat-worktree-warn"?')

    // Cancelling leaves the linked worktree on feat/worktree-warn.
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await dialog.waitFor({ state: 'detached' })
    expect(fixture.git(['-C', realLinked, 'branch', '--show-current']).trim()).toBe('feat/worktree-warn')

    // Double-clicking main from the sidebar and confirming proceeds with the checkout in place.
    await page.locator('.og-ref[data-branch="main"]').dblclick()
    await dialog.waitFor()
    await dialog.getByRole('button', { name: 'Check out anyway' }).click()
    await dialog.waitFor({ state: 'detached' })
    await waitFor(
      () => fixture.git(['-C', realLinked, 'branch', '--show-current']).trim(),
      (current) => current === 'main',
      'main to be checked out in the linked worktree',
    )

    // Checking out feat/worktree-warn back in feat-worktree-warn skips the dialog because the names match.
    const featureLabel = page.locator('[data-ref-kind="local"][data-ref-name="feat/worktree-warn"]')
    await featureLabel.waitFor()
    await featureLabel.dblclick()
    await waitFor(
      () => fixture.git(['-C', realLinked, 'branch', '--show-current']).trim(),
      (current) => current === 'feat/worktree-warn',
      'feat/worktree-warn to be checked out without a warning',
    )
    expect(await page.getByRole('dialog').count()).toBe(0)

    // Double-clicking develop (checked out in the primary worktree) switches directly to the primary worktree with no dialog.
    const developLabel = page.locator('[data-ref-kind="local"][data-ref-name="develop"]')
    await developLabel.waitFor()
    await developLabel.dblclick()
    const mainTab = page.locator(`[data-tab-id="repo:${realMain}"]`)
    await mainTab.waitFor()
    await expect.poll(() => mainTab.getAttribute('aria-selected')).toBe('true')
    expect(await page.getByRole('dialog').count()).toBe(0)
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
    await ensureSectionOpen(page, 'worktrees')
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

describe('double-clicking labels in the commit graph', () => {
  test('switches local branches, switches directly to linked/main worktrees, ignores remote-only labels, and switches via worktree WIP rows', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('Remote commit', '2026-11-01T10:00:00Z')
      f.git(['remote', 'add', 'origin', 'https://example.invalid/demo.git'])
      f.git(['update-ref', 'refs/remotes/origin/remote-only', 'HEAD'])

      await f.write('topic.txt', 'topic\n')
      f.commit('Topic commit', '2026-11-02T10:00:00Z')
      f.git(['branch', 'topic'])

      await f.write('feature.txt', 'feature\n')
      f.commit('Feature commit', '2026-11-03T10:00:00Z')

      await f.write('dirty.txt', 'dirty\n')
      f.commit('Dirty worktree base', '2026-11-04T10:00:00Z')

      await f.write('main.txt', 'main\n')
      f.commit('Main commit', '2026-11-05T10:00:00Z')
    })
    const featurePath = fixture.path('repo.worktrees/feature')
    const dirtyWtPath = fixture.path('repo.worktrees/dirty-wt')
    fixture.git(['worktree', 'add', '-b', 'feature', featurePath, 'HEAD~2'])
    fixture.git(['worktree', 'add', '-b', 'dirty-wt', dirtyWtPath, 'HEAD~1'])
    await fs.writeFile(path.join(dirtyWtPath, 'README.md'), '# dirty worktree\n')

    const realMain = await fs.realpath(fixture.dir)
    const realFeature = await fs.realpath(featurePath)
    const realDirtyWt = await fs.realpath(dirtyWtPath)

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Double-clicking a local branch label in the graph checks it out in place.
    const topicLabel = page.locator('[data-ref-kind="local"][data-ref-name="topic"]')
    await topicLabel.waitFor()
    await topicLabel.dblclick()
    await waitFor(() => fixture.git(['branch', '--show-current']).trim(), (current) => current === 'topic', 'topic to be checked out')
    expect(await page.getByRole('dialog').count()).toBe(0)

    // Double-clicking a remote-only branch label does not switch branches or open a dialog.
    const remoteLabel = page.locator('[data-ref-kind="remote"][data-ref-name="origin/remote-only"]')
    await remoteLabel.waitFor()
    await remoteLabel.dblclick()
    await page.waitForTimeout(150)
    expect(fixture.git(['branch', '--show-current']).trim()).toBe('topic')
    expect(await page.getByRole('dialog').count()).toBe(0)

    // Double-clicking a linked worktree's branch label switches directly to that worktree with no dialog.
    const featureLabel = page.locator('[data-ref-kind="local"][data-ref-name="feature"]')
    await featureLabel.waitFor()
    await featureLabel.dblclick()
    const featureTab = page.locator(`[data-tab-id="repo:${realFeature}"]`)
    await featureTab.waitFor()
    await expect.poll(() => featureTab.getAttribute('aria-selected')).toBe('true')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
    expect(await page.getByRole('dialog').count()).toBe(0)
    expect(fixture.git(['branch', '--show-current']).trim()).toBe('topic')

    // From inside a linked worktree, double-clicking the branch checked out in the main worktree (topic) switches directly back to it.
    await topicLabel.waitFor()
    await topicLabel.dblclick()
    const mainTab = page.locator(`[data-tab-id="repo:${realMain}"]`)
    await mainTab.waitFor()
    await expect.poll(() => mainTab.getAttribute('aria-selected')).toBe('true')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
    expect(await page.getByRole('dialog').count()).toBe(0)

    // Switch the main worktree back to main by double-clicking main's label.
    const mainLabel = page.locator('[data-ref-kind="local"][data-ref-name="main"]')
    await mainLabel.waitFor()
    await mainLabel.dblclick()
    await waitFor(() => fixture.git(['branch', '--show-current']).trim(), (current) => current === 'main', 'main to be checked out')

    // Double-clicking a worktree WIP row switches directly to that worktree.
    const dirtyWipRow = page.locator(`[data-testid="graph-worktree-wip"][data-worktree="${realDirtyWt}"]`)
    await dirtyWipRow.waitFor()
    await dirtyWipRow.dblclick()
    const dirtyTab = page.locator(`[data-tab-id="repo:${realDirtyWt}"]`)
    await dirtyTab.waitFor()
    await expect.poll(() => dirtyTab.getAttribute('aria-selected')).toBe('true')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
  })
})
