import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, openChanges, type LaunchedApp } from './harness'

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

  test('shows the git full file path tooltip when hovering unstaged, staged, and commit files', async () => {
    const shas: Record<string, string> = {}
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# Demo\n')
      await f.write('src/utils/math.ts', 'export const add = (a: number, b: number) => a + b\n')
      await f.write('src/legacy/old.ts', 'export const legacy = true\n')
      shas.base = f.commit('Base', '2026-11-01T10:00:00Z')

      await f.write('src/utils/math.ts', 'export const add = (a: number, b: number) => a + b + 0\n')
      await f.write('src/app.ts', 'export const version = 1\n')
      shas.update = f.commit('Update files', '2026-11-02T10:00:00Z')

      // Staged modification and staged rename
      await f.write('src/utils/math.ts', 'export const add = (a: number, b: number) => a + b + 1\n')
      f.git(['add', 'src/utils/math.ts'])
      await f.mkdir('src/modern')
      f.git(['mv', 'src/legacy/old.ts', 'src/modern/renamed.ts'])

      // Unstaged modification and untracked nested file
      await f.write('src/app.ts', 'export const version = 2\n')
      await f.write('docs/guide.md', 'Guide contents\n')
    })

    const { page } = await open(fixture)
    const tooltip = page.locator('.og-tooltip')
    const tooltipText = async () => ((await tooltip.count()) > 0 ? tooltip.innerText() : '')
    const hoverRow = async (rowLocator: ReturnType<typeof page.locator>) => {
      await rowLocator.locator('.og-file__name').hover()
    }

    await openChanges(page)
    const commitPanel = page.getByTestId('commit-panel')
    const unstaged = commitPanel.getByTestId('unstaged-files')
    const staged = commitPanel.getByTestId('staged-files')
    await unstaged.locator('[data-file="src/app.ts"]').waitFor()
    await staged.locator('[data-file="src/modern/renamed.ts"]').waitFor()

    // Unstaged files in Path view, including moving directly between adjacent rows.
    await hoverRow(unstaged.locator('[data-file="src/app.ts"]'))
    await expect.poll(tooltipText).toBe('src/app.ts')
    await hoverRow(unstaged.locator('[data-file="docs/guide.md"]'))
    await expect.poll(tooltipText).toBe('docs/guide.md')

    // Switch to Tree view: rows only display the file name, so hovering still shows the full git path.
    await commitPanel.getByRole('radio', { name: 'Tree' }).click()
    await unstaged.locator('[data-file="src/app.ts"]').waitFor()
    await hoverRow(unstaged.locator('[data-file="src/app.ts"]'))
    await expect.poll(tooltipText).toBe('src/app.ts')

    // Staged files, including a renamed file showing old -> new.
    await hoverRow(staged.locator('[data-file="src/utils/math.ts"]'))
    await expect.poll(tooltipText).toBe('src/utils/math.ts')
    await hoverRow(staged.locator('[data-file="src/modern/renamed.ts"]'))
    await expect.poll(tooltipText).toBe('src/legacy/old.ts → src/modern/renamed.ts')

    // Commit files in Tree view, Path view, and "View all files" unchanged files.
    await graphRow(page, shas.update).click()
    const list = page.getByTestId('diff-file-list')
    await list.locator('[data-file="src/utils/math.ts"]').waitFor()
    await hoverRow(list.locator('[data-file="src/utils/math.ts"]'))
    await expect.poll(tooltipText).toBe('src/utils/math.ts')

    await list.getByRole('radio', { name: 'Path' }).click()
    await hoverRow(list.locator('[data-file="src/app.ts"]'))
    await expect.poll(tooltipText).toBe('src/app.ts')
    await hoverRow(list.locator('[data-file="src/utils/math.ts"]'))
    await expect.poll(tooltipText).toBe('src/utils/math.ts')

    await list.getByTestId('view-all-files').check()
    await list.locator('[data-file="src/legacy/old.ts"]').waitFor()
    await hoverRow(list.locator('[data-file="src/legacy/old.ts"]'))
    await expect.poll(tooltipText).toBe('src/legacy/old.ts')
  })

  test('renders VS Code-style file type icons alongside status icons for unstaged and staged files', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('src/app.ts', 'export const v = 1\n')
      await f.write('README.md', '# Demo\n')
      f.commit('Initial', '2026-11-01T10:00:00Z')

      // Staged changes of diverse file types
      await f.write('src/Button.tsx', 'export const Button = () => null\n')
      await f.write('package.json', '{"name":"demo"}\n')
      await f.write('README.md', '# Demo updated\n')
      f.git(['add', 'src/Button.tsx', 'package.json', 'README.md'])

      // Unstaged changes of diverse file types
      await f.write('src/app.ts', 'export const v = 2\n')
      await f.write('src/styles/app.css', '.app { color: red; }\n')
      await f.write('notes.unknown', 'hello\n')
    })

    const { page } = await open(fixture)
    await openChanges(page)

    const commitPanel = page.getByTestId('commit-panel')
    const unstaged = commitPanel.getByTestId('unstaged-files')
    const staged = commitPanel.getByTestId('staged-files')
    await unstaged.locator('[data-file="src/app.ts"]').waitFor()
    await staged.locator('[data-file="src/Button.tsx"]').waitFor()

    const expectedUnstaged: Array<[string, string]> = [
      ['src/app.ts', 'typescript'],
      ['src/styles/app.css', 'css'],
      ['notes.unknown', 'default'],
    ]
    const expectedStaged: Array<[string, string]> = [
      ['src/Button.tsx', 'react-ts'],
      ['package.json', 'npm'],
      ['README.md', 'readme'],
    ]

    const verifyIcons = async () => {
      for (const [file, iconKind] of expectedUnstaged) {
        const row = unstaged.locator(`[data-file="${file}"]`)
        await row.waitFor()
        expect(await row.locator('.og-status-icon').count()).toBe(1)
        const fileIcon = row.locator('.og-file-icon')
        expect(await fileIcon.count()).toBe(1)
        expect(await fileIcon.getAttribute('data-file-icon')).toBe(iconKind)
        const box = await fileIcon.boundingBox()
        expect(box).not.toBeNull()
        expect(box!.width).toBeGreaterThan(0)
        expect(box!.height).toBeGreaterThan(0)
      }

      for (const [file, iconKind] of expectedStaged) {
        const row = staged.locator(`[data-file="${file}"]`)
        await row.waitFor()
        expect(await row.locator('.og-status-icon').count()).toBe(1)
        const fileIcon = row.locator('.og-file-icon')
        expect(await fileIcon.count()).toBe(1)
        expect(await fileIcon.getAttribute('data-file-icon')).toBe(iconKind)
        const box = await fileIcon.boundingBox()
        expect(box).not.toBeNull()
        expect(box!.width).toBeGreaterThan(0)
        expect(box!.height).toBeGreaterThan(0)
      }
    }

    // Path view
    await verifyIcons()

    // Tree view
    await commitPanel.getByRole('radio', { name: 'Tree' }).click()
    await verifyIcons()
  })

  test('only reserves action button width on the hovered unstaged or staged file row', async () => {
    const unstagedOnePath = 'apps/desktop/src/renderer/src/components/panels/AlphaView.tsx'
    const unstagedTwoPath = 'apps/desktop/src/renderer/src/components/panels/BetaView.tsx'
    const stagedOnePath = 'apps/desktop/src/renderer/src/state/actions/stagedOne.ts'
    const stagedTwoPath = 'apps/desktop/src/renderer/src/state/actions/stagedTwo.ts'

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# Demo\n')
      f.commit('Base', '2026-11-01T10:00:00Z')

      await f.write(stagedOnePath, 'export const stagedOne = 1\n')
      await f.write(stagedTwoPath, 'export const stagedTwo = 2\n')
      f.git(['add', stagedOnePath, stagedTwoPath])

      await f.write(unstagedOnePath, 'export const alpha = 1\n')
      await f.write(unstagedTwoPath, 'export const beta = 2\n')
    })

    const { page } = await open(fixture)
    await openChanges(page)

    const commitPanel = page.getByTestId('commit-panel')
    const unstaged = commitPanel.getByTestId('unstaged-files')
    const staged = commitPanel.getByTestId('staged-files')
    const unstagedOne = unstaged.locator(`[data-file="${unstagedOnePath}"]`)
    const unstagedTwo = unstaged.locator(`[data-file="${unstagedTwoPath}"]`)
    const stagedOne = staged.locator(`[data-file="${stagedOnePath}"]`)
    const stagedTwo = staged.locator(`[data-file="${stagedTwoPath}"]`)

    await unstagedOne.waitFor()
    await stagedOne.waitFor()

    const actionsDisplay = (row: ReturnType<typeof page.locator>) =>
      row.locator('.og-row-actions').evaluate((el) => getComputedStyle(el).display)
    const textWidth = async (row: ReturnType<typeof page.locator>) => {
      const box = await row.locator('.og-file__text').boundingBox()
      expect(box).not.toBeNull()
      return box!.width
    }

    await page.mouse.move(0, 0)

    for (const row of [unstagedOne, unstagedTwo, stagedOne, stagedTwo]) {
      await expect.poll(() => actionsDisplay(row)).toBe('none')
    }

    const baseUnstagedOneWidth = await textWidth(unstagedOne)
    const baseUnstagedTwoWidth = await textWidth(unstagedTwo)
    const baseStagedOneWidth = await textWidth(stagedOne)
    const baseStagedTwoWidth = await textWidth(stagedTwo)
    expect(Math.abs(baseUnstagedOneWidth - baseUnstagedTwoWidth)).toBeLessThan(1)
    expect(Math.abs(baseStagedOneWidth - baseStagedTwoWidth)).toBeLessThan(1)

    // Hovering the first unstaged file reveals only its actions and narrows only its path area.
    await unstagedOne.hover()
    await expect.poll(() => unstagedOne.getByRole('button', { name: 'Stage file' }).isVisible()).toBe(true)
    await expect.poll(() => actionsDisplay(unstagedOne)).toBe('flex')
    await expect.poll(() => actionsDisplay(unstagedTwo)).toBe('none')

    const hoveredUnstagedOneWidth = await textWidth(unstagedOne)
    const unhoveredUnstagedTwoWidth = await textWidth(unstagedTwo)
    expect(baseUnstagedOneWidth - hoveredUnstagedOneWidth).toBeGreaterThan(60)
    expect(unhoveredUnstagedTwoWidth - hoveredUnstagedOneWidth).toBeGreaterThan(60)
    expect(Math.abs(unhoveredUnstagedTwoWidth - baseUnstagedTwoWidth)).toBeLessThan(1)

    // Hovering the first staged file reveals only its actions and narrows only its path area.
    await stagedOne.hover()
    await expect.poll(() => stagedOne.getByRole('button', { name: 'Unstage file' }).isVisible()).toBe(true)
    await expect.poll(() => actionsDisplay(stagedOne)).toBe('flex')
    await expect.poll(() => actionsDisplay(stagedTwo)).toBe('none')

    const hoveredStagedOneWidth = await textWidth(stagedOne)
    const unhoveredStagedTwoWidth = await textWidth(stagedTwo)
    expect(baseStagedOneWidth - hoveredStagedOneWidth).toBeGreaterThan(60)
    expect(unhoveredStagedTwoWidth - hoveredStagedOneWidth).toBeGreaterThan(60)
    expect(Math.abs(unhoveredStagedTwoWidth - baseStagedTwoWidth)).toBeLessThan(1)

    // Moving the pointer away restores full width on the previously hovered row.
    await page.mouse.move(0, 0)
    await expect.poll(() => actionsDisplay(stagedOne)).toBe('none')
    const restoredStagedOneWidth = await textWidth(stagedOne)
    expect(Math.abs(restoredStagedOneWidth - baseStagedOneWidth)).toBeLessThan(1)
  })

  test('shows modified, added, and deleted change counts on collapsed folders only', async () => {
    const shas: Record<string, string> = {}
    const fixture = await createFixture(async (f) => {
      await f.write('docs/guide.md', 'Guide\n')
      await f.write('src/app.ts', 'export const v = 1\n')
      await f.write('src/utils/keep.ts', 'export const keep = true\n')
      await f.write('src/utils/old.ts', 'export const old = true\n')
      await f.write('src/legacy/drop.ts', 'export const drop = true\n')
      shas.base = f.commit('Base', '2026-11-01T10:00:00Z')

      // Commit with modified, added, and deleted files under src/ (leaving docs/ unchanged).
      await f.write('src/app.ts', 'export const v = 2\n')
      await f.write('src/utils/added.ts', 'export const added = true\n')
      await f.remove('src/legacy/drop.ts')
      shas.update = f.commit('Update src', '2026-11-02T10:00:00Z')

      // Staged changes under src/: 1 modified, 2 added (one also modified in worktree), 1 deleted.
      await f.write('src/app.ts', 'export const v = 3\n')
      await f.write('src/utils/staged-new.ts', 'export const s = 1\n')
      await f.write('src/utils/both.ts', 'export const both = 1\n')
      f.git(['rm', 'src/utils/old.ts'])
      f.git(['add', 'src/app.ts', 'src/utils/staged-new.ts', 'src/utils/both.ts'])

      // Unstaged changes under src/: 1 modified (both.ts), 1 untracked (added).
      await f.write('src/utils/both.ts', 'export const both = 2\n')
      await f.write('src/utils/untracked.ts', 'export const u = 1\n')
    })

    const { page } = await open(fixture)
    const folderCountsOf = async (folder: ReturnType<typeof page.locator>) => {
      const container = folder.getByTestId('folder-change-counts')
      if ((await container.count()) === 0) return null
      return container.locator('[data-change-kind]').evaluateAll((els) =>
        els.map((el) => [el.getAttribute('data-change-kind'), Number(el.textContent?.trim() ?? '0')]),
      )
    }

    // 1. Working tree changes (RightPanel)
    await openChanges(page)
    const commitPanel = page.getByTestId('commit-panel')
    const unstaged = commitPanel.getByTestId('unstaged-files')
    const staged = commitPanel.getByTestId('staged-files')
    await commitPanel.getByRole('radio', { name: 'Tree' }).click()

    await unstaged.locator('[data-folder="src"]').waitFor()
    await staged.locator('[data-folder="src"]').waitFor()

    // Expanded folders omit counts.
    expect(await unstaged.getByTestId('folder-change-counts').count()).toBe(0)
    expect(await staged.getByTestId('folder-change-counts').count()).toBe(0)

    // Collapse nested & root folders in Unstaged: both.ts is modified (M) in worktree, untracked.ts is added (?).
    await unstaged.locator('[data-folder="src/utils"]').click()
    await expect.poll(() => folderCountsOf(unstaged.locator('[data-folder="src/utils"]'))).toEqual([
      ['modified', 1],
      ['added', 1],
    ])
    await unstaged.locator('[data-folder="src"]').click()
    await expect.poll(() => folderCountsOf(unstaged.locator('[data-folder="src"]'))).toEqual([
      ['modified', 1],
      ['added', 1],
    ])

    // Collapse root folder in Staged: app.ts (M), staged-new.ts (A), both.ts (A in index), old.ts (D).
    await staged.locator('[data-folder="src"]').click()
    await expect.poll(() => folderCountsOf(staged.locator('[data-folder="src"]'))).toEqual([
      ['modified', 1],
      ['added', 2],
      ['deleted', 1],
    ])

    // Expanding the folder again removes its counts.
    await staged.locator('[data-folder="src"]').click()
    await expect.poll(() => folderCountsOf(staged.locator('[data-folder="src"]'))).toBeNull()

    // 2. Commit details (DiffFileList)
    await graphRow(page, shas.update).click()
    const list = page.getByTestId('diff-file-list')
    await list.locator('[data-folder="src"]').waitFor()
    expect(await list.getByTestId('folder-change-counts').count()).toBe(0)

    // Collapse src/ -> 1 modified (app.ts), 1 added (utils/added.ts), 1 deleted (legacy/drop.ts).
    await list.locator('[data-folder="src"]').click()
    await expect.poll(() => folderCountsOf(list.locator('[data-folder="src"]'))).toEqual([
      ['modified', 1],
      ['added', 1],
      ['deleted', 1],
    ])

    // View all files: unchanged folder docs/ has no counts when collapsed, and src/ still counts only changed files.
    await list.getByTestId('view-all-files').check()
    await list.locator('[data-folder="docs"]').waitFor()
    await list.locator('[data-folder="docs"]').click()
    await expect.poll(() => folderCountsOf(list.locator('[data-folder="docs"]'))).toBeNull()
    await expect.poll(() => folderCountsOf(list.locator('[data-folder="src"]'))).toEqual([
      ['modified', 1],
      ['added', 1],
      ['deleted', 1],
    ])
  })
})
