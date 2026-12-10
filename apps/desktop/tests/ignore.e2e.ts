import { promises as fs } from 'node:fs'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, openChanges, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

async function open(fixture: Fixture, picks?: string[]): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir, picks })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

const unstaged = (page: LaunchedApp['page'], file: string) => page.locator(`[data-testid="unstaged-files"] [data-file="${file}"]`)
const unstagedFolder = (page: LaunchedApp['page'], folder: string) =>
  page.locator(`[data-testid="unstaged-files"] [data-folder="${folder}"]`)
const staged = (page: LaunchedApp['page'], file: string) => page.locator(`[data-testid="staged-files"] [data-file="${file}"]`)
const stagedFolder = (page: LaunchedApp['page'], folder: string) =>
  page.locator(`[data-testid="staged-files"] [data-folder="${folder}"]`)
const conflicted = (page: LaunchedApp['page'], file: string) => page.locator(`[data-testid="conflicted-files"] [data-file="${file}"]`)

/**
 * Create files outside the app, open the working tree's changes from the graph's WIP row, and wait
 * until each is listed there as an unstaged change.
 */
async function addOnDisk(page: LaunchedApp['page'], fixture: Fixture, files: Record<string, string>): Promise<void> {
  for (const [file, content] of Object.entries(files)) await fixture.write(file, content)
  await openChanges(page)
  for (const file of Object.keys(files)) await unstaged(page, file).waitFor()
}

/** Right-click a file and pick a rule from its Ignore submenu. */
async function ignore(page: LaunchedApp['page'], file: string, rule: string): Promise<void> {
  await unstaged(page, file).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Ignore' }).click()
  await page.getByRole('menuitem', { name: rule }).click()
}

describe('ignoring files', () => {
  test('ignores a file, an extension and a folder, each by a rule in the .gitignore at the root', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('.gitignore', 'node_modules')
      await f.write('README.md', '# demo\n')
      f.commit('First')
    })
    const { page } = await open(fixture)
    await addOnDisk(page, fixture, { 'build/a.log': 'a', 'build/c.txt': 'c', 'src/b.log': 'b', 'root.log': 'r' })

    // The file alone.
    await ignore(page, 'build/a.log', 'Ignore this file')
    await waitFor(() => fixture.read('.gitignore'), (text) => text.includes('/build/a.log\n'), 'the rule to be written')
    // The rule goes on a new line after a last line that had no newline of its own.
    expect(await fixture.read('.gitignore')).toBe('node_modules\n/build/a.log\n')
    await unstaged(page, 'build/a.log').waitFor({ state: 'detached' })
    for (const file of ['build/c.txt', 'src/b.log', 'root.log', '.gitignore']) await unstaged(page, file).waitFor()
    expect(fixture.git(['status', '--porcelain', '--untracked-files=all'])).not.toContain('build/a.log')

    // A file at the root has no folder to offer.
    await unstaged(page, 'root.log').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Ignore' }).click()
    expect(await page.getByRole('menuitem', { name: 'Ignore the folder it is in' }).getAttribute('aria-disabled')).toBe('true')
    await page.keyboard.press('Escape')

    // Every file with the extension, wherever it is.
    await ignore(page, 'src/b.log', 'Ignore all *.log files')
    await waitFor(() => fixture.read('.gitignore'), (text) => text.includes('*.log\n'), 'the rule to be written')
    await unstaged(page, 'root.log').waitFor({ state: 'detached' })
    await unstaged(page, 'src/b.log').waitFor({ state: 'detached' })
    await unstaged(page, 'build/c.txt').waitFor()

    // Everything in the folder.
    await ignore(page, 'build/c.txt', 'Ignore the “build” folder')
    await waitFor(() => fixture.read('.gitignore'), (text) => text.includes('/build/\n'), 'the rule to be written')
    await unstaged(page, 'build/c.txt').waitFor({ state: 'detached' })
    expect(await fixture.read('.gitignore')).toBe('node_modules\n/build/a.log\n*.log\n/build/\n')
    // Only the changed .gitignore is left to commit.
    await expect.poll(() => page.locator('[data-testid="unstaged-files"] [data-file]').count()).toBe(1)
    await unstaged(page, '.gitignore').waitFor()
  })

  test('for a file git tracks, asks whether to stop tracking it; the file itself always stays', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('app.log', 'first\n')
      await f.write('keep.log', 'kept\n')
      f.commit('First')
    })
    const { page } = await open(fixture)
    await addOnDisk(page, fixture, { 'app.log': 'second\n' })
    const ask = page.getByRole('dialog')

    // Declined: nothing is written.
    await ignore(page, 'app.log', 'Ignore this file')
    await ask.getByRole('heading', { name: 'Ignore "app.log"?' }).waitFor()
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await ask.waitFor({ state: 'detached' })
    expect(await fixture.exists('.gitignore')).toBe(false)

    // Ignore alone: git goes on tracking the file, so its change is still listed.
    await ignore(page, 'app.log', 'Ignore this file')
    await ask.getByRole('button', { name: 'Ignore', exact: true }).click()
    await waitFor(() => fixture.read('.gitignore').catch(() => ''), (text) => text === '/app.log\n', 'the rule to be written')
    await unstaged(page, 'app.log').waitFor()
    await unstaged(page, '.gitignore').waitFor()
    expect(fixture.git(['ls-files', '--', 'app.log']).trim()).toBe('app.log')

    // The rule is there already; what is added now is the removal from the index.
    await ignore(page, 'app.log', 'Ignore this file')
    await ask.getByRole('button', { name: 'Ignore and stop tracking' }).click()
    await waitFor(() => fixture.git(['ls-files', '--', 'app.log']).trim(), (listed) => listed === '', 'the file to leave the index')
    // On disk all the same, and shown as a staged deletion, which can be undone by unstaging it.
    expect(await fixture.read('app.log')).toBe('second\n')
    await staged(page, 'app.log').waitFor()
    await unstaged(page, 'app.log').waitFor({ state: 'detached' })
    expect(await fixture.read('.gitignore')).toBe('/app.log\n')
    // The other file with that extension is not touched by a rule for one file.
    expect(fixture.git(['ls-files', '--', 'keep.log']).trim()).toBe('keep.log')
  })

  test('offers only the rule for a file in a merge conflict', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('shared.log', 'base\n')
      f.commit('Base', '2026-11-01T10:00:00Z')
      f.git(['checkout', '-q', '-b', 'other'])
      await f.write('shared.log', 'theirs\n')
      f.commit('Theirs', '2026-11-01T11:00:00Z')
      f.git(['checkout', '-q', 'main'])
      await f.write('shared.log', 'ours\n')
      f.commit('Ours', '2026-11-01T12:00:00Z')
    })
    // The conflicting merge is left for the app to find in progress.
    // Git fails on the conflict, which is the point here.
    try {
      fixture.git(['merge', 'other'])
    } catch {
      // The conflict is what the test needs.
    }
    const { page } = await open(fixture)
    // The conflict is listed with the working tree's changes, which the WIP row opens.
    await openChanges(page)
    await conflicted(page, 'shared.log').waitFor()

    await conflicted(page, 'shared.log').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Ignore' }).click()
    await page.getByRole('menuitem', { name: 'Ignore this file' }).click()
    await waitFor(() => fixture.read('.gitignore').catch(() => ''), (text) => text === '/shared.log\n', 'the rule to be written')
    expect(await page.getByRole('dialog').count()).toBe(0)
    // Still in the conflict, which a rule does not resolve.
    await conflicted(page, 'shared.log').waitFor()
  })

  test('ignores a folder from the tree view context menu and handles dotfiles without an extension', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      await f.write('docs/guide.md', 'v1\n')
      f.commit('First')
    })
    const { page } = await open(fixture)
    await addOnDisk(page, fixture, {
      'sr-agent-portal-mobile/.expo/dev/logs/export.log': 'log\n',
      'tv-client-website-e2e/.env': 'SECRET=1\n',
      'docs/guide.md': 'v2\n',
      'docs/draft.md': 'draft\n',
    })

    // Dotfiles have no extension, so the extension rule is disabled while ignoring the file itself works.
    await unstaged(page, 'tv-client-website-e2e/.env').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Ignore' }).click()
    expect(await page.getByRole('menuitem', { name: 'Ignore all files with this extension' }).getAttribute('aria-disabled')).toBe('true')
    await page.getByRole('menuitem', { name: 'Ignore this file' }).click()
    await waitFor(() => fixture.read('.gitignore').catch(() => ''), (text) => text.includes('/tv-client-website-e2e/.env\n'), '.env to be ignored')
    await unstaged(page, 'tv-client-website-e2e/.env').waitFor({ state: 'detached' })

    // Switch to Tree view and right-click a nested folder to add it to .gitignore.
    await page.getByRole('radiogroup', { name: 'Show files' }).getByRole('radio', { name: 'Tree' }).click()
    await unstagedFolder(page, 'sr-agent-portal-mobile/.expo').waitFor()
    await unstagedFolder(page, 'sr-agent-portal-mobile/.expo').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Ignore all files in “sr-agent-portal-mobile/.expo/”' }).click()
    await waitFor(
      () => fixture.read('.gitignore'),
      (text) => text.includes('/sr-agent-portal-mobile/.expo/\n'),
      'nested folder rule to be written',
    )
    await unstaged(page, 'sr-agent-portal-mobile/.expo/dev/logs/export.log').waitFor({ state: 'detached' })

    // A folder containing tracked files prompts to stop tracking them too.
    const ask = page.getByRole('dialog')
    await unstagedFolder(page, 'docs').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Ignore all files in “docs/”' }).click()
    await ask.getByRole('heading', { name: 'Ignore "docs/"?' }).waitFor()
    await ask.getByRole('button', { name: 'Ignore', exact: true }).click()
    await waitFor(() => fixture.read('.gitignore'), (text) => text.includes('/docs/\n'), 'docs folder rule to be written')
    await unstaged(page, 'docs/draft.md').waitFor({ state: 'detached' })
    await unstaged(page, 'docs/guide.md').waitFor()

    // Choosing "Ignore and stop tracking" removes tracked files in the folder from the index.
    await unstagedFolder(page, 'docs').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Ignore all files in “docs/”' }).click()
    await ask.getByRole('button', { name: 'Ignore and stop tracking' }).click()
    await waitFor(() => fixture.git(['ls-files', '--', 'docs/']).trim(), (listed) => listed === '', 'docs files to leave index')
    await staged(page, 'docs/guide.md').waitFor()
    expect(await fixture.read('docs/guide.md')).toBe('v2\n')
  })
})

describe('pending changes context menus', () => {
  test('supports folder actions: stage, unstage, stash, patch, create file, discard, and hover menu', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('docs/a.md', 'a1\n')
      await f.write('docs/b.md', 'b1\n')
      await f.write('other.txt', 'keep\n')
      f.commit('First')
    })
    const folderPatch = fixture.path('docs-folder.patch')
    const { page } = await open(fixture, [folderPatch])
    await addOnDisk(page, fixture, { 'docs/a.md': 'a2\n', 'docs/c.md': 'c1\n', 'other.txt': 'changed\n' })

    await page.getByRole('radiogroup', { name: 'Show files' }).getByRole('radio', { name: 'Tree' }).click()
    await unstagedFolder(page, 'docs').waitFor()

    // Create a patch from all changes in the folder (both modified and untracked).
    await unstagedFolder(page, 'docs').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Create patch from folder changes…' }).click()
    await page.getByRole('menuitem', { name: 'Save to file…' }).click()
    await page.getByText('Patch saved').waitFor()
    const patchText = await fs.readFile(folderPatch, 'utf8')
    expect(patchText).toContain('diff --git a/docs/a.md b/docs/a.md')
    expect(patchText).toContain('diff --git a/docs/c.md b/docs/c.md')
    expect(patchText).not.toContain('other.txt')

    // Stage folder and Unstage folder from the context menu.
    await unstagedFolder(page, 'docs').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Stage folder' }).click()
    await stagedFolder(page, 'docs').waitFor()
    await unstagedFolder(page, 'docs').waitFor({ state: 'detached' })

    await stagedFolder(page, 'docs').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Unstage folder' }).click()
    await unstagedFolder(page, 'docs').waitFor()
    await stagedFolder(page, 'docs').waitFor({ state: 'detached' })

    // Stash folder only stashes files under docs/, leaving other.txt untouched.
    await unstagedFolder(page, 'docs').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Stash folder' }).click()
    await unstagedFolder(page, 'docs').waitFor({ state: 'detached' })
    await unstaged(page, 'other.txt').waitFor()
    expect(await fixture.read('docs/a.md')).toBe('a1\n')
    expect(await fixture.exists('docs/c.md')).toBe(false)
    expect(fixture.git(['stash', 'list'])).toContain('Stash docs/')

    // Create a file in this folder pre-fills the folder path.
    await addOnDisk(page, fixture, { 'docs/a.md': 'a3\n' })
    const folderRow = unstagedFolder(page, 'docs')
    await folderRow.hover()
    await folderRow.getByRole('button', { name: 'More', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Create a file in this folder…' }).click()
    const newFileDialog = page.getByRole('dialog')
    const pathInput = newFileDialog.getByLabel('Path', { exact: true })
    expect(await pathInput.inputValue()).toBe('docs/')
    await pathInput.fill('docs/created.txt')
    await newFileDialog.getByRole('button', { name: 'Create file' }).click()
    await page.getByRole('textbox', { name: 'File content' }).waitFor()
    await page.getByTestId('close-view').click()
    const savePrompt = page.getByRole('dialog')
    await savePrompt.getByRole('heading', { name: 'Save changes?' }).waitFor()
    await savePrompt.getByRole('button', { name: "Don't save" }).click()
    await savePrompt.waitFor({ state: 'detached' })
    await unstaged(page, 'docs/created.txt').waitFor()

    // Discard all changes in folder discards docs/a.md and docs/created.txt while keeping other.txt.
    await unstagedFolder(page, 'docs').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Discard all changes in folder…' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Discard', exact: true }).click()
    await unstagedFolder(page, 'docs').waitFor({ state: 'detached' })
    await unstaged(page, 'other.txt').waitFor()
    expect(await fixture.read('docs/a.md')).toBe('a1\n')
    expect(await fixture.exists('docs/created.txt')).toBe(false)
  })

  test('supports file actions: stash file, create patch from file changes, and external diff tool state', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('notes.txt', 'original\n')
      await f.write('other.txt', 'keep\n')
      f.commit('First')
    })
    const modPatch = fixture.path('notes.patch')
    const newPatch = fixture.path('fresh.patch')
    const { page } = await open(fixture, [newPatch, modPatch])
    await addOnDisk(page, fixture, { 'notes.txt': 'edited\n', 'fresh.txt': 'brand new\n', 'other.txt': 'untouched\n' })

    // Untracked file disables external diff tool, yet still allows creating a patch and stashing.
    await unstaged(page, 'fresh.txt').click({ button: 'right' })
    expect(await page.getByRole('menuitem', { name: 'Open in external diff tool' }).getAttribute('aria-disabled')).toBe('true')
    await page.getByRole('menuitem', { name: 'Create patch from file changes…' }).click()
    await page.getByRole('menuitem', { name: 'Save to file…' }).click()
    await waitFor(() => fs.readFile(newPatch, 'utf8').catch(() => ''), (text) => text.includes('+brand new'), 'fresh.patch to be saved')

    // Modified file enables external diff tool, creates a patch, and stashes only itself.
    await unstaged(page, 'notes.txt').click({ button: 'right' })
    expect(await page.getByRole('menuitem', { name: 'Open in external diff tool' }).getAttribute('aria-disabled')).not.toBe('true')
    await page.getByRole('menuitem', { name: 'Create patch from file changes…' }).click()
    await page.getByRole('menuitem', { name: 'Save to file…' }).click()
    await waitFor(() => fs.readFile(modPatch, 'utf8').catch(() => ''), (text) => text.includes('+edited'), 'notes.patch to be saved')

    await unstaged(page, 'notes.txt').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Stash file' }).click()
    await unstaged(page, 'notes.txt').waitFor({ state: 'detached' })
    expect(await fixture.read('notes.txt')).toBe('original\n')
    await unstaged(page, 'other.txt').waitFor()

    await unstaged(page, 'fresh.txt').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Stash file' }).click()
    await unstaged(page, 'fresh.txt').waitFor({ state: 'detached' })
    expect(await fixture.exists('fresh.txt')).toBe(false)
    await unstaged(page, 'other.txt').waitFor()
  })
})
