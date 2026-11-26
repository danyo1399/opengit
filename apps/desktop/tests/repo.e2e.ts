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

    // Both branches are listed, main as the current one.
    const main = page.locator('[data-branch="main"]')
    expect(await main.getAttribute('class')).toContain('og-ref--current')
    expect(await page.locator('[data-branch="feature/greeting"]').innerText()).toContain('feature/greeting')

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

  test('checks out a branch from the left panel', async () => {
    const fixture = await historyFixture()
    const { page } = await open(fixture)
    await page.locator('[data-branch="feature/greeting"]').click()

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
    await dialog.getByLabel('Name').fill('experiment/branching')
    await dialog.getByRole('button', { name: 'Create branch' }).click()

    await page.locator('[data-branch="experiment/branching"]').waitFor()
    expect(fixture.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('experiment/branching')
  })
})
