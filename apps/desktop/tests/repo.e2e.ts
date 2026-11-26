import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, openChanges, waitFor, type LaunchedApp } from './harness'

/**
 * A small but realistic history: two commits on main, then a feature branch
 * with one more commit that is not merged back.
 */
async function historyFixture(): Promise<Fixture> {
  return createFixture(async (fixture) => {
    await fixture.write('README.md', '# Demo\n\nA small project.\n')
    await fixture.write('src/app.ts', 'export const answer = 42\n')
    fixture.commit('Initial commit', '2026-11-01T10:00:00Z')
    await fixture.write('src/app.ts', 'export const answer = 43\n')
    fixture.commit('Fix the answer', '2026-11-02T10:00:00Z')
    await fixture.git(['checkout', '-q', '-b', 'feature/greeting'])
    await fixture.write('src/greet.ts', 'export function greet(name: string) {\n  return `Hello, ${name}!`\n}\n')
    fixture.commit('Add a greeting', '2026-11-03T10:00:00Z')
    await fixture.git(['checkout', '-q', 'main'])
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
  return app
}

/**
 * Edit a file outside the app, open the working tree's changes from the graph's WIP row, and wait
 * until the file is listed there as unstaged. The right panel is closed until a row is clicked.
 */
async function editOnDisk(page: LaunchedApp['page'], fixture: Fixture, file: string, content: string): Promise<void> {
  await fixture.write(file, content)
  await openChanges(page)
  await page.locator(`[data-testid="unstaged-files"] [data-file="${file}"]`).waitFor()
}

describe('repository view', () => {
  test('shows the history, branches and a clean working tree', async () => {
    const fixture = await historyFixture()
    const { page, screenshot } = await open(fixture)
    await waitFor(() => page.getByTestId('graph-row').count(), (n) => (n ?? 0) >= 3, 'commit rows')

    // The newest commit is on top, with its branch label.
    const first = page.getByTestId('graph-row').first()
    expect(await first.innerText()).toContain('Add a greeting')
    expect(await first.innerText()).toContain('feature/greeting')
    const second = page.getByTestId('graph-row').nth(1)
    expect(await second.innerText()).toContain('Fix the answer')
    expect(await second.innerText()).toContain('main')

    // Both branches are listed, main as the current one, and feature/greeting under its folder.
    const main = page.locator('[data-branch="main"]')
    expect(await main.getAttribute('class')).toContain('og-ref--current')
    await page.locator('[data-section="local"] [data-branch-folder="feature"]').waitFor()
    expect(await page.locator('[data-branch="feature/greeting"]').innerText()).toContain('greeting')

    // A clean working tree has no WIP row, and nothing to stage or commit.
    expect(await page.getByTestId('graph-wip').count()).toBe(0)
    expect(await page.getByTestId('unstaged-files').count()).toBe(0)
    expect(await page.getByTestId('staged-files').count()).toBe(0)
    await screenshot('repo-view')
  })

  test('sees a file edited outside the app and stages it', async () => {
    const fixture = await historyFixture()
    const { page } = await open(fixture)
    await waitFor(() => page.getByTestId('graph-row').count(), (n) => (n ?? 0) >= 3, 'commit rows')

    // The file watcher reports the change; the working directory row appears above the history,
    // and clicking it shows the change.
    await editOnDisk(page, fixture, 'src/app.ts', 'export const answer = 44\n')

    await page.getByTestId('stage-all').click()
    await page.locator('[data-testid="staged-files"] [data-file="src/app.ts"]').waitFor()
    expect(await page.getByTestId('unstaged-files').count()).toBe(0)
    expect(await fixture.git(['diff', '--cached', '--name-only']).trim()).toBe('src/app.ts')
  })

  test('commits staged changes and can undo the commit', async () => {
    const fixture = await historyFixture()
    const { page, screenshot } = await open(fixture)
    await waitFor(() => page.getByTestId('graph-row').count(), (n) => (n ?? 0) >= 3, 'commit rows')
    const headBefore = fixture.git(['rev-parse', 'HEAD']).trim()

    await editOnDisk(page, fixture, 'src/greet.ts', 'export const greet = (who: string) => `Hi ${who}`\n')
    await page.getByTestId('stage-all').click()
    await page.locator('[data-testid="staged-files"] [data-file="src/greet.ts"]').waitFor()

    await page.getByRole('textbox', { name: 'Commit summary' }).fill('Add a short greeting')
    await page.getByTestId('commit-button').click()

    // The new commit is on top of the graph and in git's history.
    await page.getByTestId('graph-wip').waitFor({ state: 'detached' })
    await waitFor(() => page.getByTestId('graph-row').first().innerText(), (t) => t.includes('Add a short greeting'), 'new commit row')
    expect(fixture.git(['log', '--format=%s', '-1']).trim()).toBe('Add a short greeting')
    expect(fixture.git(['rev-parse', 'HEAD^']).trim()).toBe(headBefore)
    await screenshot('after-commit')

    // Undo brings the commit back as staged changes.
    await page.getByRole('button', { name: 'Undo' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Undo' }).click()
    await page.locator('[data-testid="staged-files"] [data-file="src/greet.ts"]').waitFor()
    expect(fixture.git(['rev-parse', 'HEAD']).trim()).toBe(headBefore)
  })

  test('clicks a branch to scroll to its commit in the history without checking it out, and double-clicks to check it out', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('history.txt', '0\n')
      const baseSha = f.commit('Commit 0', '2026-11-01T00:00:00Z')
      f.git(['branch', 'old-branch', baseSha])
      f.git(['remote', 'add', 'origin', 'https://example.invalid/demo.git'])
      f.git(['update-ref', 'refs/remotes/origin/old-remote', baseSha])
      // Create enough commits so the oldest branch sits well below the initial viewport.
      for (let i = 1; i <= 60; i++) {
        await f.write('history.txt', `${i}\n`)
        f.commit(`Commit ${i}`, `2026-11-01T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z`)
      }
      f.git(['checkout', '-q', '-b', 'feature/greeting'])
      await f.write('greet.txt', 'hello\n')
      f.commit('Add a greeting', '2026-11-02T00:00:00Z')
      f.git(['checkout', '-q', 'main'])
    })
    const oldSha = fixture.git(['rev-parse', 'old-branch']).trim()
    const { page } = await open(fixture)
    await waitFor(() => page.getByTestId('graph-row').count(), (n) => (n ?? 0) > 5, 'commit rows')

    const scroller = page.getByTestId('commit-graph')
    const oldRow = page.locator(`[data-testid="graph-row"][data-sha="${oldSha}"]`)
    // Initially at the top of the graph, so the old branch's commit is not rendered in the viewport.
    expect(await scroller.evaluate((el) => el.scrollTop)).toBe(0)
    expect(await oldRow.count()).toBe(0)

    // Single-clicking the local branch scrolls to its commit, selects it, opens its details, and keeps HEAD on main.
    await page.locator('[data-branch="old-branch"]').click()
    await oldRow.waitFor()
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
    await expect.poll(() => oldRow.getAttribute('aria-selected')).toBe('true')
    await page.getByTestId('commit-info').waitFor()
    expect(await page.getByTestId('commit-info').innerText()).toContain('Commit 0')
    expect(fixture.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main')

    // Scrolling away and clicking the same branch again scrolls back to it.
    await scroller.evaluate((el) => {
      el.scrollTop = 0
    })
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(0)
    await page.locator('[data-branch="old-branch"]').click()
    await oldRow.waitFor()
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)

    // Clicking a remote branch scrolls to its commit without checking it out either.
    await scroller.evaluate((el) => {
      el.scrollTop = 0
    })
    await page.locator('[data-branch="origin/old-remote"]').click()
    await oldRow.waitFor()
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
    expect(fixture.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main')

    // Double-clicking a branch checks it out.
    await page.locator('[data-branch="feature/greeting"]').dblclick()
    await waitFor(() => page.locator('[data-branch="feature/greeting"]').getAttribute('class'), (c) => c?.includes('og-ref--current') ?? false, 'checked out branch')
    expect(fixture.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('feature/greeting')
    expect(await page.getByTestId('graph-row').first().innerText()).toContain('Add a greeting')
  })

  test('shows a commit and the changes it introduced', async () => {
    const fixture = await historyFixture()
    const { page, screenshot } = await open(fixture)
    await page.getByTestId('graph-row').filter({ hasText: 'Fix the answer' }).click()

    await page.getByTestId('commit-info').waitFor()
    expect(await page.getByTestId('commit-info').innerText()).toContain('Fix the answer')
    await page.getByTestId('diff-file-list').locator('[data-file="src/app.ts"]').click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()
    await waitFor(() => diff.innerText(), (t) => t.includes('-42') || t.includes('43'), 'diff content')
    await screenshot('commit-view')
    expect(fixture.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main')
  })

  test('creates a branch at the current commit', async () => {
    const fixture = await historyFixture()
    const { page } = await open(fixture)
    await page.getByRole('button', { name: /Create branch/ }).first().click()
    const dialog = page.getByRole('dialog')
    const name = dialog.getByLabel('Name')
    await name.fill('experiment/branch ing')
    // A space cannot be in a branch name, so it becomes a dash as it is typed.
    expect(await name.inputValue()).toBe('experiment/branch-ing')
    await dialog.getByRole('button', { name: 'Create branch' }).click()

    await page.locator('[data-branch="experiment/branch-ing"]').waitFor()
    expect(fixture.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('experiment/branch-ing')
  })
})
