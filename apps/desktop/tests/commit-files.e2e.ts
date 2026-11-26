import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

async function open(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

const graphRow = (page: LaunchedApp['page'], sha: string) => page.locator(`[data-testid="graph-row"][data-sha="${sha}"]`)

describe('commit details file views', () => {
  test('switches between path and tree view, sorts files, and toggles viewing all files in a commit', async () => {
    const shas: Record<string, string> = {}
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# Demo\n')
      await f.write('docs/guide.md', 'Guide contents\n')
      await f.write('src/app.ts', 'export const version = 1\n')
      await f.write('src/utils/math.ts', 'export const add = (a: number, b: number) => a + b\n')
      await f.write('old.txt', 'to be removed\n')
      shas.base = f.commit('Base', '2026-11-01T10:00:00Z')

      await f.write('src/app.ts', 'export const version = 2\n')
      await f.write('src/utils/format.ts', 'export const fmt = (s: string) => s.trim()\n')
      await f.remove('old.txt')
      shas.update = f.commit('Update files', '2026-11-02T10:00:00Z')

      f.git(['commit', '--allow-empty', '-m', 'Empty commit'], {
        GIT_AUTHOR_DATE: '2026-11-03T10:00:00Z',
        GIT_COMMITTER_DATE: '2026-11-03T10:00:00Z',
      })
      shas.empty = f.git(['rev-parse', 'HEAD']).trim()
    })

    const { page, screenshot } = await open(fixture)
    const list = page.getByTestId('diff-file-list')
    const listedFiles = () => list.locator('[data-file]').evaluateAll((els) => els.map((el) => el.getAttribute('data-file')))
    const listedFolders = () => list.locator('[data-folder]').evaluateAll((els) => els.map((el) => el.getAttribute('data-folder')))

    // Open the update commit: starts in Path view showing only its 3 changed files, sorted A to Z.
    await graphRow(page, shas.update).click()
    await page.getByTestId('commit-title').waitFor()
    await expect.poll(listedFiles).toEqual(['old.txt', 'src/app.ts', 'src/utils/format.ts'])
    expect(await listedFolders()).toEqual([])
    expect(await list.getByTestId('diff-file-count').innerText()).toBe('3 files')

    // Reversing the sort flips the order in Path view.
    await list.getByTestId('diff-sort-files').click()
    await expect.poll(listedFiles).toEqual(['src/utils/format.ts', 'src/app.ts', 'old.txt'])
    await list.getByTestId('diff-sort-files').click()
    await expect.poll(listedFiles).toEqual(['old.txt', 'src/app.ts', 'src/utils/format.ts'])

    // Switching to Tree view groups changed files under collapsible folders (folders before files).
    await list.getByRole('radio', { name: 'Tree' }).click()
    await expect.poll(listedFolders).toEqual(['src', 'src/utils'])
    await expect.poll(listedFiles).toEqual(['src/utils/format.ts', 'src/app.ts', 'old.txt'])
    await screenshot('commit-files-tree')

    // Collapsing a folder hides the files beneath it, and expanding brings them back.
    await list.locator('[data-folder="src/utils"]').click()
    await expect.poll(listedFiles).toEqual(['src/app.ts', 'old.txt'])
    await list.locator('[data-folder="src/utils"]').click()
    await expect.poll(listedFiles).toEqual(['src/utils/format.ts', 'src/app.ts', 'old.txt'])

    // Checking "View all files" adds the unchanged files in the commit alongside changed and deleted ones.
    await list.getByTestId('view-all-files').check()
    await expect.poll(listedFolders).toEqual(['docs', 'src', 'src/utils'])
    await expect.poll(listedFiles).toEqual(['docs/guide.md', 'src/utils/format.ts', 'src/utils/math.ts', 'src/app.ts', 'old.txt', 'README.md'])
    expect(await list.getByTestId('diff-file-count').innerText()).toBe('6 files (3 changed)')
    expect(await list.locator('[data-file="docs/guide.md"]').getAttribute('data-changed')).toBe('false')
    expect(await list.locator('[data-file="src/app.ts"]').getAttribute('data-changed')).toBe('true')
    expect(await list.locator('[data-file="old.txt"]').getAttribute('data-status')).toBe('deleted')
    await screenshot('commit-files-all-tree')

    // Clicking an unchanged file opens its contents at that commit.
    await list.locator('[data-file="src/utils/math.ts"]').click()
    await page.getByTestId('file-title').waitFor()
    expect(await page.getByTestId('file-title').innerText()).toContain('src/utils/math.ts')
    await expect.poll(() => page.locator('.og-code').innerText()).toContain('export const add')

    // Clicking a changed file opens its diff over the graph.
    await list.locator('[data-file="src/app.ts"]').click()
    await page.getByTestId('diff-view').waitFor()
    await expect.poll(() => page.getByTestId('diff-view').innerText()).toContain('version = 2')

    // Path view with "View all files" shows all 6 files flat and sorted by path.
    await list.getByRole('radio', { name: 'Path' }).click()
    await expect.poll(listedFolders).toEqual([])
    await expect.poll(listedFiles).toEqual(['docs/guide.md', 'old.txt', 'README.md', 'src/app.ts', 'src/utils/format.ts', 'src/utils/math.ts'])

    // Unchecking "View all files" returns to only the changed files.
    await list.getByTestId('view-all-files').uncheck()
    await expect.poll(listedFiles).toEqual(['old.txt', 'src/app.ts', 'src/utils/format.ts'])
    expect(await list.getByTestId('diff-file-count').innerText()).toBe('3 files')

    // Close the diff view to return to the graph, then inspect the empty commit.
    await page.getByTestId('close-view').click()
    await graphRow(page, shas.empty).click()
    await expect.poll(() => list.innerText()).toContain('This commit changed no files')
    await list.getByTestId('view-all-files').check()
    await expect.poll(listedFiles).toEqual(['docs/guide.md', 'README.md', 'src/app.ts', 'src/utils/format.ts', 'src/utils/math.ts'])
    expect(await list.getByTestId('diff-file-count').innerText()).toBe('5 files (0 changed)')
  })
})
