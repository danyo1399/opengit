import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, openChanges, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

const group = (page: Page, side: string) => page.getByTestId(`${side}-files`)
const listed = (page: Page, side: string) =>
  group(page, side)
    .locator('[data-file]')
    .evaluateAll((els) => els.map((element) => element.getAttribute('data-file')))
const count = (page: Page, side: string) => page.getByTestId(`${side}-group`).locator('.og-files__count').innerText()
/** The files git lists, sorted. */
const names = (fixture: Fixture, args: string[]) =>
  fixture
    .git(args)
    .split('\n')
    .filter(Boolean)
    .sort()

describe('filtering the file lists', () => {
  test('narrows the lists to the files matching, and the bulk actions take only those', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      await f.write('src/app.ts', 'export const a = 1\n')
      await f.write('docs/guide.md', '# Guide\n')
      f.commit('Base')
      // One change staged before the app opens, and three more left unstaged.
      await f.write('docs/guide.md', '# Guide, improved\n')
      await f.write('src/app.ts', 'export const a = 2\n')
      f.git(['add', 'docs'])
      await f.write('README.md', '# demo, improved\n')
      await f.write('src/app.test.ts', 'test\n')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    // The file lists are in the right panel, which opens on the working tree's changes from the graph's WIP row.
    await openChanges(page)
    const filter = page.getByTestId('file-filter')
    await filter.waitFor()
    await expect.poll(() => listed(page, 'unstaged')).toEqual(['README.md', 'src/app.test.ts', 'src/app.ts'])
    expect(await listed(page, 'staged')).toEqual(['docs/guide.md'])

    // Every word of the filter must occur in the path, in any case.
    await filter.fill('SRC app')
    await expect.poll(() => listed(page, 'unstaged')).toEqual(['src/app.test.ts', 'src/app.ts'])
    await expect.poll(() => group(page, 'staged').count()).toBe(0)
    expect(await count(page, 'unstaged')).toBe('(2 of 3)')

    // The bulk action says what it takes, and takes only that: the file left out stays unstaged.
    const stageAll = page.getByTestId('stage-all')
    await expect.poll(() => stageAll.getAttribute('aria-label')).toBe('Stage the 2 matching files')
    await stageAll.click()
    await waitFor(() => names(fixture, ['diff', '--cached', '--name-only']), (files) => files.join() === 'docs/guide.md,src/app.test.ts,src/app.ts', 'the two matching files to be staged')
    await expect.poll(() => listed(page, 'staged')).toEqual(['src/app.test.ts', 'src/app.ts'])
    expect(await group(page, 'unstaged').count()).toBe(0)
    expect(names(fixture, ['diff', '--name-only'])).toEqual(['README.md'])

    // Cleared, the lists show everything again, with their full counts.
    await page.getByRole('button', { name: 'Clear the file filter' }).click()
    await expect.poll(() => listed(page, 'staged')).toEqual(['docs/guide.md', 'src/app.test.ts', 'src/app.ts'])
    await expect.poll(() => listed(page, 'unstaged')).toEqual(['README.md'])
    expect(await count(page, 'staged')).toBe('(3)')
    expect(await count(page, 'unstaged')).toBe('(1)')

    // Among the staged files, only the one matching is unstaged.
    await filter.fill('docs')
    await expect.poll(() => listed(page, 'staged')).toEqual(['docs/guide.md'])
    await expect.poll(() => group(page, 'unstaged').count()).toBe(0)
    const unstageAll = page.getByTestId('unstage-all')
    await expect.poll(() => unstageAll.getAttribute('aria-label')).toBe('Unstage the 1 matching files')
    await unstageAll.click()
    await waitFor(() => names(fixture, ['diff', '--name-only']), (files) => files.join() === 'README.md,docs/guide.md', 'the matching file to be unstaged')
    expect(names(fixture, ['diff', '--cached', '--name-only'])).toEqual(['src/app.test.ts', 'src/app.ts'])
    await expect.poll(() => listed(page, 'unstaged')).toEqual(['docs/guide.md'])

    // Nothing matches: said so, and there is nothing to act on.
    await filter.fill('nothing like this')
    await page.getByRole('status').filter({ hasText: 'No files match “nothing like this”.' }).waitFor()
    expect(await page.getByTestId('stage-all').count()).toBe(0)
    expect(await page.getByTestId('unstage-all').count()).toBe(0)
    expect(await page.locator('[data-file]').count()).toBe(0)
  })

  test('supports glob expressions and regex mode with error feedback in Changes', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      await f.write('src/app.ts', 'export const a = 1\n')
      await f.write('docs/guide.md', '# Guide\n')
      f.commit('Base')
      await f.write('docs/guide.md', '# Guide, improved\n')
      await f.write('src/app.ts', 'export const a = 2\n')
      await f.write('src/app.test.ts', 'test\n')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await openChanges(page)
    const filter = page.getByTestId('file-filter')
    await filter.waitFor()

    // Glob with negation narrows unstaged files to `src/app.ts` and bulk-stages only it.
    await filter.fill('*.ts !*.test.ts')
    await expect.poll(() => listed(page, 'unstaged')).toEqual(['src/app.ts'])
    await page.getByTestId('stage-all').click()
    await waitFor(() => names(fixture, ['diff', '--cached', '--name-only']), (files) => files.join() === 'src/app.ts', 'only src/app.ts to be staged')

    // Toggle regex mode, match with raw regex, and show error on invalid regex.
    await page.getByTestId('file-filter-regex').click()
    await filter.fill('guide\\.md$')
    await expect.poll(() => listed(page, 'unstaged')).toEqual(['docs/guide.md'])

    await filter.fill('[unclosed')
    await page.getByTestId('file-filter-error').waitFor()
    expect(await page.getByTestId('file-filter-error').innerText()).toContain('Invalid regular expression')
    expect(await page.locator('[data-file]').count()).toBe(0)
  })
})
