import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { AI_KEY, configureAi, ensureSectionOpen, launchApp, openChanges, standInAi, waitFor, type AiForm, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

/** The two forms of AI endpoint the app speaks, each named for a test's title. */
const FORMS: readonly [AiForm, string][] = [
  ['openai', 'OpenAI-compatible'],
  ['anthropic', 'Anthropic'],
]

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

/** A control in the toolbar above the panels. Branch rows carry quick actions of the same names. */
const toolbar = (page: LaunchedApp['page']) => page.getByRole('toolbar', { name: 'Repository actions' })

async function open(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

/** Write a file in one of the fixture's folders, outside the app. */
async function writeIn(dir: string, file: string, content: string): Promise<void> {
  await fs.writeFile(path.join(dir, file), content)
}

/**
 * Edit a file outside the app and wait until the app lists it as an unstaged change. The list is in
 * the right panel, which is closed until the graph's WIP row is clicked, so this opens it.
 */
async function editOnDisk(page: LaunchedApp['page'], fixture: Fixture, file: string, content: string): Promise<void> {
  await fixture.write(file, content)
  await openChanges(page)
  await page.locator(`[data-testid="unstaged-files"] [data-file="${file}"]`).waitFor()
}

/** Stage everything and commit it through the commit panel. */
async function commit(page: LaunchedApp['page'], message: string): Promise<void> {
  await page.getByTestId('stage-all').click()
  await page.getByRole('textbox', { name: 'Commit summary' }).fill(message)
  await page.getByTestId('commit-button').click()
  await waitFor(() => page.getByTestId('graph-row').first().innerText(), (text) => text.includes(message), `the commit "${message}" on the graph`)
}

/** A repository with one commit pushed to a bare "origin", so it has an upstream. */
async function publishedFixture(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('a.txt', 'one\n')
    f.commit('First', '2026-11-01T10:00:00Z')
    await f.git(['init', '--bare', '-q', '-b', 'main', f.path('origin.git')])
    await f.git(['remote', 'add', 'origin', f.path('origin.git')])
    await f.git(['push', '-q', '-u', 'origin', 'main'])
  })
}

/** Two branches that changed the same line: merging them conflicts. */
async function conflictingFixture(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('shared.txt', 'the original line\n')
    f.commit('Base', '2026-11-01T10:00:00Z')
    await f.git(['checkout', '-q', '-b', 'feature/conflict'])
    await f.write('shared.txt', 'their line\n')
    f.commit('Change on the feature branch', '2026-11-02T10:00:00Z')
    await f.git(['checkout', '-q', 'main'])
    await f.write('shared.txt', 'our line\n')
    f.commit('Change on main', '2026-11-03T10:00:00Z')
  })
}

/**
 * Start merging the feature branch into main through the branch's menu, and open the working tree's
 * changes, where the conflicted files and the commit box for concluding the merge are.
 */
async function startMerge(page: LaunchedApp['page']): Promise<void> {
  await page.locator('[data-branch="feature/conflict"]').click({ button: 'right' })
  await page.getByRole('menuitem', { name: /Merge feature\/conflict into main/ }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText(/conflicts in 1 file/).waitFor()
  await dialog.getByRole('button', { name: 'Merge', exact: true }).click()
  await page.getByTestId('operation-banner').waitFor()
  await openChanges(page)
}

describe('working with remotes', () => {
  test('pushes a commit, then pulls one the remote received elsewhere', async () => {
    const fixture = await publishedFixture()
    const { page } = await open(fixture)
    const origin = fixture.path('origin.git')

    await editOnDisk(page, fixture, 'a.txt', 'two\n')
    await commit(page, 'Second')
    expect(fixture.gitIn(origin, ['log', '--format=%s', '-1']).trim()).toBe('First')

    // The branch is one commit ahead of its upstream until it is pushed.
    await expect.poll(() => page.locator('[data-branch="main"]').innerText()).toContain('↑1')
    await toolbar(page).getByRole('button', { name: 'Push', exact: true }).click()
    await waitFor(() => fixture.gitIn(origin, ['log', '--format=%s', '-1']).trim(), (text) => text === 'Second', 'the push to reach the remote')
    await expect.poll(() => page.locator('[data-branch="main"]').innerText()).not.toContain('↑')
    await page.locator('.og-toast', { hasText: 'Pushed main' }).waitFor()

    // Someone else pushes to the same remote from another clone.
    const other = fixture.path('other')
    fixture.gitIn(fixture.root, ['clone', '-q', origin, other])
    await writeIn(other, 'a.txt', 'three\n')
    fixture.gitIn(other, ['add', '-A'])
    fixture.gitIn(other, ['commit', '-q', '-m', 'Third'])
    fixture.gitIn(other, ['push', '-q', 'origin', 'main'])

    await toolbar(page).getByRole('button', { name: 'Pull options' }).click()
    await page.getByRole('menuitem', { name: 'Fetch origin' }).click()
    await expect.poll(() => page.locator('[data-branch="main"]').innerText()).toContain('↓1')
    await toolbar(page).getByRole('button', { name: 'Pull', exact: true }).click()
    await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (text) => text === 'Third', 'the pull to bring the commit in')
    await expect.poll(() => page.locator('[data-branch="main"]').innerText()).not.toMatch(/[↑↓]/)
    await page.locator('.og-toast', { hasText: 'Pulled origin/main' }).waitFor()
    expect(await fixture.read('a.txt')).toBe('three\n')
  })

  test('offers a force push when the remote has moved on', async () => {
    const fixture = await publishedFixture()
    const { page } = await open(fixture)
    const origin = fixture.path('origin.git')

    // The remote moves on while this clone is unaware of it.
    const other = fixture.path('other')
    fixture.gitIn(fixture.root, ['clone', '-q', origin, other])
    await writeIn(other, 'b.txt', 'b\n')
    fixture.gitIn(other, ['add', '-A'])
    fixture.gitIn(other, ['commit', '-q', '-m', 'Upstream work'])
    fixture.gitIn(other, ['push', '-q', 'origin', 'main'])

    await editOnDisk(page, fixture, 'c.txt', 'c\n')
    await commit(page, 'Local work')
    await toolbar(page).getByRole('button', { name: 'Push', exact: true }).click()

    const dialog = page.getByRole('dialog')
    await dialog.getByRole('heading', { name: 'Push rejected' }).waitFor()
    await dialog.getByRole('button', { name: 'Force push' }).click()
    await waitFor(
      () => fixture.gitIn(origin, ['rev-parse', 'HEAD']).trim(),
      (sha) => sha === fixture.git(['rev-parse', 'HEAD']).trim(),
      'the force push to make the remote match the local branch',
    )
  })

  test('pulls a remote branch into the current one from its menu', async () => {
    // `main` tracks `origin/main` and has a local commit; `feature` lives on the remote only.
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await f.git(['init', '--bare', '-q', '-b', 'main', f.path('origin.git')])
      await f.git(['remote', 'add', 'origin', f.path('origin.git')])
      await f.git(['push', '-q', '-u', 'origin', 'main'])
      await f.git(['checkout', '-q', '-b', 'feature'])
      await f.write('feature.txt', 'from the feature branch\n')
      f.commit('Feature work', '2026-11-02T10:00:00Z')
      await f.git(['push', '-q', 'origin', 'feature'])
      await f.git(['checkout', '-q', 'main'])
      await f.write('local.txt', 'local work\n')
      f.commit('Local work', '2026-11-03T10:00:00Z')
    })
    const { page, screenshot } = await open(fixture)
    const local = fixture.git(['rev-parse', 'main']).trim()
    const feature = fixture.git(['rev-parse', 'origin/feature']).trim()
    const upstream = fixture.git(['rev-parse', 'origin/main']).trim()

    await page.locator('[data-branch="origin/feature"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Pull origin/feature into main…' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('heading', { name: 'Pull "origin/feature" into "main"' }).waitFor()
    await screenshot('pull-branch')
    await dialog.getByRole('button', { name: 'Pull (merge)' }).click()

    // It is the feature branch that is merged in, not the upstream of `main`.
    await waitFor(() => fixture.git(['rev-parse', 'HEAD']).trim(), (sha) => sha !== local, 'the pull to merge the branch')
    expect(fixture.git(['log', '-1', '--format=%P']).trim().split(' ')).toEqual([local, feature])
    expect(await fixture.read('feature.txt')).toBe('from the feature branch\n')
    expect(await fixture.read('local.txt')).toBe('local work\n')
    // The upstream is left as it was.
    expect(fixture.git(['rev-parse', 'origin/main']).trim()).toBe(upstream)
    expect(fixture.git(['config', '--get', 'branch.main.merge']).trim()).toBe('refs/heads/main')
  })

  test('lists a remote\'s branches, but not the pointer to its default branch', async () => {
    const fixture = await publishedFixture()
    // A clone records which branch is the remote's default, as a symbolic ref named `origin/HEAD`.
    fixture.git(['remote', 'set-head', 'origin', '-a'])
    expect(fixture.git(['symbolic-ref', 'refs/remotes/origin/HEAD']).trim()).toBe('refs/remotes/origin/main')

    const { page, screenshot } = await open(fixture)
    await page.locator('[data-branch="origin/main"]').waitFor()
    await expect.poll(() => page.locator('[data-section="remote"]').innerText()).toContain('default')
    // The pointer itself is not a branch, so it gets no row and no menu...
    await expect.poll(() => page.locator('[data-branch="origin/HEAD"]').count()).toBe(0)
    // ...but the graph labels the default branch's commit with it, as the preferences ask. The
    // commit has more labels than fit, so this one may be folded into the "+N": it is there, if not shown.
    const label = page.locator('[data-ref-name="origin/HEAD"]')
    await label.waitFor({ state: 'attached' })
    expect(await label.getAttribute('data-ref-kind')).toBe('head')
    await screenshot('left-panel')
  })

  test('keeps uncommitted changes that conflict with a pull, and says where to find them', async () => {
    const fixture = await publishedFixture()
    const { page, screenshot } = await open(fixture)
    const origin = fixture.path('origin.git')

    // Someone else rewrites the first line and pushes it.
    const other = fixture.path('other')
    fixture.gitIn(fixture.root, ['clone', '-q', origin, other])
    await writeIn(other, 'a.txt', 'their line\n')
    fixture.gitIn(other, ['commit', '-q', '-am', 'Their work'])
    fixture.gitIn(other, ['push', '-q', 'origin', 'main'])

    // The same line is changed here, but not committed.
    await editOnDisk(page, fixture, 'a.txt', 'my line\n')
    const remote = fixture.gitIn(origin, ['rev-parse', 'HEAD']).trim()

    await toolbar(page).getByRole('button', { name: 'Pull', exact: true }).click()
    await waitFor(() => fixture.git(['rev-parse', 'HEAD']).trim(), (sha) => sha === remote, 'the pull to bring the commit in')

    // The pull itself is over. What is left is the saved change, conflicting with its result.
    await page.getByText('Your saved changes need attention').waitFor()
    await expect.poll(() => page.getByTestId('operation-banner').count()).toBe(0)
    const panel = page.getByTestId('commit-panel')
    await expect.poll(() => panel.innerText()).toContain('These files conflicted when saved changes were applied again')
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('UU a.txt')
    expect(fixture.git(['stash', 'list'])).toContain('autostash')
    await screenshot('stash-conflicts')

    // The merge tool shows the saved change as the other side. Leaving is only going back: nothing can be aborted.
    await page.locator('[data-testid="conflicted-files"] [data-file="a.txt"]').click()
    await page.getByTestId('merge-tool').waitFor()
    await expect.poll(() => page.getByTestId('merge-tool').innerText()).toContain('stashed changes')
    await page.getByTestId('merge-tool').getByRole('button', { name: 'Back', exact: true }).click()
    await expect.poll(() => page.getByTestId('merge-tool').count()).toBe(0)
    expect(fixture.git(['rev-parse', 'HEAD']).trim()).toBe(remote)

    // Keeping the pulled version resolves it.
    await page.locator('[data-testid="conflicted-files"] [data-file="a.txt"]').click()
    await page.getByTestId('take-ours').first().click()
    await page.getByTestId('merge-save').click()
    await waitFor(() => fixture.read('a.txt'), (text) => text === 'their line\n', 'the pulled line to be kept')
    await waitFor(() => fixture.git(['status', '--porcelain']).trim(), (status) => status === '', 'the conflict to be resolved')
  })
})

describe('merging and rebasing', () => {
  test('resolves a merge conflict in the merge tool and concludes the merge', async () => {
    const fixture = await conflictingFixture()
    const { page, screenshot } = await open(fixture)

    await startMerge(page)
    const banner = page.getByTestId('operation-banner')
    await expect.poll(() => banner.innerText()).toContain('Merge in progress')
    await expect.poll(() => page.getByTestId('commit-panel').innerText()).toContain('Conflicted Files')
    await screenshot('merge-conflicts')

    await page.getByTestId('resolve-conflicts').click()
    await page.getByTestId('merge-tool').waitFor()
    await screenshot('merge-tool')

    // Cmd/Ctrl+F inside the merge tool opens Output Find (not repo search), and Escape closes only Find.
    await page.keyboard.press('ControlOrMeta+f')
    await page.getByTestId('merge-find-bar').waitFor()
    await page.getByTestId('merge-find-input').fill('their')
    await expect.poll(() => page.getByTestId('merge-find-count').innerText()).toBe('1 of 1')
    await page.keyboard.press('Escape')
    await expect.poll(() => page.getByTestId('merge-find-bar').count()).toBe(0)
    expect(await page.getByTestId('merge-tool').count()).toBe(1)

    await page.getByTestId('take-theirs').first().click()
    await page.getByTestId('merge-save').click()

    await page.getByRole('textbox', { name: 'Commit summary' }).fill('Merge the feature branch')
    await page.getByTestId('commit-button').click()
    await expect.poll(() => page.getByTestId('operation-banner').count()).toBe(0)
    await waitFor(() => page.getByTestId('graph-row').first().innerText(), (text) => text.includes('Merge the feature branch'), 'the merge commit on the graph')

    expect(await fixture.read('shared.txt')).toBe('their line\n')
    expect(fixture.git(['log', '--merges', '--format=%s', '-1']).trim()).toBe('Merge the feature branch')
    expect(fixture.git(['rev-list', '--count', 'HEAD']).trim()).toBe('4')
  })

  test('completes a merge from the banner after conflicts resolve with no diff against HEAD', async () => {
    const fixture = await conflictingFixture()
    const { page } = await open(fixture)

    // Start the merge without opening the commit panel beforehand.
    await page.locator('[data-branch="feature/conflict"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Merge feature\/conflict into main/ }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByText(/conflicts in 1 file/).waitFor()
    await dialog.getByRole('button', { name: 'Merge', exact: true }).click()
    const banner = page.getByTestId('operation-banner')
    await banner.waitFor()

    // Resolve the conflict to match HEAD so the index has zero diff against HEAD.
    await page.getByTestId('resolve-conflicts').click()
    await page.getByTestId('merge-tool').waitFor()
    await page.getByTestId('take-ours').first().click()
    await page.getByTestId('merge-save').click()
    await expect.poll(() => page.getByTestId('merge-tool').count()).toBe(0)

    // The commit panel opens automatically with the clean-merge ready prompt and prefilled summary.
    const panel = page.getByTestId('commit-panel')
    await panel.waitFor()
    await expect.poll(() => panel.innerText()).toContain('Merge ready to commit')
    await expect.poll(() => page.getByTestId('commit-summary').inputValue()).toBe('Merge feature/conflict into main')

    // Closing the commit panel keeps the WIP row and banner completion actions reachable.
    await page.getByTestId('close-changes').click()
    await expect.poll(() => panel.count()).toBe(0)
    await expect.poll(() => page.getByTestId('graph-wip').innerText()).toContain('Merge ready to commit')
    await expect.poll(() => page.getByTestId('complete-merge').innerText()).toContain('Complete merge')
    await expect.poll(() => page.getByTestId('review-merge-commit').innerText()).toContain('Review & commit')

    // Clicking Review & commit reopens the commit panel and hides the secondary button.
    await page.getByTestId('review-merge-commit').click()
    await panel.waitFor()
    await expect.poll(() => page.getByTestId('review-merge-commit').count()).toBe(0)

    // Closing it again and clicking Complete merge finishes the two-parent merge commit.
    await page.getByTestId('close-changes').click()
    await page.getByTestId('complete-merge').click()
    await expect.poll(() => banner.count()).toBe(0)
    await expect.poll(() => page.getByTestId('graph-wip').count()).toBe(0)

    expect(fixture.git(['rev-list', '--count', 'HEAD']).trim()).toBe('4')
    expect(fixture.git(['log', '--merges', '--format=%s', '-1']).trim()).toBe('Merge feature/conflict into main')
    expect(fixture.git(['log', '-1', '--format=%P']).trim().split(' ').length).toBe(2)
    expect(await fixture.exists('.git/MERGE_HEAD')).toBe(false)
  })

  test('preserves partial conflict decisions when the window loses and regains focus', async () => {
    const mid = 'mid 1\nmid 2\nmid 3\nmid 4\nmid 5\nmid 6\nmid 7\nmid 8\n'
    const fixture = await createFixture(async (f) => {
      await f.write('shared.txt', `first base\n${mid}second base\n`)
      f.commit('Base', '2026-11-01T10:00:00Z')
      await f.git(['checkout', '-q', '-b', 'feature/conflict'])
      await f.write('shared.txt', `first theirs\n${mid}second theirs\n`)
      f.commit('Change on the feature branch', '2026-11-02T10:00:00Z')
      await f.git(['checkout', '-q', 'main'])
      await f.write('shared.txt', `first ours\n${mid}second ours\n`)
      f.commit('Change on main', '2026-11-03T10:00:00Z')
    })
    const { page } = await open(fixture)

    await startMerge(page)
    await page.getByTestId('resolve-conflicts').click()
    await page.getByTestId('merge-tool').waitFor()
    const counter = page.getByTestId('merge-counter')
    const output = page.getByTestId('merge-output')
    await expect.poll(() => counter.innerText()).toBe('0 of 2 conflicts resolved')

    // Resolve the first conflict, leaving the second open.
    await page.locator('[data-testid="take-ours"][data-conflict="0"]').click()
    await expect.poll(() => counter.innerText()).toBe('1 of 2 conflicts resolved')
    const afterFirst = await output.inputValue()
    expect(afterFirst).toContain('first ours\n')

    // Simulate losing and regaining window focus (which runs `refresh('refs')` and reloads `status`).
    await page.evaluate(() => {
      window.dispatchEvent(new Event('blur'))
      window.dispatchEvent(new Event('focus'))
    })
    await page.waitForTimeout(500)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.waitForTimeout(500)

    expect(await counter.innerText()).toBe('1 of 2 conflicts resolved')
    expect(await output.inputValue()).toBe(afterFirst)

    // Finish resolving the second conflict and save.
    await page.locator('[data-testid="take-theirs"][data-conflict="1"]').click()
    await expect.poll(() => counter.innerText()).toBe('2 of 2 conflicts resolved')
    await page.getByTestId('merge-save').click()
    await waitFor(() => fixture.read('shared.txt'), (text) => text === `first ours\n${mid}second theirs\n`, 'both conflict decisions saved')
  })

  test('aborts a conflicting merge and leaves the repository as it was', async () => {
    const fixture = await conflictingFixture()
    const { page } = await open(fixture)
    const before = fixture.git(['rev-parse', 'HEAD']).trim()

    // From the merge tool: once the merge is aborted, the graph takes over again.
    await startMerge(page)
    await page.getByTestId('resolve-conflicts').click()
    await page.getByTestId('merge-tool').waitFor()
    await page.getByTestId('merge-tool').getByRole('button', { name: 'Abort', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Abort merge' }).click()
    await expect.poll(() => page.getByTestId('operation-banner').count()).toBe(0)
    await page.getByTestId('graph-row').first().waitFor()
    await expect.poll(() => page.getByTestId('merge-tool').count()).toBe(0)

    // From the banner.
    await startMerge(page)
    await page.getByTestId('abort-operation').click()
    await page.getByRole('dialog').getByRole('button', { name: 'Abort merge' }).click()
    await expect.poll(() => page.getByTestId('operation-banner').count()).toBe(0)

    expect(fixture.git(['rev-parse', 'HEAD']).trim()).toBe(before)
    expect(await fixture.read('shared.txt')).toBe('our line\n')
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('')
  })

  test('keeps showing the branch while a rebase is stopped on a conflict, then resolves it and goes on', async () => {
    const fixture = await conflictingFixture()
    const { page, screenshot } = await open(fixture)
    // Replaying main's commit onto the feature branch's tip conflicts: both change the same line.
    const theirTip = fixture.git(['rev-parse', 'feature/conflict']).trim()
    await page.locator(`[data-testid="graph-row"][data-sha="${theirTip}"]`).click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Rebase main onto this commit/ }).click()
    await page.getByTestId('rebase-title').waitFor()
    await page.getByTestId('start-rebase').click()
    await expect.poll(() => page.getByTestId('operation-banner').innerText()).toContain('Rebase in progress')

    // HEAD is detached meanwhile, but the repository is still on its branch as far as the user is concerned.
    expect(fixture.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('HEAD')
    // The editor made way for the graph, which shows the state the rebase stopped in.
    await expect.poll(() => page.getByTestId('rebase-title').count()).toBe(0)
    await page.getByTestId('graph-row').first().waitFor()
    await expect.poll(() => page.locator('[data-branch="main"]').getAttribute('class')).toContain('og-ref--current')
    // The conflict is a change in the working tree, so its WIP row opens the commit panel.
    await openChanges(page)
    const panel = page.getByTestId('commit-panel')
    await expect.poll(() => panel.innerText()).not.toContain('Detached HEAD')
    await expect.poll(() => panel.locator('.og-commit__branch-name').innerText()).toBe('main')
    await screenshot('rebase-stopped')

    // Resolve the conflict in the merge tool, then let the rebase run to the end.
    // During a rebase "theirs" is the commit being replayed, so that keeps main's line.
    await page.getByTestId('resolve-conflicts').click()
    await page.getByTestId('merge-tool').waitFor()
    await page.getByTestId('take-theirs').first().click()
    await page.getByTestId('merge-save').click()
    await page.getByTestId('continue-operation').click()
    await expect.poll(() => page.getByTestId('operation-banner').count()).toBe(0)

    expect(fixture.git(['log', '--format=%s', '-3']).trim().split('\n')).toEqual(['Change on main', 'Change on the feature branch', 'Base'])
    expect(await fixture.read('shared.txt')).toBe('our line\n')
    expect(fixture.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main')
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('')
  })

  test('rebases interactively: squashes the last two commits into one', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', '1\n')
      f.commit('Base', '2026-11-01T10:00:00Z')
      await f.write('b.txt', '2\n')
      f.commit('Second', '2026-11-02T10:00:00Z')
      await f.write('c.txt', '3\n')
      f.commit('Third', '2026-11-03T10:00:00Z')
    })
    const { page, screenshot } = await open(fixture)
    const base = fixture.git(['rev-parse', 'HEAD~2']).trim()
    const third = fixture.git(['rev-parse', 'HEAD']).trim()

    await page.locator(`[data-testid="graph-row"][data-sha="${base}"]`).click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Rebase main onto this commit/ }).click()
    await page.getByTestId('rebase-title').waitFor()
    await screenshot('interactive-rebase')

    await page.getByLabel(`Action for ${third.slice(0, 7)}`).selectOption('squash')
    await page.getByTestId('start-rebase').click()

    await waitFor(() => fixture.git(['rev-list', '--count', 'HEAD']).trim(), (count) => count === '2', 'the two commits to become one')
    // Without a message of its own, a squash keeps both messages.
    expect(fixture.git(['log', '--format=%B', '-1'])).toMatch(/Second[\s\S]*Third/)
    expect(await fixture.read('b.txt')).toBe('2\n')
    expect(await fixture.read('c.txt')).toBe('3\n')
    await waitFor(() => page.getByTestId('graph-row').count(), (count) => count === 2, 'the graph to show two commits')
    await page.locator('.og-toast', { hasText: 'Rebased main' }).waitFor()
  })

  test('says a rebase changed nothing when the branch already sits on the commit and every commit is picked', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', '1\n')
      f.commit('Base', '2026-11-01T10:00:00Z')
      await f.write('b.txt', '2\n')
      f.commit('Second', '2026-11-02T10:00:00Z')
    })
    const { page } = await open(fixture)
    const base = fixture.git(['rev-parse', 'HEAD~1']).trim()
    const head = fixture.git(['rev-parse', 'HEAD']).trim()

    await page.locator(`[data-testid="graph-row"][data-sha="${base}"]`).click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Rebase main onto this commit/ }).click()
    await page.getByTestId('start-rebase').click()

    await page.locator('.og-toast', { hasText: 'Already up to date' }).waitFor()
    expect(fixture.git(['rev-parse', 'HEAD']).trim()).toBe(head)
    expect(await page.locator('.og-toast', { hasText: 'Rebased main' }).count()).toBe(0)
  })

  test('drops a commit with an interactive rebase, then undoes it', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', '1\n')
      f.commit('Base', '2026-11-01T10:00:00Z')
      await f.write('b.txt', '2\n')
      f.commit('Keep me', '2026-11-02T10:00:00Z')
      await f.write('c.txt', '3\n')
      f.commit('Drop me', '2026-11-03T10:00:00Z')
    })
    const { page } = await open(fixture)
    const keep = fixture.git(['rev-parse', 'HEAD~1']).trim()
    const head = fixture.git(['rev-parse', 'HEAD']).trim()

    await page.locator(`[data-testid="graph-row"][data-sha="${keep}"]`).click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Rebase main onto this commit/ }).click()
    await page.getByLabel(`Action for ${head.slice(0, 7)}`).selectOption('drop')
    await page.getByTestId('start-rebase').click()
    await waitFor(() => fixture.git(['rev-list', '--count', 'HEAD']).trim(), (count) => count === '2', 'the commit to be dropped')
    expect(await fixture.exists('c.txt')).toBe(false)

    await page.getByRole('button', { name: 'Undo' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Undo' }).click()
    await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (text) => text === 'Drop me', 'the dropped commit to come back')
    expect(await fixture.exists('c.txt')).toBe(true)
  })

  test('rebases interactively: a fixup folds a commit into the one above it and drops its message', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', '1\n')
      f.commit('Base', '2026-11-01T10:00:00Z')
      await f.write('b.txt', '2\n')
      f.commit('Second', '2026-11-02T10:00:00Z')
      await f.write('c.txt', '3\n')
      f.commit('Third', '2026-11-03T10:00:00Z')
    })
    const { page } = await open(fixture)
    const base = fixture.git(['rev-parse', 'HEAD~2']).trim()
    const third = fixture.git(['rev-parse', 'HEAD']).trim()

    await page.locator(`[data-testid="graph-row"][data-sha="${base}"]`).click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Rebase main onto this commit/ }).click()
    await page.getByLabel(`Action for ${third.slice(0, 7)}`).selectOption('fixup')
    await page.getByTestId('start-rebase').click()

    // One commit where there were two, with the first one's message alone: the fixup's is dropped.
    await waitFor(() => fixture.git(['rev-list', '--count', 'HEAD']).trim(), (count) => count === '2', 'the two commits to become one')
    // As git prints a message: its line, and the newline that ends the format's output.
    expect(fixture.git(['log', '--format=%B', '-1'])).toBe('Second\n\n')
    expect(await fixture.read('b.txt')).toBe('2\n')
    expect(await fixture.read('c.txt')).toBe('3\n')
    await waitFor(() => page.getByTestId('graph-row').count(), (count) => count === 2, 'the graph to show two commits')
  })

  test('rebases interactively: a reword gives a commit a new message and nothing else changes, and undo brings the old one back', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', '1\n')
      f.commit('Base', '2026-11-01T10:00:00Z')
      await f.write('b.txt', '2\n')
      f.commit('Second', '2026-11-02T10:00:00Z')
      await f.write('c.txt', '3\n')
      f.commit('Third', '2026-11-03T10:00:00Z')
    })
    const { page } = await open(fixture)
    const base = fixture.git(['rev-parse', 'HEAD~2']).trim()
    const second = fixture.git(['rev-parse', 'HEAD~1']).trim()
    const third = fixture.git(['rev-parse', 'HEAD']).trim()

    await page.locator(`[data-testid="graph-row"][data-sha="${base}"]`).click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Rebase main onto this commit/ }).click()
    // A reword asks for the message as the plan is made.
    await page.getByLabel(`Action for ${third.slice(0, 7)}`).selectOption('reword')
    const message = page.getByLabel(`Message for ${third.slice(0, 7)}`)
    await message.waitFor()
    await message.fill('Third, put another way')
    await page.getByTestId('start-rebase').click()

    // The same commits, by content and number, with the one message changed; the commit before it untouched.
    await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (subject) => subject === 'Third, put another way', 'the commit to be reworded')
    expect(fixture.git(['rev-list', '--count', 'HEAD']).trim()).toBe('3')
    expect(fixture.git(['rev-parse', 'HEAD~1']).trim()).toBe(second)
    expect(fixture.git(['log', '--format=%s', '-1', 'HEAD~1']).trim()).toBe('Second')
    expect(await fixture.read('c.txt')).toBe('3\n')
    expect(fixture.git(['show', '--format=', '--name-only', 'HEAD']).trim()).toBe('c.txt')

    // And undoing it brings the old message back.
    await page.getByRole('button', { name: 'Undo' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Undo' }).click()
    await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (subject) => subject === 'Third', 'the old message to come back')
  })

  test('rebases interactively: stops at a commit so it can be amended, then goes on with what was made of it', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', '1\n')
      f.commit('Base', '2026-11-01T10:00:00Z')
      await f.write('b.txt', '2\n')
      f.commit('Second', '2026-11-02T10:00:00Z')
      await f.write('c.txt', '3\n')
      f.commit('Third', '2026-11-03T10:00:00Z')
    })
    const { page } = await open(fixture)
    const base = fixture.git(['rev-parse', 'HEAD~2']).trim()
    const second = fixture.git(['rev-parse', 'HEAD~1']).trim()
    const third = fixture.git(['rev-parse', 'HEAD']).trim()

    await page.locator(`[data-testid="graph-row"][data-sha="${base}"]`).click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Rebase main onto this commit/ }).click()
    await page.getByLabel(`Action for ${third.slice(0, 7)}`).selectOption('edit')
    await page.getByTestId('start-rebase').click()

    // Paused at that commit, with it in the working tree, as the banner says; not a failure, and not a conflict.
    const banner = page.getByTestId('operation-banner')
    await expect.poll(() => banner.innerText()).toContain('paused so the commit can be edited')
    expect(await page.getByTestId('resolve-conflicts').count()).toBe(0)
    expect(fixture.git(['rev-parse', 'HEAD']).trim()).toBe(third)
    expect(await fixture.read('c.txt')).toBe('3\n')

    // Amended where it stopped: a file added to it, under a message of its own.
    await editOnDisk(page, fixture, 'd.txt', '4\n')
    await page.getByRole('checkbox', { name: 'Amend previous commit' }).check()
    const message = page.getByRole('textbox', { name: 'Commit summary' })
    await expect.poll(() => message.inputValue()).toBe('Third')
    await page.getByTestId('stage-all').click()
    await message.fill('Third, with a file of its own')
    await page.getByTestId('commit-button').click()
    await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (subject) => subject === 'Third, with a file of its own', 'the commit to be amended')

    // Gone on with: the rebase ends with the amended commit in the third one's place, and nothing after it.
    await page.getByTestId('continue-operation').click()
    await expect.poll(() => banner.count()).toBe(0)
    expect(fixture.git(['rev-list', '--count', 'HEAD']).trim()).toBe('3')
    expect(fixture.git(['rev-parse', 'HEAD~1']).trim()).toBe(second)
    expect(fixture.git(['show', '--format=', '--name-only', 'HEAD']).split('\n').filter(Boolean).sort()).toEqual(['c.txt', 'd.txt'])
    expect(fixture.git(['rev-parse', 'HEAD']).trim()).not.toBe(third)
    expect(await fixture.read('d.txt')).toBe('4\n')
  })

  for (const [form, named] of FORMS) {
    test(`suggests how to resolve a conflicted file from the AI endpoint, through the ${named} form, to be read, edited and saved as the resolution`, async () => {
      const fixture = await conflictingFixture()
      const endpoint = await standInAi((prompt) => (prompt.includes('Resolve this conflict') ? 'our line\ntheir line\n' : ''), form)
      try {
        const { page } = await open(fixture)
        await configureAi(page, endpoint.url, 'stand-in', form, AI_KEY)
        await startMerge(page)
        await page.getByTestId('resolve-conflicts').click()
        await page.getByTestId('merge-tool').waitFor()
        await page.getByTestId('merge-suggest').click()
        // The proposal is in the result, where it can be edited before it is saved.
        const output = page.getByTestId('merge-output')
        // Whole, its last line ending too: a file's content is not trimmed about as a message is.
        await expect.poll(() => output.inputValue()).toBe('our line\ntheir line\n')
        await expect.poll(() => page.getByTestId('merge-counter').innerText()).toBe('1 of 1 conflicts resolved')
        const resolvedBadge = page.locator('[data-testid="resolved-region"][data-conflict="0"]')
        await resolvedBadge.waitFor()
        expect(await resolvedBadge.innerText()).toContain('AI')
        expect(await page.locator('.og-merge-row--resolved').count()).toBe(2)
        expect(await page.getByTestId('merge-tool').getByRole('button', { name: 'Undo' }).isDisabled()).toBe(false)
        // Asked with the file as it stands, its conflict markers and all.
        expect(endpoint.asked[0].prompt).toContain('<<<<<<<')
        expect(endpoint.asked[0].prompt).toContain('our line')
        expect(endpoint.asked[0].prompt).toContain('their line')

        // Saved as the resolution, and the merge concluded with it.
        await page.getByTestId('merge-save').click()
        await page.getByTestId('merge-tool').waitFor({ state: 'detached' })
        expect(await fixture.read('shared.txt')).toBe('our line\ntheir line\n')
        await page.getByRole('textbox', { name: 'Commit summary' }).fill('Merge the feature branch')
        await expect.poll(() => page.getByTestId('commit-button').isDisabled()).toBe(false)
        await page.getByTestId('commit-button').click()
        await expect.poll(() => page.getByTestId('operation-banner').count()).toBe(0)
        expect(await fixture.read('shared.txt')).toBe('our line\ntheir line\n')
        expect(fixture.git(['log', '--merges', '--format=%s', '-1']).trim()).toBe('Merge the feature branch')
        // Each request in the form the endpoint has, none in the other one's.
        expect(endpoint.violations()).toEqual([])
      } finally {
        await endpoint.close()
      }
    })
  }

  test('offers to stash uncommitted changes a merge would overwrite, then applies them again', async () => {
    // Each side changes `shared.txt`, in lines far enough apart to merge cleanly.
    const fixture = await createFixture(async (f) => {
      await f.write('shared.txt', 'line one\nline two\nline three\nline four\n')
      f.commit('Base', '2026-11-01T10:00:00Z')
      await f.git(['checkout', '-q', '-b', 'feature'])
      await f.write('shared.txt', 'FEATURE\nline two\nline three\nline four\n')
      f.commit('Feature work', '2026-11-02T10:00:00Z')
      await f.git(['checkout', '-q', 'main'])
      await f.write('main.txt', 'main\n')
      f.commit('Main work', '2026-11-03T10:00:00Z')
    })
    const { page, screenshot } = await open(fixture)
    const before = fixture.git(['rev-parse', 'HEAD']).trim()
    await editOnDisk(page, fixture, 'shared.txt', 'line one\nline two\nline three\nLOCAL\n')

    await page.locator('[data-branch="feature"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Merge feature into main/ }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Merge', exact: true }).click()
    const ask = page.getByRole('dialog')
    await ask.getByRole('heading', { name: 'Uncommitted changes are in the way' }).waitFor()
    await screenshot('stash-and-continue')
    await ask.getByRole('button', { name: 'Stash and continue' }).click()

    // The merge went through, and the local change came back on top of it.
    await waitFor(() => fixture.git(['rev-parse', 'HEAD']).trim(), (sha) => sha !== before, 'the merge to complete')
    expect(fixture.git(['log', '--merges', '--format=%s', '-1']).trim()).toBe('Merge feature into main')
    expect(await fixture.read('shared.txt')).toBe('FEATURE\nline two\nline three\nLOCAL\n')
    expect(fixture.git(['stash', 'list']).trim()).toBe('')
    // The change is back as it was: unstaged.
    expect(fixture.git(['status', '--porcelain'])).toBe(' M shared.txt\n')
  })

  test('reverts a merge commit after asking which side to keep', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('base.txt', 'base\n')
      f.commit('Base', '2026-11-01T10:00:00Z')
      await f.git(['checkout', '-q', '-b', 'feature'])
      await f.write('feature.txt', 'feature\n')
      f.commit('Feature work', '2026-11-02T10:00:00Z')
      await f.git(['checkout', '-q', 'main'])
      await f.write('main.txt', 'main\n')
      f.commit('Main work', '2026-11-03T10:00:00Z')
      await f.git(['merge', '-q', '--no-ff', '-m', 'Merge feature', 'feature'])
    })
    const { page, screenshot } = await open(fixture)
    const merge = fixture.git(['rev-parse', 'HEAD']).trim()
    const parents = fixture.git(['rev-parse', 'HEAD^1', 'HEAD^2']).trim().split('\n')

    const revert = async (keep: number) => {
      await page.locator(`[data-testid="graph-row"][data-sha="${merge}"]`).click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Revert commit' }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('heading', { name: 'Revert "Merge feature"' }).waitFor()
      if (keep === 1) await screenshot('revert-merge')
      await dialog.getByRole('button', { name: `Keep parent ${keep} · ${parents[keep - 1].slice(0, 7)}` }).click()
      // One more revert commit than before, with nothing left to do.
      await waitFor(
        () => fixture.git(['log', '--format=%s', '-20']),
        (log) => log.split('\n').filter((subject) => subject.startsWith('Revert "Merge feature"')).length === keep,
        `the revert keeping parent ${keep}`,
      )
    }

    // The first parent is main's side: keeping it undoes what the merge brought in from feature.
    await revert(1)
    expect(await fixture.exists('feature.txt')).toBe(false)
    expect(await fixture.read('main.txt')).toBe('main\n')

    // The second is feature's side: keeping it undoes what main had brought to the merge.
    await revert(2)
    expect(await fixture.exists('main.txt')).toBe(false)
  })

  test('goes on cherry-picking when one of the selected commits has nothing to apply', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('base.txt', 'base\n')
      f.commit('Base', '2026-11-01T10:00:00Z')
      await f.write('a.txt', 'a\n')
      f.commit('Add a', '2026-11-02T10:00:00Z')
      await f.write('b.txt', 'b\n')
      f.commit('Add b', '2026-11-03T10:00:00Z')
      // The branch picked onto already has the change of "Add a".
      await f.git(['checkout', '-q', '-b', 'other', 'main~2'])
      await f.write('a.txt', 'a\n')
      f.commit('Same change', '2026-11-04T10:00:00Z')
    })
    const { page } = await open(fixture)
    const addA = fixture.git(['rev-parse', 'main~1']).trim()
    const addB = fixture.git(['rev-parse', 'main']).trim()
    const row = (sha: string) => page.locator(`[data-testid="graph-row"][data-sha="${sha}"]`)
    const toggle = process.platform === 'darwin' ? 'Meta' : 'Control'

    // Clicking with the modifier selects without opening the commit.
    await row(addA).click({ modifiers: [toggle] })
    await row(addB).click({ modifiers: [toggle] })
    await row(addB).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Cherry-pick 2 commits' }).click()

    await page.getByText('A commit had nothing to apply').waitFor()
    expect(fixture.git(['log', '--format=%s', '-3']).trim().split('\n')).toEqual(['Add b', 'Same change', 'Base'])
    expect(await fixture.read('b.txt')).toBe('b\n')
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('')
  })
})

describe('stashes, tags and worktrees', () => {
  test('stashes uncommitted changes and pops them back', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First')
    })
    const { page } = await open(fixture)
    await editOnDisk(page, fixture, 'a.txt', 'two\n')

    await toolbar(page).getByRole('button', { name: 'Stash', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect.poll(() => dialog.getByLabel('Message').inputValue()).not.toBe('')
    await dialog.getByRole('button', { name: 'Stash', exact: true }).click()

    await expect.poll(() => page.getByTestId('unstaged-files').count()).toBe(0)
    expect(await fixture.read('a.txt')).toBe('one\n')
    await ensureSectionOpen(page, 'stash')
    const stash = page.locator('[data-stash="0"]')
    await stash.waitFor()

    await stash.hover()
    await stash.getByRole('button', { name: 'Pop stash' }).click()
    await page.locator(`[data-testid="unstaged-files"] [data-file="a.txt"]`).waitFor()
    expect(await fixture.read('a.txt')).toBe('two\n')
    await expect.poll(() => page.locator('[data-stash="0"]').count()).toBe(0)
  })

  test('tags the current commit from the commit view', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First')
    })
    const { page } = await open(fixture)

    await page.getByTestId('graph-row').first().click()
    await page.getByTestId('commit-title').waitFor()
    await page.getByRole('button', { name: 'Tag', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Tag name').fill('v1.0.0')
    await dialog.getByLabel('Message').fill('First release')
    await dialog.getByRole('button', { name: 'Create tag' }).click()

    await ensureSectionOpen(page, 'tags')
    await page.locator('[data-tag="v1.0.0"]').waitFor()
    // A message makes it an annotated tag.
    expect(fixture.git(['cat-file', '-t', 'v1.0.0']).trim()).toBe('tag')
    expect(fixture.git(['tag', '-l']).trim()).toBe('v1.0.0')
  })

  test('annotates a lightweight tag from its label in the graph', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First')
    })
    fixture.git(['tag', 'v1.0.0'])
    const sha = fixture.git(['rev-parse', 'HEAD']).trim()
    const { page } = await open(fixture)

    await page.locator('[data-ref-kind="tag"][data-ref-name="v1.0.0"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Annotate v1.0.0…' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Message').fill('First release')
    await dialog.getByRole('button', { name: 'Annotate tag' }).click()

    await waitFor(() => fixture.git(['cat-file', '-t', 'v1.0.0']).trim(), (type) => type === 'tag', 'the tag to become annotated')
    expect(fixture.git(['rev-parse', 'v1.0.0^{commit}']).trim()).toBe(sha)
  })

  test('adds a linked worktree and opens it in a tab', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First')
    })
    const { page } = await open(fixture)

    await page.getByRole('button', { name: 'Add worktree' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('textbox', { name: 'Folder' }).fill(fixture.path('wt'))
    await dialog.getByLabel('New branch name').fill('feature/work tree')
    // A space cannot be in a branch name, so it becomes a dash as it is typed.
    expect(await dialog.getByLabel('New branch name').inputValue()).toBe('feature/work-tree')
    await dialog.getByRole('button', { name: 'Add worktree' }).click()

    await waitFor(() => fixture.git(['worktree', 'list']).split('\n').filter(Boolean).length, (count) => count === 2, 'the worktree to be created')
    expect(fixture.git(['worktree', 'list'])).toContain('feature/work-tree')
    // The worktree replaces the repository tab in place.
    const realWt = await fs.realpath(fixture.path('wt'))
    await page.locator(`[data-tab-id="repo:${realWt}"]`).waitFor()
    await expect.poll(() => page.getByTestId('toolbar-worktree').getAttribute('aria-label')).toBe('worktree: wt')
    await expect.poll(() => page.getByTestId('toolbar-branch').getAttribute('aria-label')).toBe('branch: feature/work-tree')
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(1)
  })
})

describe('graph interactions', () => {
  test('the fuzzy finder jumps to a branch', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First')
      await f.git(['checkout', '-q', '-b', 'feature/greeting'])
      await f.write('greet.txt', 'hi\n')
      f.commit('Greet', '2026-11-02T10:00:00Z')
      await f.git(['checkout', '-q', 'main'])
    })
    const { page } = await open(fixture)

    await page.keyboard.press('Meta+p')
    await page.locator('.og-fuzzy__input').fill('greet')
    await page.getByRole('dialog', { name: 'Fuzzy finder' }).getByRole('option', { name: /feature\/greeting/ }).click()
    await waitFor(() => fixture.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim(), (name) => name === 'feature/greeting', 'the checkout')
    await expect.poll(() => page.locator('[data-branch="feature/greeting"]').getAttribute('class')).toContain('og-ref--current')
  })

  test('dragging a branch onto another fast-forwards it', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('Base', '2026-11-01T10:00:00Z')
      await f.git(['checkout', '-q', '-b', 'feature'])
      await f.write('b.txt', 'two\n')
      f.commit('Feature work', '2026-11-02T10:00:00Z')
      await f.git(['checkout', '-q', 'main'])
    })
    const { page } = await open(fixture)
    const tip = fixture.git(['rev-parse', 'feature']).trim()

    const pill = (name: string) => page.locator(`[data-testid="graph-row"] [data-ref-name="${name}"]`)
    const from = await pill('feature').boundingBox()
    const onto = await pill('main').boundingBox()
    if (!from || !onto) throw new Error('The branch labels are not on screen')
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(from.x + from.width / 2 + 6, from.y + 2)
    await page.mouse.move(onto.x + onto.width / 2, onto.y + onto.height / 2, { steps: 8 })
    await page.mouse.up()

    // Several actions are possible, so the drop offers a menu.
    await page.getByRole('menuitem', { name: 'Fast-forward main to feature' }).click()
    await waitFor(() => fixture.git(['rev-parse', 'main']).trim(), (sha) => sha === tip, 'main to be fast-forwarded')
    expect(await fixture.read('b.txt')).toBe('two\n')
  })
})

describe('committing and pushing, searching, and a tag on the remote', () => {
  test('commits and pushes in one go from the commit panel', async () => {
    const fixture = await publishedFixture()
    const { page } = await open(fixture)
    await editOnDisk(page, fixture, 'a.txt', 'two\n')
    await page.getByTestId('stage-all').click()
    await page.getByRole('textbox', { name: 'Commit summary' }).fill('Second')
    // "Push after committing", under the message, turns the button into one that does both.
    await page.getByRole('checkbox', { name: 'Push after committing' }).check()
    const commit = page.getByTestId('commit-button')
    await expect.poll(() => commit.innerText()).toBe('Commit Changes to 1 File and Push')
    await commit.click()
    await waitFor(() => fixture.gitIn(fixture.path('origin.git'), ['log', '--format=%s', '-1']).trim(), (subject) => subject === 'Second', 'the commit to reach the remote')
    // In step with its upstream afterwards, with nothing left to commit.
    expect(fixture.git(['status', '--porcelain', '-b']).split('\n')[0]).toBe('## main...origin/main')
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('')
  })

  test('searches the commit history by dimming non-matches and navigating results', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('Add the first file', '2026-11-01T10:00:00Z')
      await f.write('b.txt', 'two\n')
      f.commit('Add the second file', '2026-11-01T11:00:00Z')
      await f.write('c.txt', 'three\n')
      f.commit('Fix the answer', '2026-11-01T12:00:00Z')
    })
    const { page } = await open(fixture)
    const search = page.getByRole('textbox', { name: 'Search commits' })
    const rows = page.getByTestId('graph-row')
    const matchedRows = page.locator('[data-testid="graph-row"][data-search-match="true"]')
    const dimmedRows = page.locator('[data-testid="graph-row"][data-search-match="false"].og-graph-row--dimmed')
    const primaryRow = page.locator('[data-testid="graph-row"].og-graph-row--primary')
    const summary = page.getByTestId('search-summary')
    const prevBtn = page.getByTestId('graph-search-prev')
    const nextBtn = page.getByTestId('graph-search-next')
    const autoToggle = page.getByTestId('graph-auto-toggle')
    const searchNav = page.getByTestId('graph-search-nav')
    expect(await rows.count()).toBe(3)

    // With an empty search box, the Auto chip sits right next to it with the bar's ~8px gap (no dead space).
    const initialSearchBox = await search.boundingBox()
    const initialAutoBox = await autoToggle.boundingBox()
    expect(initialSearchBox).not.toBeNull()
    expect(initialAutoBox).not.toBeNull()
    const initialGap = initialAutoBox!.x - (initialSearchBox!.x + initialSearchBox!.width)
    expect(initialGap).toBeGreaterThan(0)
    expect(initialGap).toBeLessThanOrEqual(16)

    // Matching keeps the full graph visible, dims non-matches, focuses the first match, and allows Up/Down & Enter navigation.
    await search.fill('Add the')
    await expect.poll(() => rows.count()).toBe(3)
    await expect.poll(() => matchedRows.count()).toBe(2)
    await expect.poll(() => dimmedRows.count()).toBe(1)
    expect(await dimmedRows.first().innerText()).toContain('Fix the answer')
    await expect.poll(() => summary.innerText()).toBe('1 of 2')
    await expect.poll(() => primaryRow.innerText()).toContain('Add the second file')

    // While searching, the nav controls sit adjacent to the search box and Auto sits adjacent to nav.
    const activeSearchBox = await search.boundingBox()
    const navBox = await searchNav.boundingBox()
    const activeAutoBox = await autoToggle.boundingBox()
    expect(activeSearchBox).not.toBeNull()
    expect(navBox).not.toBeNull()
    expect(activeAutoBox).not.toBeNull()
    const searchToNavGap = navBox!.x - (activeSearchBox!.x + activeSearchBox!.width)
    const navToAutoGap = activeAutoBox!.x - (navBox!.x + navBox!.width)
    expect(searchToNavGap).toBeGreaterThan(0)
    expect(searchToNavGap).toBeLessThanOrEqual(16)
    expect(navToAutoGap).toBeGreaterThan(0)
    expect(navToAutoGap).toBeLessThanOrEqual(16)

    // Next arrow moves to 2 of 2, then wraps back to 1 of 2; Prev wraps to 2 of 2.
    await nextBtn.click()
    await expect.poll(() => summary.innerText()).toBe('2 of 2')
    await expect.poll(() => primaryRow.innerText()).toContain('Add the first file')
    await nextBtn.click()
    await expect.poll(() => summary.innerText()).toBe('1 of 2')
    await expect.poll(() => primaryRow.innerText()).toContain('Add the second file')
    await prevBtn.click()
    await expect.poll(() => summary.innerText()).toBe('2 of 2')
    await expect.poll(() => primaryRow.innerText()).toContain('Add the first file')

    // Enter / Shift+Enter inside the search box also navigate results.
    await search.focus()
    await page.keyboard.press('Enter')
    await expect.poll(() => summary.innerText()).toBe('1 of 2')
    await page.keyboard.press('Shift+Enter')
    await expect.poll(() => summary.innerText()).toBe('2 of 2')

    // Single case-insensitive match.
    await search.fill('ANSWER')
    await expect.poll(() => summary.innerText()).toBe('1 of 1')
    await expect.poll(() => matchedRows.count()).toBe(1)
    await expect.poll(() => dimmedRows.count()).toBe(2)
    await expect.poll(() => primaryRow.innerText()).toContain('Fix the answer')

    // Nothing matches: all rows dim and navigation arrows are disabled.
    await search.fill('nothing like this')
    await expect.poll(() => rows.count()).toBe(3)
    await expect.poll(() => matchedRows.count()).toBe(0)
    await expect.poll(() => dimmedRows.count()).toBe(3)
    await expect.poll(() => summary.innerText()).toBe('No matches')
    expect(await prevBtn.isDisabled()).toBe(true)
    expect(await nextBtn.isDisabled()).toBe(true)

    // Cleared, dimming and search summary are gone.
    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect.poll(() => rows.count()).toBe(3)
    await expect.poll(() => page.locator('[data-search-match]').count()).toBe(0)
    expect(await page.getByTestId('search-summary').count()).toBe(0)

    const clearedSearchBox = await search.boundingBox()
    const clearedAutoBox = await autoToggle.boundingBox()
    expect(clearedSearchBox).not.toBeNull()
    expect(clearedAutoBox).not.toBeNull()
    const clearedGap = clearedAutoBox!.x - (clearedSearchBox!.x + clearedSearchBox!.width)
    expect(clearedGap).toBeGreaterThan(0)
    expect(clearedGap).toBeLessThanOrEqual(16)
  })

  test('focuses matching commits across worktrees even when the graph is scrolled down', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('base.txt', '0\n')
      f.commit('Initial base commit', '2026-10-01T10:00:00Z')
    })
    // A linked worktree holding a commit on its own branch.
    const wtDir = fixture.path('repo.worktrees/linked-feature')
    fixture.git(['worktree', 'add', '-b', 'linked-feature', wtDir])
    await fs.writeFile(path.join(wtDir, 'linked.txt'), 'from linked worktree\n')
    fixture.gitIn(wtDir, ['add', '-A'])
    fixture.git(['-C', wtDir, 'commit', '-m', 'Let a worktree commit be found'], {
      GIT_AUTHOR_DATE: '2026-10-02T10:00:00Z',
      GIT_COMMITTER_DATE: '2026-10-02T10:00:00Z',
    })
    const linkedSha = fixture.gitIn(wtDir, ['rev-parse', 'HEAD']).trim()

    // Enough newer commits on main that the graph scrolls well past one viewport.
    for (let i = 1; i <= 45; i++) {
      await fixture.write('count.txt', `${i}\n`)
      const day = String(Math.min(i, 28)).padStart(2, '0')
      const hour = String(i % 24).padStart(2, '0')
      fixture.commit(`Main commit ${i}`, `2026-11-${day}T${hour}:00:00Z`)
    }
    // Leave main dirty too: WIP row stays visible and dims while search is active.
    await fixture.write('count.txt', 'dirty\n')

    const { page } = await open(fixture)
    const scroller = page.getByTestId('commit-graph')
    const search = page.getByRole('textbox', { name: 'Search commits' })
    const summary = page.getByTestId('search-summary')
    const wipRow = page.getByTestId('graph-wip')
    const primaryRow = page.locator('[data-testid="graph-row"].og-graph-row--primary')

    // Scroll to the top first, then search for a commit near the bottom to verify auto-reveal into view.
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(0)
    await search.fill('Let a worktree')
    await expect.poll(() => summary.innerText()).toBe('1 of 1')
    await expect.poll(() => primaryRow.innerText()).toContain('Let a worktree commit be found')
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(500)
    expect(await primaryRow.isVisible()).toBe(true)

    // Scroll back up to verify the WIP row stays visible and dimmed during search.
    await scroller.evaluate((el) => {
      el.scrollTop = 0
    })
    await wipRow.waitFor()
    expect(await wipRow.getAttribute('class')).toContain('og-graph-row--dimmed')
    expect(await wipRow.getAttribute('data-search-match')).toBe('false')

    // The summary text and navigation controls must stay clear of the search input box.
    const searchBox = (await search.boundingBox())!
    const summaryBox = (await summary.boundingBox())!
    expect(summaryBox.x).toBeGreaterThan(searchBox.x + searchBox.width)

    // Searching by abbreviated SHA finds and focuses the commit too.
    await search.fill(linkedSha.slice(0, 7))
    await expect.poll(() => summary.innerText()).toBe('1 of 1')
    await expect.poll(() => primaryRow.innerText()).toContain('Let a worktree commit be found')

    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect.poll(() => page.locator('[data-search-match]').count()).toBe(0)
    await scroller.evaluate((el) => {
      el.scrollTop = 0
    })
    await wipRow.waitFor()
    await expect.poll(() => wipRow.getAttribute('class')).not.toContain('og-graph-row--dimmed')
  })

  test('searches commits by username, email, and commit hash with glob and regex expressions', async () => {
    let secondSha = ''
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('Add the first file', '2026-11-01T10:00:00Z', ['Ada Lovelace', 'ada@analytical.org'])
      await f.write('b.txt', 'two\n')
      secondSha = f.commit('Add the second file', '2026-11-01T11:00:00Z', ['Bob Builder', 'bob@builders.dev'])
      await f.write('c.txt', 'three\n')
      f.commit('Fix the third file', '2026-11-01T12:00:00Z', ['Grace Hopper', 'grace@navy.mil'])
    })
    const { page } = await open(fixture)
    const search = page.getByRole('textbox', { name: 'Search commits' })
    const rows = page.getByTestId('graph-row')
    const matchedRows = page.locator('[data-testid="graph-row"][data-search-match="true"]')
    const dimmedRows = page.locator('[data-testid="graph-row"][data-search-match="false"].og-graph-row--dimmed')
    const primaryRow = page.locator('[data-testid="graph-row"].og-graph-row--primary')
    const summary = page.getByTestId('search-summary')
    expect(await rows.count()).toBe(3)

    // Username search
    await search.fill('Bob Builder')
    await expect.poll(() => matchedRows.count()).toBe(1)
    await expect.poll(() => primaryRow.innerText()).toContain('Add the second file')

    // Email search
    await search.fill('grace@navy.mil')
    await expect.poll(() => matchedRows.count()).toBe(1)
    await expect.poll(() => primaryRow.innerText()).toContain('Fix the third file')

    // Commit hash substring and glob prefix
    await search.fill(secondSha.slice(0, 7))
    await expect.poll(() => matchedRows.count()).toBe(1)
    await expect.poll(() => primaryRow.innerText()).toContain('Add the second file')

    await search.fill(`${secondSha.slice(0, 5)}*`)
    await expect.poll(() => matchedRows.count()).toBe(1)
    await expect.poll(() => primaryRow.innerText()).toContain('Add the second file')

    // Glob expression with negation
    await search.fill('Add* !bob')
    await expect.poll(() => matchedRows.count()).toBe(1)
    await expect.poll(() => primaryRow.innerText()).toContain('Add the first file')

    // Glob matching email domain
    await search.fill('*@navy.mil')
    await expect.poll(() => matchedRows.count()).toBe(1)
    await expect.poll(() => primaryRow.innerText()).toContain('Fix the third file')

    // Inline regex literal with multiple matches
    await search.fill('/second|third/i')
    await expect.poll(() => matchedRows.count()).toBe(2)
    await expect.poll(() => summary.innerText()).toBe('1 of 2')

    // Explicit regex mode toggle & invalid regex error feedback
    await page.getByTestId('graph-search-regex').click()
    await search.fill('^(Add|Fix).*file$')
    await expect.poll(() => matchedRows.count()).toBe(3)
    await expect.poll(() => summary.innerText()).toBe('1 of 3')

    await search.fill('[unclosed')
    await page.getByTestId('graph-search-error').waitFor()
    expect(await page.getByTestId('graph-search-error').innerText()).toContain('Invalid regular expression')
    expect(await search.inputValue()).toBe('[unclosed')
    expect(await rows.count()).toBe(3)
    await expect.poll(() => dimmedRows.count()).toBe(3)
    expect(await page.getByTestId('graph-search-prev').count()).toBe(0)
    expect(await page.getByTestId('graph-search-next').count()).toBe(0)

    // Recover when cleared
    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect.poll(() => rows.count()).toBe(3)
    await expect.poll(() => page.locator('[data-search-match]').count()).toBe(0)
    expect(await page.getByTestId('graph-search-error').count()).toBe(0)
  })

  test('gives a remote branch label in the graph the remote branch menu', async () => {
    const fixture = await publishedFixture()
    // A commit ahead of origin/main puts origin/main on a label of its own.
    await fixture.write('a.txt', 'two\n')
    fixture.commit('Second', '2026-11-02T10:00:00Z')
    const { page } = await open(fixture)

    await page.locator('[data-ref-kind="remote"][data-ref-name="origin/main"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Delete on remote…' }).waitFor()
    expect(await page.getByRole('menuitem', { name: 'Rename branch…' }).count()).toBe(0)
  })

  test('pushes a tag to the remote, and deletes the local one after asking whether to delete it there too', async () => {
    const fixture = await publishedFixture()
    fixture.git(['tag', '-a', 'v1.0.0', '-m', 'First release'])
    const { page } = await open(fixture)
    const onRemote = () => fixture.gitIn(fixture.path('origin.git'), ['tag', '--list']).trim()
    const tag = page.locator('[data-tag="v1.0.0"]')

    // The tag's label in the graph has the tag's menu, not the commit's.
    await page.locator('[data-ref-kind="tag"][data-ref-name="v1.0.0"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy tag name' }).waitFor()
    await page.keyboard.press('Escape')

    await ensureSectionOpen(page, 'tags')
    await tag.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Push v1.0.0 to origin' }).click()
    await waitFor(onRemote, (tags) => tags === 'v1.0.0', 'the tag to reach the remote')

    // Deleted here only, the box for the remote left as it is; the remote keeps its copy.
    await tag.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Delete tag…' }).click()
    const ask = page.getByRole('dialog')
    await ask.getByText('Delete tag "v1.0.0"?').waitFor()
    await ask.getByRole('button', { name: 'Delete tag' }).click()
    await waitFor(() => fixture.git(['tag', '--list']).trim(), (tags) => tags === '', 'the tag to be deleted')
    expect(onRemote()).toBe('v1.0.0')
    await tag.waitFor({ state: 'detached' })

    // Undone, the tag is back where it was.
    await page.getByRole('button', { name: 'Undo', exact: true }).first().click()
    await page.getByRole('dialog').getByRole('button', { name: 'Undo', exact: true }).click()
    await waitFor(() => fixture.git(['tag', '--list']).trim(), (tags) => tags === 'v1.0.0', 'the tag to come back')
    expect(fixture.git(['rev-parse', 'v1.0.0^{commit}']).trim()).toBe(fixture.git(['rev-parse', 'HEAD']).trim())
    await tag.waitFor()

    // Deleted here and on the remote together, with no error toast afterwards.
    await tag.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Delete tag…' }).click()
    const askBoth = page.getByRole('dialog')
    await askBoth.getByText('Delete tag "v1.0.0"?').waitFor()
    await askBoth.getByRole('checkbox', { name: 'Also delete it on origin' }).check()
    await askBoth.getByRole('button', { name: 'Delete tag' }).click()
    await waitFor(() => fixture.git(['tag', '--list']).trim(), (tags) => tags === '', 'the local tag to be deleted')
    await waitFor(onRemote, (tags) => tags === '', 'the remote tag to be deleted')
    await tag.waitFor({ state: 'detached' })
    expect(await page.locator('.og-toast', { hasText: 'Delete tag v1.0.0 failed' }).count()).toBe(0)
  })
})
