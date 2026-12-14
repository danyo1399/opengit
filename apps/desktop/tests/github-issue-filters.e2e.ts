import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { ensureSectionOpen, launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()
const address = (kind: 'pull' | 'issues', number: number): string => `https://github.com/octocat/demo/${kind}/${number}`

const ISSUES = [
  {
    number: 7,
    title: 'Nothing works',
    state: 'OPEN',
    stateReason: '',
    author: { login: 'linus' },
    url: address('issues', 7),
    createdAt: ago(400),
    updatedAt: ago(50),
    labels: [{ name: 'bug' }],
    assignees: [{ login: 'ada' }],
  },
]

const OTHER_ISSUE = {
  number: 12,
  title: 'Add a dark theme',
  state: 'OPEN',
  stateReason: '',
  author: { login: 'guy' },
  url: address('issues', 12),
  createdAt: ago(900),
  updatedAt: ago(600),
  labels: [{ name: 'enhancement' }],
  assignees: [],
}

const CLOSED_ISSUES = [
  { ...ISSUES[0], number: 3, title: 'The button is grey', state: 'CLOSED', stateReason: 'COMPLETED', updatedAt: ago(9000), url: address('issues', 3) },
  { ...ISSUES[0], number: 4, title: 'Turn it upside down', state: 'CLOSED', stateReason: 'NOT_PLANNED', updatedAt: ago(9500), url: address('issues', 4) },
]

async function writeStandInGh(f: Fixture): Promise<string> {
  const bin = f.path('bin')
  await fs.mkdir(bin, { recursive: true })
  await fs.writeFile(
    path.join(bin, 'gh'),
    String.raw`#!/bin/sh
D='${f.root}'
echo "gh $*" >> '${f.path('gh.log')}'
case "$1 $2" in
  'api user') echo ada ;;
  'auth status') echo '{"hosts":{"github.com":[{"state":"success","active":true,"host":"github.com","login":"ada"}]}}' ;;
  'pr list') echo '[]' ;;
  'issue list')
    case "$*" in
      *--assignee*) cat "$D/issues.json" ;;
      *--state=closed*) cat "$D/closed.json" ;;
      *--search*label:ready*) cat "$D/ready.json" ;;
      *--search*label:bug*) cat "$D/bugs.json" ;;
      *--search*label:broken*) echo 'Simulated API failure' >&2; exit 1 ;;
      *--search*) cat "$D/matching-issue.json" ;;
      *) cat "$D/all-issues.json" ;;
    esac ;;
  'issue view')
    echo '{"number":3,"title":"The button is grey","state":"CLOSED","stateReason":"COMPLETED","author":{"login":"linus"},"url":"https://github.com/octocat/demo/issues/3","createdAt":"2026-11-01T09:00:00Z","updatedAt":"2026-11-20T10:00:00Z","labels":[{"name":"bug"}],"assignees":[{"login":"ada"}],"body":"Fixed.","comments":[]}' ;;
  *) echo '[]' ;;
esac
`,
  )
  await fs.chmod(path.join(bin, 'gh'), 0o755)
  await fs.writeFile(f.path('issues.json'), JSON.stringify(ISSUES))
  await fs.writeFile(f.path('all-issues.json'), JSON.stringify([ISSUES[0], OTHER_ISSUE]))
  await fs.writeFile(f.path('closed.json'), JSON.stringify(CLOSED_ISSUES))
  await fs.writeFile(f.path('matching-issue.json'), JSON.stringify([{ ...OTHER_ISSUE, number: 9, title: 'A matching one' }]))
  return bin
}

async function createGitHubRepoFixture(remoteUrl = 'https://github.com/octocat/demo.git'): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    const first = f.commit('First', '2026-11-01T10:00:00Z')
    f.git(['remote', 'add', 'origin', remoteUrl])
    f.git(['update-ref', 'refs/remotes/origin/main', first])
    f.git(['branch', '--set-upstream-to=origin/main', 'main'])
    await writeStandInGh(f)
  })
}

describe('GitHub repository-scoped issue filters', () => {
  test('creates, validates, displays, edits, reorders, and deletes GitHub issue filters', async () => {
    const fixture = await createGitHubRepoFixture()
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')
    await page.getByTestId('issue-7').waitFor()

    // Open Create GitHub Filter dialog.
    await page.getByTestId('issue-filter-create').click()
    const dialog = page.getByTestId('github-filter-dialog')
    await dialog.waitFor()

    // Live query validation: blank is valid, bad syntax shows error and disables submit, valid query enables submit.
    await dialog.getByTestId('github-filter-query-valid').waitFor()
    await dialog.getByTestId('github-filter-name').fill('Closed Bugs')
    await dialog.getByTestId('github-filter-query').fill('bogusop:123')
    await dialog.getByTestId('github-filter-query-invalid').waitFor()
    expect(await dialog.getByTestId('github-filter-query-error').innerText()).toContain('Unknown operator')
    expect(await dialog.getByTestId('github-filter-submit').isDisabled()).toBe(true)

    // Clear invalid query and click syntax chip to insert `state:closed`.
    await dialog.getByTestId('github-filter-query').fill('')
    await dialog.getByRole('button', { name: 'state:closed', exact: true }).click()
    expect(await dialog.getByTestId('github-filter-query').inputValue()).toBe('state:closed')
    await dialog.getByTestId('github-filter-query-valid').waitFor()
    expect(await dialog.getByTestId('github-filter-submit').isDisabled()).toBe(false)

    await dialog.getByTestId('github-filter-submit').click()
    await dialog.waitFor({ state: 'detached' })

    // Saved filter group appears and fetches closed issues without `--assignee @me`.
    const closedHeader = page.locator('[data-testid^="saved-issue-filter-"]', { hasText: 'Closed Bugs' })
    await closedHeader.waitFor()
    await page.getByTestId('saved-filter-issue-3').waitFor()
    expect(await page.getByTestId('saved-filter-issue-3').innerText()).toContain('The button is grey')
    expect(await page.getByTestId('saved-filter-issue-4').innerText()).toContain('Turn it upside down')

    // Default list still shows assigned issue without duplicate `issue-7` testid collision.
    await page.getByTestId('default-issues-group').waitFor()
    await page.getByTestId('issue-7').waitFor()

    // Edit the saved filter to use `label:enhancement` (which returns #9 from our stand-in).
    await closedHeader.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Edit filter…' }).click()
    await dialog.waitFor()
    await dialog.getByTestId('github-filter-name').fill('Enhancements')
    await dialog.getByTestId('github-filter-query').fill('label:enhancement')
    await dialog.getByTestId('github-filter-submit').click()
    await dialog.waitFor({ state: 'detached' })

    const updatedHeader = page.locator('[data-testid^="saved-issue-filter-"]', { hasText: 'Enhancements' })
    await updatedHeader.waitFor()
    await page.getByTestId('saved-filter-issue-9').waitFor()
    expect(await page.getByTestId('saved-filter-issue-9').innerText()).toContain('A matching one')

    // Create a second filter with a blank query (returns all open issues: #7 and #12).
    await page.getByTestId('issue-filter-create').click()
    await dialog.waitFor()
    await dialog.getByTestId('github-filter-name').fill('All Open')
    await dialog.getByTestId('github-filter-submit').click()
    await dialog.waitFor({ state: 'detached' })
    await page.locator('[data-testid^="saved-issue-filter-"]', { hasText: 'All Open' }).waitFor()
    await page.getByTestId('saved-filter-issue-12').waitFor()

    // Open Manage GitHub Filters dialog to reorder and delete.
    await page.getByTestId('issue-filters-manage').click()
    const manageDialog = page.getByTestId('manage-github-filters-dialog')
    await manageDialog.waitFor()
    await manageDialog.getByRole('button', { name: 'Move All Open up' }).click()

    await expect
      .poll(async () => manageDialog.locator('.og-manage-filters__name').allInnerTexts())
      .toEqual(['All Open', 'Enhancements'])

    // Delete "Enhancements" from Manage dialog (confirms via DialogHost above Manage dialog).
    await manageDialog.getByRole('button', { name: 'Delete Enhancements' }).click()
    const confirmDialog = page.getByRole('dialog').filter({ hasText: 'Delete "Enhancements"?' })
    await confirmDialog.waitFor()
    await confirmDialog.getByRole('button', { name: 'Delete filter' }).click()

    await expect
      .poll(async () => manageDialog.locator('.og-manage-filters__name').allInnerTexts())
      .toEqual(['All Open'])

    await manageDialog.getByRole('button', { name: 'Done' }).click()
    await manageDialog.waitFor({ state: 'detached' })

    expect(await page.locator('[data-testid^="saved-issue-filter-"]', { hasText: 'Enhancements' }).count()).toBe(0)
    await page.locator('[data-testid^="saved-issue-filter-"]', { hasText: 'All Open' }).waitFor()
  })

  test('shares saved filters across worktrees of the same repository and isolates different repositories', async () => {
    const mainFixture = await createGitHubRepoFixture('https://github.com/octocat/demo.git')
    const worktreePath = mainFixture.path('wt-feature')
    mainFixture.git(['worktree', 'add', '-b', 'feature/one', worktreePath])

    const otherRepoFixture = await createGitHubRepoFixture('https://github.com/octocat/other.git')
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-filter-wt-'))

    try {
      // Create a filter while looking at the main repository.
      app = await launchApp({ openPath: mainFixture.dir, path: mainFixture.path('bin'), userDataDir })
      await app.page.getByTestId('repo-view').waitFor()
      await ensureSectionOpen(app.page, 'issues')
      await app.page.getByTestId('issue-7').waitFor()

      await app.page.getByTestId('issue-filter-create').click()
      const dialog = app.page.getByTestId('github-filter-dialog')
      await dialog.waitFor()
      await dialog.getByTestId('github-filter-name').fill('Closed Triage')
      await dialog.getByTestId('github-filter-query').fill('state:closed')
      await dialog.getByTestId('github-filter-submit').click()
      await dialog.waitFor({ state: 'detached' })
      await app.page.getByTestId('saved-filter-issue-3').waitFor()

      await app.close()
      app = null

      // Open the linked worktree: the exact same repository filter is present and loads closed issues.
      app = await launchApp({ openPath: worktreePath, path: mainFixture.path('bin'), userDataDir })
      await app.page.getByTestId('repo-view').waitFor()
      await app.page.getByTestId('issue-7').waitFor()
      const wtFilter = app.page.locator('[data-testid^="saved-issue-filter-"]', { hasText: 'Closed Triage' })
      await wtFilter.waitFor()
      await app.page.getByTestId('saved-filter-issue-3').waitFor()

      // Edit the filter from the linked worktree.
      await wtFilter.click({ button: 'right' })
      await app.page.getByRole('menuitem', { name: 'Edit filter…' }).click()
      const wtDialog = app.page.getByTestId('github-filter-dialog')
      await wtDialog.waitFor()
      await wtDialog.getByTestId('github-filter-name').fill('Closed From Worktree')
      await wtDialog.getByTestId('github-filter-submit').click()
      await wtDialog.waitFor({ state: 'detached' })

      await app.close()
      app = null

      // Re-open the main worktree: the edit made in the linked worktree is reflected.
      app = await launchApp({ openPath: mainFixture.dir, path: mainFixture.path('bin'), userDataDir })
      await app.page.getByTestId('repo-view').waitFor()
      await app.page.locator('[data-testid^="saved-issue-filter-"]', { hasText: 'Closed From Worktree' }).waitFor()

      await app.close()
      app = null

      // Open a different repository (`octocat/other`): `octocat/demo`'s filter must not appear there.
      app = await launchApp({ openPath: otherRepoFixture.dir, path: otherRepoFixture.path('bin'), userDataDir })
      await app.page.getByTestId('repo-view').waitFor()
      await app.page.getByTestId('issue-7').waitFor()
      expect(await app.page.locator('[data-testid^="saved-issue-filter-"]').count()).toBe(0)
    } finally {
      await app?.close()
      app = null
      await fs.rm(userDataDir, { recursive: true, force: true })
    }
  })

  test('shares saved filters across profiles for the same repository', { timeout: 60_000 }, async () => {
    const fixture = await createGitHubRepoFixture('https://github.com/octocat/demo.git')
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-filter-profiles-'))

    try {
      // 1. Launch in default profile, create a second profile "Work", and create a filter on octocat/demo.
      app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), userDataDir })
      await app.page.getByTestId('repo-view').waitFor()
      await ensureSectionOpen(app.page, 'issues')
      await app.page.getByTestId('issue-7').waitFor()

      await app.page.getByTestId('profile-button').click()
      await app.page.getByRole('menuitem', { name: 'New profile…' }).click()
      const profileDialog = app.page.getByRole('dialog')
      await profileDialog.getByLabel('Profile name').fill('Work')
      await profileDialog.getByRole('button', { name: 'Create profile' }).click()
      await app.page.getByText('Profile "Work" created').waitFor()

      await app.page.getByTestId('issue-filter-create').click()
      const filterDialog = app.page.getByTestId('github-filter-dialog')
      await filterDialog.waitFor()
      await filterDialog.getByTestId('github-filter-name').fill('Shared Closed')
      await filterDialog.getByTestId('github-filter-query').fill('state:closed')
      await filterDialog.getByTestId('github-filter-submit').click()
      await filterDialog.waitFor({ state: 'detached' })
      await app.page.getByTestId('saved-filter-issue-3').waitFor()

      await app.close()
      app = null

      // 2. Launch in the "Work" profile with the same userDataDir and open octocat/demo.
      app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), userDataDir, profile: 'work' })
      await app.page.getByTestId('repo-view').waitFor()
      await ensureSectionOpen(app.page, 'issues')
      await app.page.getByTestId('issue-7').waitFor()

      const workFilter = app.page.locator('[data-testid^="saved-issue-filter-"]', { hasText: 'Shared Closed' })
      await workFilter.waitFor()
      await app.page.getByTestId('saved-filter-issue-3').waitFor()

      // 3. Rename the filter in the "Work" profile and confirm it persists back in the Default profile.
      await workFilter.click({ button: 'right' })
      await app.page.getByRole('menuitem', { name: 'Edit filter…' }).click()
      const workEditDialog = app.page.getByTestId('github-filter-dialog')
      await workEditDialog.waitFor()
      await workEditDialog.getByTestId('github-filter-name').fill('Edited In Work')
      await workEditDialog.getByTestId('github-filter-submit').click()
      await workEditDialog.waitFor({ state: 'detached' })

      await app.close()
      app = null

      app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), userDataDir })
      await app.page.getByTestId('repo-view').waitFor()
      await app.page.locator('[data-testid^="saved-issue-filter-"]', { hasText: 'Edited In Work' }).waitFor()
    } finally {
      await app?.close()
      app = null
      await fs.rm(userDataDir, { recursive: true, force: true })
    }
  })

  async function createDedupeRepoFixture(): Promise<Fixture> {
    const fixture = await createGitHubRepoFixture('https://github.com/octocat/demo.git')
    const issue7 = { ...ISSUES[0] }
    const issue8 = {
      ...ISSUES[0],
      number: 8,
      title: 'Overlapping triage bug',
      url: address('issues', 8),
      labels: [{ name: 'bug' }, { name: 'ready' }],
      assignees: [{ login: 'ada' }],
    }
    const issue12 = { ...OTHER_ISSUE }
    const issue15 = {
      ...OTHER_ISSUE,
      number: 15,
      title: 'Ready enhancement',
      url: address('issues', 15),
      labels: [{ name: 'ready' }],
      assignees: [],
    }
    await fs.writeFile(fixture.path('issues.json'), JSON.stringify([issue7, issue8]))
    await fs.writeFile(fixture.path('all-issues.json'), JSON.stringify([issue7, issue8, issue12, issue15]))
    await fs.writeFile(fixture.path('ready.json'), JSON.stringify([issue8, issue15]))
    await fs.writeFile(fixture.path('bugs.json'), JSON.stringify([issue7, issue8]))
    return fixture
  }

  async function createSavedFilter(page: LaunchedApp['page'], name: string, query: string): Promise<void> {
    await page.getByTestId('issue-filter-create').click()
    const dialog = page.getByTestId('github-filter-dialog')
    await dialog.waitFor()
    await dialog.getByTestId('github-filter-name').fill(name)
    await dialog.getByTestId('github-filter-query').fill(query)
    await dialog.getByTestId('github-filter-submit').click()
    await dialog.waitFor({ state: 'detached' })
  }

  test('deduplicates default group across scopes, overlapping groups, collapse, and deletion', async () => {
    const fixture = await createDedupeRepoFixture()
    app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await ensureSectionOpen(page, 'issues')
    await page.getByTestId('issue-7').waitFor()
    await page.getByTestId('issue-8').waitFor()

    await createSavedFilter(page, 'Ready', 'label:ready')
    await createSavedFilter(page, 'Bugs', 'label:bug')

    const readyHeader = page.locator('[data-testid^="saved-issue-filter-"]', { hasText: 'Ready' })
    const bugsHeader = page.locator('[data-testid^="saved-issue-filter-"]', { hasText: 'Bugs' })
    await readyHeader.waitFor()
    await bugsHeader.waitFor()

    // Both saved groups remain faithful mirrors (overlapping #8 renders in both, each count = 2).
    const readyFilterId = (await readyHeader.getAttribute('data-testid'))!.replace('saved-issue-filter-', '')
    const bugsFilterId = (await bugsHeader.getAttribute('data-testid'))!.replace('saved-issue-filter-', '')
    await page.locator(`[data-testid="saved-filter-issue-8"][data-filter-id="${readyFilterId}"]`).waitFor()
    await page.locator(`[data-testid="saved-filter-issue-15"][data-filter-id="${readyFilterId}"]`).waitFor()
    await page.locator(`[data-testid="saved-filter-issue-7"][data-filter-id="${bugsFilterId}"]`).waitFor()
    await page.locator(`[data-testid="saved-filter-issue-8"][data-filter-id="${bugsFilterId}"]`).waitFor()
    expect(await readyHeader.locator('.og-side__count').innerText()).toBe('2')
    expect(await bugsHeader.locator('.og-side__count').innerText()).toBe('2')

    // Assigned to me scope: both #7 and #8 are covered by saved filters, so default group has 0 issues.
    const section = page.getByTestId('issues-section')
    await expect.poll(async () => section.getByTestId('default-issues-count').innerText()).toBe('0')
    expect(await section.getByTestId('issue-7').count()).toBe(0)
    expect(await section.getByTestId('issue-8').count()).toBe(0)
    await section.getByText('All issues are shown in saved filters.').waitFor()

    // Switch to All scope: #7, #8, #15 are suppressed; only #12 remains in the default group.
    await section.getByRole('radio', { name: 'All', exact: true }).click()
    await section.getByTestId('issue-12').waitFor()
    await expect.poll(async () => section.getByTestId('default-issues-count').innerText()).toBe('1')
    expect(await section.getByTestId('issue-7').count()).toBe(0)
    expect(await section.getByTestId('issue-8').count()).toBe(0)
    expect(await section.getByTestId('issue-15').count()).toBe(0)

    // Collapsing Ready keeps #8 and #15 suppressed.
    await readyHeader.click()
    expect(await readyHeader.getAttribute('aria-expanded')).toBe('false')
    expect(await section.getByTestId('default-issues-count').innerText()).toBe('1')
    expect(await section.getByTestId('issue-15').count()).toBe(0)

    // Deleting Bugs restores #7 to the default group while #8 stays suppressed by collapsed Ready.
    await bugsHeader.hover()
    await bugsHeader.getByRole('button', { name: 'Delete Bugs' }).click()
    const confirmDialog = page.getByRole('dialog').filter({ hasText: 'Delete "Bugs"?' })
    await confirmDialog.waitFor()
    await confirmDialog.getByRole('button', { name: 'Delete filter' }).click()
    await confirmDialog.waitFor({ state: 'detached' })

    await section.getByTestId('issue-7').waitFor()
    await section.getByTestId('issue-12').waitFor()
    await expect.poll(async () => section.getByTestId('default-issues-count').innerText()).toBe('2')
    expect(await section.getByTestId('issue-8').count()).toBe(0)
    expect(await section.getByTestId('issue-15').count()).toBe(0)
  })

  test('errored saved groups suppress nothing and collapsed saved groups suppress on launch', async () => {
    const fixture = await createDedupeRepoFixture()
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-filter-dedupe-'))

    try {
      app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), userDataDir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await ensureSectionOpen(page, 'issues')
      await page.getByTestId('issue-7').waitFor()

      const section = page.getByTestId('issues-section')
      await section.getByRole('radio', { name: 'All', exact: true }).click()
      await section.getByTestId('issue-12').waitFor()

      await createSavedFilter(page, 'Broken', 'label:broken')
      await createSavedFilter(page, 'Ready', 'label:ready')

      const brokenHeader = page.locator('[data-testid^="saved-issue-filter-"]', { hasText: 'Broken' })
      const readyHeader = page.locator('[data-testid^="saved-issue-filter-"]', { hasText: 'Ready' })
      await brokenHeader.waitFor()
      await readyHeader.waitFor()
      await section.getByText('Simulated API failure').waitFor()

      // Ready suppresses #8 and #15, while Broken's error suppresses nothing (#7 and #12 stay visible).
      const readyFilterId = (await readyHeader.getAttribute('data-testid'))!.replace('saved-issue-filter-', '')
      await page.locator(`[data-testid="saved-filter-issue-8"][data-filter-id="${readyFilterId}"]`).waitFor()
      await expect.poll(async () => section.getByTestId('default-issues-count').innerText()).toBe('2')
      await section.getByTestId('issue-7').waitFor()
      await section.getByTestId('issue-12').waitFor()
      expect(await section.getByTestId('issue-8').count()).toBe(0)
      expect(await section.getByTestId('issue-15').count()).toBe(0)

      // Collapse Ready and relaunch: Ready starts collapsed, shows count 2, and still suppresses #8 and #15.
      await readyHeader.click()
      expect(await readyHeader.getAttribute('aria-expanded')).toBe('false')

      await app.close()
      app = null

      app = await launchApp({ openPath: fixture.dir, path: fixture.path('bin'), userDataDir })
      const relaunched = app.page
      await relaunched.getByTestId('repo-view').waitFor()
      await ensureSectionOpen(relaunched, 'issues')

      const relaunchedSection = relaunched.getByTestId('issues-section')
      const relaunchedReady = relaunched.locator('[data-testid^="saved-issue-filter-"]', { hasText: 'Ready' })
      await relaunchedReady.waitFor()
      expect(await relaunchedReady.getAttribute('aria-expanded')).toBe('false')
      await expect.poll(async () => relaunchedReady.locator('.og-side__count').innerText()).toBe('2')
      await expect.poll(async () => relaunchedSection.getByTestId('default-issues-count').innerText()).toBe('2')
      await relaunchedSection.getByTestId('issue-7').waitFor()
      await relaunchedSection.getByTestId('issue-12').waitFor()
      expect(await relaunchedSection.getByTestId('issue-8').count()).toBe(0)
      expect(await relaunchedSection.getByTestId('issue-15').count()).toBe(0)
    } finally {
      await app?.close()
      app = null
      await fs.rm(userDataDir, { recursive: true, force: true })
    }
  })
})
