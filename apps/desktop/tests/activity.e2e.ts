import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { launchApp, openChanges, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

const repoTab = (page: Page) => page.locator('[data-tab-id^="repo:"]').first()
const lines = (page: Page) => page.getByTestId('activity-entry')

describe('the activity log', () => {
  test('lists what the app had git do in the repository, and what it did itself, as it happens, with what went wrong', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    const repoPath = await fs.realpath(fixture.dir)
    const call = (method: string, args: unknown[]) => page.evaluate(([name, rest]) => window.opengit.invoke(name, rest), [method, args] as const)

    // Opened before anything has been logged for the repository: empty, without crashing.
    await page.getByRole('button', { name: 'Activity log', exact: true }).click()
    await page.getByTestId('activity-view').waitFor()
    expect(await page.getByRole('radio', { name: 'Repository', exact: true }).getAttribute('aria-checked')).toBe('true')
    expect(await page.getByTestId('activity-repo-select').inputValue()).toBe(repoPath)
    await page.getByText('Nothing in the log yet').waitFor()
    await page.getByRole('button', { name: 'Close Activity log' }).click()

    // Some operations, made as anyone would make them.
    await fixture.write('a.txt', 'a\n')
    // The changes are on the right panel, which opens from the graph's WIP row.
    await openChanges(page)
    await page.locator('[data-testid="unstaged-files"] [data-file="a.txt"]').waitFor()
    await page.getByTestId('stage-all').click()
    await page.getByRole('textbox', { name: 'Commit summary' }).fill('Add a')
    await page.getByTestId('commit-button').click()
    await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (subject) => subject === 'Add a', 'the commit to be made')

    // Opened from the status bar: the repository's log, named after it, newest last.
    await page.getByRole('button', { name: 'Activity log', exact: true }).click()
    await page.getByTestId('activity-view').waitFor()
    expect(await page.getByRole('radio', { name: 'Repository', exact: true }).getAttribute('aria-checked')).toBe('true')
    await expect.poll(() => lines(page).count()).toBeGreaterThan(1)
    const logged = (await lines(page).allInnerTexts()).join('\n')
    expect(logged).toContain('Staging')
    expect(logged).toContain('Committing')
    expect(logged).toContain('Add a')
    // Each line says when, and how long it took.
    // (A row's cells read one under the other.)
    for (const line of await lines(page).allInnerTexts()) expect(line).toMatch(/^\d\d:\d\d:\d\d\s+[\s\S]+\S\s+\d+ ms$/)

    // A line arrives as the call is made, with nothing reopened.
    const before = await lines(page).count()
    await call('git.createTag', [repoPath, { name: 'v1', message: 'First tag' }])
    await expect.poll(() => lines(page).count()).toBe(before + 1)
    expect(await lines(page).last().innerText()).toContain('v1')

    // What went wrong stays with the call that went wrong.
    await call('git.deleteTag', [repoPath, 'no-such-tag'])
    await expect.poll(() => lines(page).last().getAttribute('data-ok')).toBe('false')
    expect(await lines(page).last().innerText()).toContain('no-such-tag')
    expect(await page.getByTestId('activity-summary').innerText()).toContain('1 failed')

    // The filter narrows the lines to those matching, and says how many there are.
    await page.getByRole('textbox', { name: 'Filter the activity log' }).fill('no-such-tag')
    await expect.poll(() => lines(page).count()).toBe(1)
    expect(await page.getByTestId('activity-summary').innerText()).toBe('1 of 4 lines, 1 failed')
    await page.getByRole('textbox', { name: 'Filter the activity log' }).fill('')

    // The log can be copied as it stands, and cleared.
    await page.evaluate(() => {
      const holder = window as unknown as { copied?: string }
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (text: string) => void (holder.copied = text), readText: async () => '' },
        configurable: true,
      })
    })
    await page.getByTestId('activity-copy').click()
    await page.getByText('Log copied').waitFor()
    const copied = await page.evaluate(() => (window as unknown as { copied?: string }).copied)
    expect(copied?.split('\n')).toHaveLength(4)
    expect(copied).toContain('FAILED: ')
    await page.getByTestId('activity-clear').click()
    await page.getByText('Nothing in the log yet').waitFor()
    expect(await lines(page).count()).toBe(0)

    // The application's own log: the repository was opened to begin with.
    await page.getByRole('radio', { name: 'Application' }).click()
    await expect.poll(() => lines(page).count()).toBeGreaterThan(0)
    expect((await lines(page).allInnerTexts()).join('\n')).toContain('Opened repository')

    // Switched on in the preferences, every git call reaches the repository's log, not only its operations.
    await page.getByRole('button', { name: 'Preferences' }).first().click()
    await page.getByRole('switch', { name: 'Extended activity log' }).click()
    await page.getByRole('tab', { name: 'Activity log' }).click()
    await page.getByRole('radio', { name: 'Application' }).click()
    await expect.poll(() => lines(page).filter({ hasText: 'Settings changed' }).count()).toBe(1)
    expect(await lines(page).filter({ hasText: 'Settings changed' }).innerText()).toContain('extendedActivityLog')
    await page.getByRole('radio', { name: 'Repository', exact: true }).click()
    // A call that only reads is listed now; so is any the app makes itself.
    await call('git.status', [repoPath])
    await expect.poll(() => lines(page).filter({ hasText: 'Status' }).count()).toBeGreaterThan(0)

    // The repository's log is where the work was; another view of it is the same log.
    await repoTab(page).click()
    await page.getByRole('tab', { name: 'Activity log' }).click()
    expect(await page.getByRole('radio', { name: 'Repository', exact: true }).getAttribute('aria-checked')).toBe('true')
    await expect.poll(() => lines(page).count()).toBeGreaterThan(0)
  })

  test('switches repositories, captures non-mutating and renderer errors, filters errors only, and expands details', async () => {
    const first = await createFixture(async (f) => {
      await f.write('README.md', '# alpha\n')
      f.commit('Init alpha', '2026-11-01T10:00:00Z')
    })
    const second = await createFixture(async (f) => {
      await f.write('README.md', '# beta\n')
      f.commit('Init beta', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: [first.dir, second.dir].join(path.delimiter) })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const firstPath = await fs.realpath(first.dir)
    const secondPath = await fs.realpath(second.dir)
    const call = (method: string, args: unknown[]) => page.evaluate(([name, rest]) => window.opengit.invoke(name, rest), [method, args] as const)

    // Record a mutating action in each repository and a non-mutating git error while Extended activity log is OFF.
    await call('git.createTag', [firstPath, { name: 'alpha-tag', message: 'Alpha' }])
    await call('git.createTag', [secondPath, { name: 'beta-tag', message: 'Beta' }])
    await call('git.diffCommit', [firstPath, '0000000000000000000000000000000000000000'])

    // An unseen error lights up the status bar dot until the Activity log is opened.
    await page.getByTestId('activity-error-dot').waitFor()

    await page.getByRole('button', { name: 'Activity log', exact: true }).click()
    await page.getByTestId('activity-view').waitFor()
    await waitFor(() => page.getByTestId('activity-error-dot').count(), (count) => count === 0, 'the error dot to clear while viewing')

    // Switch between the two repositories from the dropdown.
    const select = page.getByTestId('activity-repo-select')
    expect(await select.inputValue()).toBe(secondPath)
    await expect.poll(() => lines(page).filter({ hasText: 'beta-tag' }).count()).toBe(1)

    await select.selectOption(firstPath)
    await expect.poll(() => lines(page).filter({ hasText: 'alpha-tag' }).count()).toBe(1)
    await expect.poll(() => page.locator('[data-testid="activity-entry"][data-ok="false"]').count()).toBe(1)

    // Errors-only toggle shows only failed entries, and clicking an error expands full details.
    await page.getByTestId('activity-errors-only').click()
    await expect.poll(() => lines(page).count()).toBe(1)
    await lines(page).first().click()
    await page.getByTestId('activity-error-detail').waitFor()

    // Unhandled promise rejection in the renderer is captured in the Application log.
    await page.getByRole('radio', { name: 'Application' }).click()
    await page.evaluate(() => {
      void Promise.reject(new Error('boom-from-page'))
    })
    await expect.poll(() => lines(page).filter({ hasText: 'boom-from-page' }).count()).toBe(1)
  })
})
