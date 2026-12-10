import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import type { Page } from 'playwright-core'
import { cleanupFixtures, createFixture, type Fixture } from './fixture'
import {
  launchApp,
  openChanges,
  readSaveDialogs,
  readStubbedClipboard,
  waitFor,
  writeStubbedClipboard,
  type LaunchedApp,
} from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

const MAC = process.platform === 'darwin'
const TOGGLE = MAC ? 'Meta' : 'Control'

const unstagedRow = (page: Page, filePath: string) => page.locator(`[data-testid="unstaged-files"] [data-file="${filePath}"]`)
const stagedRow = (page: Page, filePath: string) => page.locator(`[data-testid="staged-files"] [data-file="${filePath}"]`)
const unstagedFolder = (page: Page, folderPath: string) =>
  page.locator(`[data-testid="unstaged-files"] [data-folder="${folderPath}"]`)

async function openRepo(fixture: Fixture, picks: string[] = []): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir, picks, mockClipboard: true })
  await app.page.getByTestId('repo-view').waitFor()
  await openChanges(app.page)
  return app
}

async function selectedPaths(page: Page, side: 'unstaged' | 'staged'): Promise<string[]> {
  return page
    .locator(`[data-testid="${side}-files"] [data-file][data-selected="true"]`)
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-file') ?? ''))
}

async function pickSubmenu(page: Page, itemLabel: string, destination: 'Save to file…' | 'Copy to clipboard'): Promise<void> {
  await page.getByRole('menuitem', { name: itemLabel, exact: true }).hover()
  await page.getByRole('menuitem', { name: destination, exact: true }).click()
}

async function waitForPatchFile(filePath: string): Promise<string> {
  return waitFor(
    () => fs.readFile(filePath, 'utf8').catch(() => ''),
    (text) => text.length > 0,
    `patch file ${path.basename(filePath)} to be written`,
  )
}

describe('working-tree changes multi-selection', () => {
  test('supports toggle, range, plain click, Escape, click-outside, diff independence, and right-click selection in Path and Tree modes', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'a0\n')
      await f.write('b.txt', 'b0\n')
      await f.write('docs/c.txt', 'c0\n')
      await f.write('docs/d.txt', 'd0\n')
      await f.write('z.txt', 'z0\n')
      await f.write('staged-a.txt', 'sa0\n')
      await f.write('staged-b.txt', 'sb0\n')
      f.commit('First')

      await f.write('a.txt', 'a1\n')
      await f.write('b.txt', 'b1\n')
      await f.write('docs/c.txt', 'c1\n')
      await f.write('docs/d.txt', 'd1\n')
      await f.write('z.txt', 'z1\n')
      await f.write('staged-a.txt', 'sa1\n')
      await f.write('staged-b.txt', 'sb1\n')
      f.git(['add', 'staged-a.txt', 'staged-b.txt'])
    })

    const launched = await openRepo(fixture)
    const { page } = launched

    // Path mode: plain click opens diff and sets single-row anchor without visual multi-selection ring
    await unstagedRow(page, 'a.txt').click()
    await page.getByTestId('diff-view').waitFor()
    await expect.poll(() => page.getByTestId('diff-title').innerText()).toContain('a.txt')
    expect(await selectedPaths(page, 'unstaged')).toEqual(['a.txt'])
    expect(await page.locator('[data-testid="unstaged-files"] .og-row--selected').count()).toBe(0)

    // Shift-click extends contiguously in Path order and does NOT change the open diff
    await unstagedRow(page, 'docs/c.txt').click({ modifiers: ['Shift'] })
    expect(await selectedPaths(page, 'unstaged')).toEqual(['a.txt', 'b.txt', 'docs/c.txt'])
    expect(await page.getByTestId('diff-title').innerText()).toContain('a.txt')

    // Cmd/Ctrl-click toggles rows in and out without closing or switching the open diff
    await unstagedRow(page, 'z.txt').click({ modifiers: [TOGGLE] })
    expect(await selectedPaths(page, 'unstaged')).toEqual(['a.txt', 'b.txt', 'docs/c.txt', 'z.txt'])
    await unstagedRow(page, 'b.txt').click({ modifiers: [TOGGLE] })
    expect(await selectedPaths(page, 'unstaged')).toEqual(['a.txt', 'docs/c.txt', 'z.txt'])
    expect(await page.getByTestId('diff-title').innerText()).toContain('a.txt')

    // Opening a diff via context menu "View unstaged changes" preserves the multi-selection
    await unstagedRow(page, 'docs/c.txt').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Create patch from 3 selected files…', exact: true }).waitFor()
    await page.getByRole('menuitem', { name: 'View unstaged changes', exact: true }).click()
    await expect.poll(() => page.getByTestId('diff-title').innerText()).toContain('docs/c.txt')
    expect(await selectedPaths(page, 'unstaged')).toEqual(['a.txt', 'docs/c.txt', 'z.txt'])

    // Other menu actions on a multi-selection (e.g. Stage file) still act only on the right-clicked file
    await unstagedRow(page, 'z.txt').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Stage file', exact: true }).click()
    await stagedRow(page, 'z.txt').waitFor()
    await unstagedRow(page, 'z.txt').waitFor({ state: 'detached' })
    expect(await selectedPaths(page, 'unstaged')).toEqual(['a.txt', 'docs/c.txt'])

    // Right-clicking an unselected row reduces selection to that row
    await unstagedRow(page, 'b.txt').click({ button: 'right' })
    expect(await page.getByRole('menuitem', { name: /selected files/ }).count()).toBe(0)
    expect(await selectedPaths(page, 'unstaged')).toEqual(['b.txt'])
    await page.keyboard.press('Escape') // close context menu

    // Escape clears explicit multi-selection without closing the open diff or right panel
    await unstagedRow(page, 'a.txt').click({ modifiers: [TOGGLE] })
    expect(await selectedPaths(page, 'unstaged')).toEqual(['a.txt', 'b.txt'])
    await page.keyboard.press('Escape')
    expect(await selectedPaths(page, 'unstaged')).toEqual([])
    expect(await page.getByTestId('diff-view').isVisible()).toBe(true)
    expect(await page.getByTestId('commit-panel').isVisible()).toBe(true)

    // Plain click outside the list clears selection too
    await unstagedRow(page, 'a.txt').click({ modifiers: [TOGGLE] })
    await unstagedRow(page, 'b.txt').click({ modifiers: [TOGGLE] })
    expect(await selectedPaths(page, 'unstaged')).toEqual(['a.txt', 'b.txt'])
    await page.getByTestId('commit-summary').click()
    expect(await selectedPaths(page, 'unstaged')).toEqual([])

    // Descending sort + Tree mode + Staged Files multi-selection
    await page.getByRole('radiogroup', { name: 'Show files' }).getByRole('radio', { name: 'Tree' }).click()
    await unstagedFolder(page, 'docs').waitFor()
    await page.getByTestId('sort-files').click()
    // Folders come before files; within each, descending puts docs/d.txt -> docs/c.txt -> b.txt -> a.txt.
    await unstagedRow(page, 'docs/d.txt').click({ modifiers: [TOGGLE] })
    await unstagedRow(page, 'b.txt').click({ modifiers: ['Shift'] })
    expect(await selectedPaths(page, 'unstaged')).toEqual(['docs/d.txt', 'docs/c.txt', 'b.txt'])

    // Staged Files supports multi-selection as well (descending order puts staged-b.txt before staged-a.txt)
    await stagedRow(page, 'staged-a.txt').click({ modifiers: [TOGGLE] })
    await stagedRow(page, 'staged-b.txt').click({ modifiers: [TOGGLE] })
    expect(await selectedPaths(page, 'staged')).toEqual(['staged-b.txt', 'staged-a.txt'])
    expect(await selectedPaths(page, 'unstaged')).toEqual([])

    await stagedRow(page, 'staged-a.txt').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Create patch from 2 selected files…', exact: true }).waitFor()
    await page.keyboard.press('Escape')

    // Plain click resets selection to that single row and opens its diff
    await unstagedRow(page, 'a.txt').click()
    expect(await selectedPaths(page, 'unstaged')).toEqual(['a.txt'])
    await expect.poll(() => page.getByTestId('diff-title').innerText()).toContain('a.txt')
  })
})

describe('export working-tree patches (save, copy, all entry points, round-trip)', () => {
  test('exports via one file, diff toolbar, N selected, all unstaged/filtered, all staged, and folder; handles empty/large/no-changes', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('docs/guide.md', 'guide v1\n')
      await f.write('docs/notes.md', 'notes v1\n')
      await f.write('src/app.ts', 'const a = 1\n')
      await f.write('staged.txt', 'staged v1\n')
      await f.write('revert-me.txt', 'same\n')
      f.commit('Initial')

      await f.write('docs/guide.md', 'guide v2\n')
      await f.write('docs/notes.md', 'notes v2\n')
      await f.write('docs/new-doc.md', 'brand new doc\n')
      await f.write('src/app.ts', 'const a = 2\n')
      await f.write('revert-me.txt', 'temporary\n')
      await f.write('staged.txt', 'staged v2\n')
      f.git(['add', 'staged.txt'])
    })

    const singleFileOut = fixture.path('out/single.patch')
    const toolbarFileOut = fixture.path('out/toolbar.patch')
    const sameFolderOut = fixture.path('out/same-folder.patch')
    const crossFolderOut = fixture.path('out/cross-folder.patch')
    const folderOut = fixture.path('out/folder.patch')
    const allUnstagedOut = fixture.path('out/all-unstaged.patch')
    const filteredUnstagedOut = fixture.path('out/filtered-unstaged.patch')
    const allStagedOut = fixture.path('out/all-staged.patch')
    const bigOut = fixture.path('out/big.patch')

    const launched = await openRepo(fixture, [
      singleFileOut,
      toolbarFileOut,
      sameFolderOut,
      crossFolderOut,
      folderOut,
      allUnstagedOut,
      filteredUnstagedOut,
      allStagedOut,
      bigOut,
    ])
    const { page, userDataDir } = launched
    const repoName = path.basename(fixture.dir)

    // 1. One file (context menu): Save vs Copy byte-identical, 0 extra dialogs on Copy
    await unstagedRow(page, 'src/app.ts').click({ button: 'right' })
    await pickSubmenu(page, 'Create patch from file changes…', 'Save to file…')
    const singlePatch = await waitForPatchFile(singleFileOut)
    await page.getByText('Patch saved').first().waitFor()
    expect(singlePatch).toContain('diff --git a/src/app.ts b/src/app.ts')
    expect(singlePatch).toContain('+const a = 2')

    const dialogs = await readSaveDialogs(userDataDir)
    expect(dialogs.at(-1)?.defaultPath).toBe('app.ts.patch')
    const dialogCountAfterSingleSave = dialogs.length

    await writeStubbedClipboard(page, '')
    await unstagedRow(page, 'src/app.ts').click({ button: 'right' })
    await pickSubmenu(page, 'Create patch from file changes…', 'Copy to clipboard')
    await expect.poll(() => readStubbedClipboard(page)).toBe(singlePatch)
    await page.getByText('Patch copied').first().waitFor()
    expect((await readSaveDialogs(userDataDir)).length).toBe(dialogCountAfterSingleSave)

    // 2. One file from DiffToolbar "More file actions" menu
    await unstagedRow(page, 'docs/new-doc.md').click()
    await page.getByTestId('diff-view').waitFor()
    await page.getByRole('button', { name: 'More file actions' }).click()
    await pickSubmenu(page, 'Create patch from file changes…', 'Save to file…')
    const toolbarPatch = await waitForPatchFile(toolbarFileOut)
    expect(toolbarPatch).toContain('diff --git a/docs/new-doc.md b/docs/new-doc.md')
    expect(toolbarPatch).toContain('+brand new doc')

    await writeStubbedClipboard(page, '')
    await page.getByRole('button', { name: 'More file actions' }).click()
    await pickSubmenu(page, 'Create patch from file changes…', 'Copy to clipboard')
    await expect.poll(() => readStubbedClipboard(page)).toBe(toolbarPatch)

    // 3. Many files in same folder -> default filename <n>-files.patch
    await unstagedRow(page, 'docs/guide.md').click({ modifiers: [TOGGLE] })
    await unstagedRow(page, 'docs/notes.md').click({ modifiers: [TOGGLE] })
    await unstagedRow(page, 'docs/guide.md').click({ button: 'right' })
    await pickSubmenu(page, 'Create patch from 2 selected files…', 'Save to file…')
    const sameFolderPatch = await waitForPatchFile(sameFolderOut)
    expect(sameFolderPatch).toContain('docs/guide.md')
    expect(sameFolderPatch).toContain('docs/notes.md')
    expect((await readSaveDialogs(userDataDir)).at(-1)?.defaultPath).toBe('2-files.patch')

    // 4. Many files across folders -> default filename changes.patch, Copy byte-identical
    await unstagedRow(page, 'src/app.ts').click({ modifiers: [TOGGLE] })
    await unstagedRow(page, 'src/app.ts').click({ button: 'right' })
    await pickSubmenu(page, 'Create patch from 3 selected files…', 'Save to file…')
    const crossFolderPatch = await waitForPatchFile(crossFolderOut)
    expect((await readSaveDialogs(userDataDir)).at(-1)?.defaultPath).toBe('changes.patch')
    const countBeforeCopy = (await readSaveDialogs(userDataDir)).length

    await writeStubbedClipboard(page, '')
    await unstagedRow(page, 'src/app.ts').click({ button: 'right' })
    await pickSubmenu(page, 'Create patch from 3 selected files…', 'Copy to clipboard')
    await expect.poll(() => readStubbedClipboard(page)).toBe(crossFolderPatch)
    expect((await readSaveDialogs(userDataDir)).length).toBe(countBeforeCopy)

    // 5. Existing folder action in Tree mode
    await page.getByRole('radiogroup', { name: 'Show files' }).getByRole('radio', { name: 'Tree' }).click()
    await unstagedFolder(page, 'docs').waitFor()
    await unstagedFolder(page, 'docs').click({ button: 'right' })
    await pickSubmenu(page, 'Create patch from folder changes…', 'Save to file…')
    const folderPatch = await waitForPatchFile(folderOut)
    expect(folderPatch).toContain('docs/guide.md')
    expect(folderPatch).toContain('docs/new-doc.md')
    expect(folderPatch).not.toContain('src/app.ts')

    await writeStubbedClipboard(page, '')
    await unstagedFolder(page, 'docs').click({ button: 'right' })
    await pickSubmenu(page, 'Create patch from folder changes…', 'Copy to clipboard')
    await expect.poll(() => readStubbedClipboard(page)).toBe(folderPatch)

    // 6. All unstaged changes (includes untracked), filename <repo>-unstaged.patch
    await page.getByTestId('unstaged-more').click()
    await pickSubmenu(page, 'Create patch from all unstaged changes', 'Save to file…')
    const allUnstagedPatch = await waitForPatchFile(allUnstagedOut)
    expect(allUnstagedPatch).toContain('docs/new-doc.md')
    expect(allUnstagedPatch).toContain('src/app.ts')
    expect((await readSaveDialogs(userDataDir)).at(-1)?.defaultPath).toBe(`${repoName}-unstaged.patch`)

    await writeStubbedClipboard(page, '')
    await page.getByTestId('unstaged-more').click()
    await pickSubmenu(page, 'Create patch from all unstaged changes', 'Copy to clipboard')
    await expect.poll(() => readStubbedClipboard(page)).toBe(allUnstagedPatch)

    // 7. Filtered unstaged changes -> label reflects narrowed scope & patch covers only matching files
    await page.getByTestId('file-filter').fill('docs/')
    await page.getByTestId('unstaged-more').click()
    await pickSubmenu(page, 'Create patch from 3 matching files…', 'Save to file…')
    const filteredPatch = await waitForPatchFile(filteredUnstagedOut)
    expect(filteredPatch).toContain('docs/guide.md')
    expect(filteredPatch).toContain('docs/new-doc.md')
    expect(filteredPatch).not.toContain('src/app.ts')
    await page.getByTestId('file-filter').fill('')

    // 8. All staged changes -> <repo>-staged.patch
    await page.getByTestId('staged-more').click()
    await pickSubmenu(page, 'Create patch from all staged changes', 'Save to file…')
    const allStagedPatch = await waitForPatchFile(allStagedOut)
    expect(allStagedPatch).toContain('diff --git a/staged.txt b/staged.txt')
    expect(allStagedPatch).toContain('+staged v2')
    expect(allStagedPatch).not.toContain('src/app.ts')
    expect((await readSaveDialogs(userDataDir)).at(-1)?.defaultPath).toBe(`${repoName}-staged.patch`)

    await writeStubbedClipboard(page, '')
    await page.getByTestId('staged-more').click()
    await pickSubmenu(page, 'Create patch from all staged changes', 'Copy to clipboard')
    await expect.poll(() => readStubbedClipboard(page)).toBe(allStagedPatch)

    // 9. Empty group disables header action
    await page.getByTestId('unstage-all').click()
    await stagedRow(page, 'staged.txt').waitFor({ state: 'detached' })
    await page.getByTestId('staged-more').click()
    expect(await page.getByRole('menuitem', { name: 'Create patch from all staged changes', exact: true }).getAttribute('aria-disabled')).toBe('true')
    await page.keyboard.press('Escape')

    // 10. Large patch (> 200KB) is written and copied in full with zero truncation
    const largeBody = Array.from({ length: 4000 }, (_, i) => `big-line-${i}-${'y'.repeat(56)}`).join('\n') + '\n'
    await fixture.write('huge.txt', largeBody)
    await unstagedRow(page, 'huge.txt').waitFor()
    await unstagedRow(page, 'huge.txt').scrollIntoViewIfNeeded()
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await unstagedRow(page, 'huge.txt').click({ button: 'right' })
    await pickSubmenu(page, 'Create patch from file changes…', 'Save to file…')
    const bigSaved = await waitForPatchFile(bigOut)
    expect(bigSaved.length).toBeGreaterThan(200 * 1024)
    expect(bigSaved).toContain(`+big-line-3999-${'y'.repeat(56)}`)

    await writeStubbedClipboard(page, '')
    await unstagedRow(page, 'huge.txt').click({ button: 'right' })
    await pickSubmenu(page, 'Create patch from file changes…', 'Copy to clipboard')
    await expect.poll(() => readStubbedClipboard(page)).toBe(bigSaved)
  })

  test('aborts with "No changes to save" without opening dialogs or touching clipboard', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('revert-me.txt', 'same\n')
      f.commit('Initial')
      await f.write('revert-me.txt', 'temporary\n')
    })
    const { page, userDataDir } = await openRepo(fixture, [fixture.path('unused.patch')])

    await writeStubbedClipboard(page, 'KEEP_CLIPBOARD_INTACT')
    expect((await readSaveDialogs(userDataDir)).length).toBe(0)

    await unstagedRow(page, 'revert-me.txt').click({ button: 'right' })
    await fixture.write('revert-me.txt', 'same\n')
    await pickSubmenu(page, 'Create patch from file changes…', 'Copy to clipboard')
    await page.getByText('No changes to save').first().waitFor()
    expect(await readStubbedClipboard(page)).toBe('KEEP_CLIPBOARD_INTACT')
    expect((await readSaveDialogs(userDataDir)).length).toBe(0)

    await fixture.write('revert-me.txt', 'temporary-again\n')
    await unstagedRow(page, 'revert-me.txt').waitFor()
    await unstagedRow(page, 'revert-me.txt').click({ button: 'right' })
    await fixture.write('revert-me.txt', 'same\n')
    await pickSubmenu(page, 'Create patch from file changes…', 'Save to file…')
    await page.getByText('No changes to save').first().waitFor()
    expect((await readSaveDialogs(userDataDir)).length).toBe(0)
  })

  test('round-trips generated patches (modified, untracked, binary) through the app Apply patch action', async () => {
    const initialBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02])
    const updatedBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xee, 0xdd, 0x42])
    const fixture = await createFixture(async (f) => {
      await f.write('tracked.txt', 'before\n')
      await fs.writeFile(path.join(f.dir, 'icon.bin'), initialBin)
      f.commit('Base')

      await f.write('tracked.txt', 'after\n')
      await f.write('extra/added.txt', 'hello world\n')
      await fs.writeFile(path.join(f.dir, 'icon.bin'), updatedBin)
    })

    const allPatch = fixture.path('roundtrip-all.patch')
    const selectedPatch = fixture.path('roundtrip-selected.patch')
    // Picks: 1st for all-unstaged Save, 2nd for Apply patch…, 3rd for N-selected Save, 4th for Apply patch…
    const { page } = await openRepo(fixture, [allPatch, allPatch, selectedPatch, selectedPatch])

    await page.getByTestId('unstaged-more').click()
    await pickSubmenu(page, 'Create patch from all unstaged changes', 'Save to file…')
    await waitForPatchFile(allPatch)

    // Reset the working tree cleanly
    fixture.git(['checkout', '--', 'tracked.txt', 'icon.bin'])
    await fs.rm(path.join(fixture.dir, 'extra/added.txt'))
    await waitFor(
      () => fixture.git(['status', '--porcelain']).trim(),
      (statusText) => statusText === '',
      'working tree to be clean before applying all-unstaged patch',
    )

    // Apply via the branch menu's "Apply patch…"
    const mainRef = page.locator('[data-testid="graph-row"] [data-ref-kind="local"][data-ref-name="main"]')
    await mainRef.waitFor()
    await mainRef.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Apply patch…', exact: true }).click()
    await page.getByText('Patch applied').first().waitFor()

    expect(await fixture.read('tracked.txt')).toBe('after\n')
    expect(await fixture.read('extra/added.txt')).toBe('hello world\n')
    expect(await fs.readFile(path.join(fixture.dir, 'icon.bin'))).toEqual(updatedBin)

    // Second entry point round-trip: N selected files
    await unstagedRow(page, 'tracked.txt').waitFor()
    await unstagedRow(page, 'tracked.txt').click({ modifiers: [TOGGLE] })
    await unstagedRow(page, 'extra/added.txt').click({ modifiers: [TOGGLE] })
    await unstagedRow(page, 'tracked.txt').click({ button: 'right' })
    await pickSubmenu(page, 'Create patch from 2 selected files…', 'Save to file…')
    await waitForPatchFile(selectedPatch)

    fixture.git(['checkout', '--', 'tracked.txt', 'icon.bin'])
    await fs.rm(path.join(fixture.dir, 'extra/added.txt'))
    await waitFor(
      () => fixture.git(['status', '--porcelain']).trim(),
      (statusText) => statusText === '',
      'working tree to be clean before applying selected patch',
    )

    await mainRef.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Apply patch…', exact: true }).click()
    await waitFor(
      () => fixture.exists('extra/added.txt'),
      (exists) => exists,
      'extra/added.txt to be restored by selected patch',
    )
    expect(await fixture.read('tracked.txt')).toBe('after\n')
    expect(await fixture.read('extra/added.txt')).toBe('hello world\n')
    // Binary file was not in the 2-file selection, so it stays at Base
    expect(await fs.readFile(path.join(fixture.dir, 'icon.bin'))).toEqual(initialBin)
  })
})
