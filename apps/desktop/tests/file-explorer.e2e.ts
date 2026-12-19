import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

const MAC = process.platform === 'darwin'
const SAVE = MAC ? 'Meta+s' : 'Control+s'
const COPY = MAC ? 'Meta+c' : 'Control+c'
const PASTE = MAC ? 'Meta+v' : 'Control+v'

async function makeRepoFixture(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('.gitignore', 'ignored.log\ndist/\n')
    await f.write('README.md', '# Sample Repo\n')
    await f.write('src/app.ts', 'export const hello = "hello"\nexport const HelloWorld = "HelloWorld"\nconst third = hello\n')
    await f.write('src/utils.ts', 'export const add = (a: number, b: number) => a + b\n')
    f.commit('Initial commit', '2026-11-01T10:00:00Z')
    await f.write('ignored.log', 'should be hidden\n')
    await f.write('dist/bundle.js', 'console.log(1)\n')
  })
}

async function open(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

describe('file explorer panel and editor tools', () => {
  test('opens from right-hand Files button, shows current branch/worktree files, filters, and supports view/edit/find/replace', async () => {
    const fixture = await makeRepoFixture()
    const { page, screenshot } = await open(fixture)

    await expect.poll(() => page.getByTestId('file-explorer-panel').count()).toBe(0)
    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()
    await expect.poll(() => page.getByTestId('explorer-branch').innerText()).toBe('main')

    // Tracked files and ignored entries are visible by default; folders start collapsed.
    await page.locator('[data-explorer-file="README.md"]').waitFor()
    const srcFolder = page.locator('[data-explorer-folder="src"]')
    await srcFolder.waitFor()
    expect(await srcFolder.getAttribute('aria-expanded')).toBe('false')
    expect(await page.locator('[data-explorer-file="src/app.ts"]').count()).toBe(0)
    const ignoredLog = page.locator('[data-explorer-file="ignored.log"]')
    await ignoredLog.waitFor()
    expect(await ignoredLog.getAttribute('data-ignored')).toBe('true')
    expect(await ignoredLog.locator('[data-tip="Ignored by Git"]').count()).toBe(1)

    const distFolder = page.locator('[data-explorer-folder="dist"]')
    await distFolder.waitFor()
    expect(await distFolder.getAttribute('data-ignored')).toBe('true')
    expect(await distFolder.getAttribute('aria-expanded')).toBe('false')
    expect(await page.locator('[data-explorer-file="dist/bundle.js"]').count()).toBe(0)

    // Search filter narrows the file list with plain text, globs, inline regex, and regex mode.
    const filter = page.getByTestId('explorer-filter')
    await filter.fill('utils')
    await expect.poll(() => page.locator('[data-explorer-file="src/utils.ts"]').count()).toBe(1)
    await expect.poll(() => page.locator('[data-explorer-file="README.md"]').count()).toBe(0)

    await filter.fill('*.ts')
    await expect.poll(() => page.locator('[data-explorer-file="src/app.ts"]').count()).toBe(1)
    await expect.poll(() => page.locator('[data-explorer-file="src/utils.ts"]').count()).toBe(1)
    await expect.poll(() => page.locator('[data-explorer-file="README.md"]').count()).toBe(0)

    await filter.fill('*.ts !*utils*')
    await expect.poll(() => page.locator('[data-explorer-file="src/app.ts"]').count()).toBe(1)
    await expect.poll(() => page.locator('[data-explorer-file="src/utils.ts"]').count()).toBe(0)

    await filter.fill('/utils\\.ts$/')
    await expect.poll(() => page.locator('[data-explorer-file="src/utils.ts"]').count()).toBe(1)
    await expect.poll(() => page.locator('[data-explorer-file="src/app.ts"]').count()).toBe(0)

    await page.getByTestId('explorer-filter-regex').click()
    await filter.fill('^src/.*\\.ts$')
    await expect.poll(() => page.locator('[data-explorer-file="src/app.ts"]').count()).toBe(1)
    await expect.poll(() => page.locator('[data-explorer-file="src/utils.ts"]').count()).toBe(1)
    await expect.poll(() => page.locator('[data-explorer-file="README.md"]').count()).toBe(0)

    await filter.fill('[unclosed')
    await page.getByTestId('explorer-filter-error').waitFor()
    expect(await page.getByTestId('explorer-filter-error').innerText()).toContain('Invalid regular expression')

    await page.getByTestId('explorer-filter-regex').click()
    await page.getByTestId('explorer-filter-clear').click()
    await page.locator('[data-explorer-file="README.md"]').waitFor()

    // Expanding a collapsed folder reveals its files.
    await srcFolder.click()
    await expect.poll(() => srcFolder.getAttribute('aria-expanded')).toBe('true')
    await page.locator('[data-explorer-file="src/app.ts"]').waitFor()

    // Select a file to view, use Find, then Find & Replace in Edit mode.
    await page.locator('[data-explorer-file="src/app.ts"]').click()
    await page.getByTestId('file-title').waitFor()
    expect(await page.getByTestId('file-title').innerText()).toContain('src/app.ts')

    await page.getByTestId('file-find-toggle').click()
    await page.getByTestId('file-find-input').fill('hello')
    await expect.poll(() => page.getByTestId('file-find-count').innerText()).toBe('1 of 5')
    await page.getByTestId('file-find-case').click()
    await expect.poll(() => page.getByTestId('file-find-count').innerText()).toBe('1 of 3')

    // Switch to Edit + Replace and replace one then all.
    await page.getByTestId('file-find-replace-toggle').click()
    const editor = page.getByRole('textbox', { name: 'File content' })
    await editor.waitFor()
    await page.getByTestId('file-replace-input').fill('greeting')
    await page.getByTestId('file-replace-one').click()
    await expect.poll(() => page.getByTestId('file-find-count').innerText()).toBe('1 of 2')
    await page.getByTestId('file-replace-all').click()
    await expect.poll(() => page.getByTestId('file-find-count').innerText()).toBe('No results')

    // Go to line 2.
    await page.getByTestId('file-cursor-pos').click()
    await page.getByTestId('file-goto-input').fill('2')
    await page.getByTestId('file-goto-submit').click()
    await expect.poll(() => page.getByTestId('file-cursor-pos').innerText()).toContain('Ln 2,')

    await screenshot('file-explorer-editor')

    await editor.focus()
    await page.keyboard.press(SAVE)
    await expect.poll(() => page.getByTestId('file-unsaved').count()).toBe(0)
    expect(await fixture.read('src/app.ts')).toBe(
      'export const greeting = "greeting"\nexport const HelloWorld = "HelloWorld"\nconst third = greeting\n',
    )
  })

  test('creates, renames, moves, copies/pastes, and deletes files while keeping open views in sync', async () => {
    const fixture = await makeRepoFixture()
    const { page } = await open(fixture)

    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()

    // Create folder `docs`.
    await page.getByTestId('explorer-new-folder').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Path', { exact: true }).fill('docs')
    await dialog.getByRole('button', { name: 'Create folder' }).click()
    await page.locator('[data-explorer-folder="docs"]').waitFor()

    // Create file `docs/guide.md` and save it.
    await page.locator('[data-explorer-folder="docs"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'New file…' }).click()
    await dialog.getByLabel('Path', { exact: true }).fill('docs/guide.md')
    await dialog.getByRole('button', { name: 'Create file' }).click()
    const editor = page.getByRole('textbox', { name: 'File content' })
    await editor.waitFor()
    await editor.fill('# Guide\n')
    await page.keyboard.press(SAVE)
    await expect.poll(() => page.getByTestId('file-unsaved').count()).toBe(0)
    await page.locator('[data-explorer-file="docs/guide.md"]').waitFor()

    // Rename open file `docs/guide.md` -> `docs/manual.md`.
    await page.locator('[data-explorer-file="docs/guide.md"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Rename…' }).click()
    await dialog.getByLabel('Name', { exact: true }).fill('manual.md')
    await dialog.getByRole('button', { name: 'Rename' }).click()
    await page.locator('[data-explorer-file="docs/manual.md"]').waitFor()
    await expect.poll(() => page.getByTestId('file-title').innerText()).toContain('docs/manual.md')
    expect(await fixture.exists('docs/guide.md')).toBe(false)
    expect(await fixture.read('docs/manual.md')).toBe('# Guide\n')

    // Move `docs/manual.md` into `src`.
    await page.locator('[data-explorer-file="docs/manual.md"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Move to…' }).click()
    await dialog.getByLabel('Destination folder', { exact: true }).fill('src')
    await dialog.getByRole('button', { name: 'Move' }).click()
    await page.locator('[data-explorer-file="src/manual.md"]').waitFor()
    await expect.poll(() => page.getByTestId('file-title').innerText()).toContain('src/manual.md')
    expect(await fixture.exists('docs/manual.md')).toBe(false)

    // Copy `src/manual.md` and paste it into `docs`, and also paste in `src` (creating `manual copy.md`).
    await page.locator('[data-explorer-file="src/manual.md"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: /^Copy(?!.*path)/ }).click()
    await page.getByTestId('explorer-clipboard').waitFor()

    await page.locator('[data-explorer-folder="docs"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Paste "manual\.md" into folder/ }).click()
    await page.locator('[data-explorer-file="docs/manual.md"]').waitFor()
    expect(await fixture.read('docs/manual.md')).toBe('# Guide\n')

    await page.locator('[data-explorer-file="src/manual.md"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Paste "manual\.md" here/ }).click()
    await page.locator('[data-explorer-file="src/manual copy.md"]').waitFor()
    expect(await fixture.read('src/manual copy.md')).toBe('# Guide\n')

    // Delete `docs/manual.md`.
    await page.locator('[data-explorer-file="docs/manual.md"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Delete file…' }).click()
    await dialog.getByRole('button', { name: 'Delete file' }).click()
    await page.locator('[data-explorer-file="docs/manual.md"]').waitFor({ state: 'detached' })
    await waitFor(() => fixture.exists('docs/manual.md'), (exists) => !exists, 'deleted file to disappear on disk')

    // Creating a subfolder inside a collapsed folder expands the parent and reveals it.
    await page.getByTestId('explorer-new-folder').click()
    await dialog.getByLabel('Path', { exact: true }).fill('extra')
    await dialog.getByRole('button', { name: 'Create folder' }).click()
    const extraFolder = page.locator('[data-explorer-folder="extra"]')
    await extraFolder.waitFor()
    expect(await extraFolder.getAttribute('aria-expanded')).toBe('false')

    await extraFolder.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'New folder…' }).click()
    await dialog.getByLabel('Path', { exact: true }).fill('extra/nested')
    await dialog.getByRole('button', { name: 'Create folder' }).click()
    await expect.poll(() => extraFolder.getAttribute('aria-expanded')).toBe('true')
    await page.locator('[data-explorer-folder="extra/nested"]').waitFor()

    // Renaming an expanded folder keeps it expanded and reveals its children.
    await extraFolder.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Rename…' }).click()
    await dialog.getByLabel('Name', { exact: true }).fill('archive')
    await dialog.getByRole('button', { name: 'Rename' }).click()
    const archiveFolder = page.locator('[data-explorer-folder="archive"]')
    await archiveFolder.waitFor()
    expect(await archiveFolder.getAttribute('aria-expanded')).toBe('true')
    await page.locator('[data-explorer-folder="archive/nested"]').waitFor()
  })

  test('adds files to chat, asks AI to edit a file, and keeps open files in sync with disk updates', async () => {
    const fixture = await makeRepoFixture()
    const { page } = await open(fixture)

    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()

    // Add file to chat from explorer context menu.
    const srcFolder = page.locator('[data-explorer-folder="src"]')
    await srcFolder.click()
    await page.locator('[data-explorer-file="src/utils.ts"]').waitFor()
    await page.locator('[data-explorer-file="src/utils.ts"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat' }).click()
    await page.getByTestId('chat-panel').waitFor()
    await page.getByTestId('chat-panel').getByText('utils.ts').waitFor()

    // Add folder to chat from explorer folder context menu and inline folder hover action (deduplicated).
    await srcFolder.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat', exact: true }).click()
    const folderChip = page.getByTestId('chat-context').locator('[data-context-kind="folder"]')
    await folderChip.waitFor()
    expect(await folderChip.innerText()).toContain('src/')
    expect(await folderChip.count()).toBe(1)

    await srcFolder.hover()
    await srcFolder.getByRole('button', { name: 'Add to chat' }).click()
    expect(await folderChip.count()).toBe(1)

    // Open `src/app.ts` and check that the toolbar "More file actions" button opens a menu for a clean file.
    await page.locator('[data-explorer-file="src/app.ts"]').click()
    await page.getByTestId('file-title').waitFor()
    await page.locator('.og-fileview').getByRole('button', { name: 'More file actions' }).click()
    await page.getByRole('menuitem', { name: 'Copy path' }).waitFor()
    await page.getByRole('menuitem', { name: 'Reveal in file manager' }).waitFor()
    await page.getByRole('menuitem', { name: 'Rename…' }).waitFor()
    await page.getByRole('menuitem', { name: 'Delete file…' }).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('menuitem', { name: 'Copy path' }).waitFor({ state: 'detached' })

    // Click "Add to chat" in FileView toolbar and verify only Add to chat is shown (no Ask AI button).
    expect(await page.getByTestId('file-ask-ai-edit').count()).toBe(0)
    await page.getByTestId('file-add-to-chat').click()
    await page.getByTestId('chat-context').getByText('app.ts').waitFor()

    // Live sync in View mode: update `src/app.ts` on disk and confirm FileView updates automatically.
    await fixture.write('src/app.ts', 'export const synced = "from disk v1"\n')
    await expect.poll(() => page.locator('.og-code').innerText()).toContain('from disk v1')

    // Live sync in clean Edit mode: update on disk while no local edits were typed.
    await page.getByRole('button', { name: 'Edit this file' }).click()
    const editor = page.getByRole('textbox', { name: 'File content' })
    await editor.waitFor()
    await fixture.write('src/app.ts', 'export const synced = "from disk v2"\n')
    await expect.poll(() => editor.inputValue()).toBe('export const synced = "from disk v2"\n')

    // Dirty Edit mode: local edits are preserved and an external change banner offers Reload.
    await editor.focus()
    await editor.fill('export const local = "unsaved"\n')
    await fixture.write('src/app.ts', 'export const synced = "from disk v3"\n')
    await page.getByTestId('file-external-change').waitFor()
    expect(await editor.inputValue()).toBe('export const local = "unsaved"\n')

    await page.getByTestId('file-reload-disk').click()
    await page.getByTestId('file-external-change').waitFor({ state: 'detached' })
    await expect.poll(() => editor.inputValue()).toBe('export const synced = "from disk v3"\n')
  })

  test('supports lazy ignored directories, ignored toggle persistence, file type icons with trailing status, and expand/collapse all', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('.gitignore', 'ignored.log\ndist/\nignored-unloaded/\nempty-ignored/\n')
      await f.write('README.md', '# Sample Repo\n')
      await f.write('src/app.ts', 'export const hello = "hello"\n')
      await f.write('src/utils.ts', 'export const add = (a: number, b: number) => a + b\n')
      f.commit('Initial commit', '2026-11-01T10:00:00Z')
      await f.write('ignored.log', 'ignored log line\n')
      await f.write('dist/bundle.js', 'console.log(1)\n')
      await f.write('ignored-unloaded/secret.txt', 'secret\n')
      await f.mkdir('empty-ignored')
    })
    const { page } = await open(fixture)

    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()

    // .git is excluded.
    expect(await page.locator('[data-explorer-folder=".git"]').count()).toBe(0)

    // Ignored files and collapsed ignored folders show visual indicators.
    const ignoredLog = page.locator('[data-explorer-file="ignored.log"]')
    await ignoredLog.waitFor()
    expect(await ignoredLog.getAttribute('data-ignored')).toBe('true')
    expect(await ignoredLog.locator('[data-tip="Ignored by Git"]').count()).toBe(1)

    // Ignored file context menu omits File history and Blame.
    await ignoredLog.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open file' }).waitFor()
    expect(await page.getByRole('menuitem', { name: 'File history' }).count()).toBe(0)
    expect(await page.getByRole('menuitem', { name: 'Blame' }).count()).toBe(0)
    await page.keyboard.press('Escape')
    await page.getByRole('menuitem', { name: 'Open file' }).waitFor({ state: 'detached' })

    // Ignored directories start collapsed and load lazily on click.
    const distFolder = page.locator('[data-explorer-folder="dist"]')
    await distFolder.waitFor()
    expect(await distFolder.getAttribute('aria-expanded')).toBe('false')
    expect(await page.locator('[data-explorer-file="dist/bundle.js"]').count()).toBe(0)

    await distFolder.click()
    const bundleRow = page.locator('[data-explorer-file="dist/bundle.js"]')
    await bundleRow.waitFor()
    expect(await distFolder.getAttribute('aria-expanded')).toBe('true')
    expect(await bundleRow.getAttribute('data-ignored')).toBe('true')
    expect(await bundleRow.locator('.og-file-icon[data-file-icon="javascript"]').count()).toBe(1)

    await bundleRow.click()
    await page.getByTestId('file-title').waitFor()
    expect(await page.getByTestId('file-title').innerText()).toContain('dist/bundle.js')

    // Empty ignored directory expands cleanly as empty.
    const emptyIgnored = page.locator('[data-explorer-folder="empty-ignored"]')
    await emptyIgnored.click()
    await expect.poll(() => emptyIgnored.getAttribute('aria-expanded')).toBe('true')

    // Regular folders start collapsed; expanding `src` reveals its files.
    const srcFolder = page.locator('[data-explorer-folder="src"]')
    expect(await srcFolder.getAttribute('aria-expanded')).toBe('false')
    await srcFolder.click()
    await page.locator('[data-explorer-file="src/app.ts"]').waitFor()

    // File type icons render in the leading slot in Tree view.
    expect(await page.locator('[data-explorer-file="README.md"] .og-file-icon').getAttribute('data-file-icon')).toBe('readme')
    expect(await page.locator('[data-explorer-file="src/app.ts"] .og-file-icon').getAttribute('data-file-icon')).toBe('typescript')
    expect(await page.locator('[data-explorer-file=".gitignore"] .og-file-icon').getAttribute('data-file-icon')).toBe('git')
    expect(await ignoredLog.locator('.og-file-icon').getAttribute('data-file-icon')).toBe('text')

    // Modifying a tracked file keeps <FileTypeIcon /> in leading slot and renders trailing <StatusIcon />.
    await fixture.write('src/app.ts', 'export const hello = "modified"\n')
    const appRow = page.locator('[data-explorer-file="src/app.ts"]')
    await appRow.locator('.og-explorer__status-icon').waitFor()
    expect(await appRow.locator('.og-file-icon').getAttribute('data-file-icon')).toBe('typescript')

    // Filtering for an unloaded ignored folder name does not force-open it; clicking loads it.
    const unloadedFolder = page.locator('[data-explorer-folder="ignored-unloaded"]')
    const filter = page.getByTestId('explorer-filter')
    await filter.fill('ignored-unloaded')
    await unloadedFolder.waitFor()
    expect(await unloadedFolder.getAttribute('aria-expanded')).toBe('false')
    await page.getByTestId('explorer-filter-clear').click()

    // Collapse All collapses regular and expanded ignored folders; Expand All expands regular folders without loading unloaded lazy dirs.
    await page.getByTestId('explorer-collapse-all').click()
    await expect.poll(() => page.locator('[data-explorer-folder="src"]').getAttribute('aria-expanded')).toBe('false')
    await expect.poll(() => distFolder.getAttribute('aria-expanded')).toBe('false')

    await page.getByTestId('explorer-expand-all').click()
    await expect.poll(() => page.locator('[data-explorer-folder="src"]').getAttribute('aria-expanded')).toBe('true')
    expect(await unloadedFolder.getAttribute('aria-expanded')).toBe('false')
    expect(await page.locator('[data-explorer-file="ignored-unloaded/secret.txt"]').count()).toBe(0)

    // Path view shows leading file type icons, trailing status icon, and ignored indicators.
    await page.getByRole('radio', { name: 'Path' }).click()
    await page.locator('[data-explorer-file="src/app.ts"] .og-explorer__status-icon').waitFor()
    expect(await page.locator('[data-explorer-file="src/app.ts"] .og-file-icon').getAttribute('data-file-icon')).toBe('typescript')
    expect(await page.locator('[data-explorer-file="ignored.log"]').getAttribute('data-ignored')).toBe('true')

    // Toggling ignored visibility off hides ignored entries in Path & Tree views and persists across close/reopen.
    const toggleIgnored = page.getByTestId('explorer-toggle-ignored')
    expect(await toggleIgnored.getAttribute('aria-pressed')).toBe('true')
    await toggleIgnored.click()
    await expect.poll(() => toggleIgnored.getAttribute('aria-pressed')).toBe('false')
    await expect.poll(() => page.locator('[data-explorer-file="ignored.log"]').count()).toBe(0)
    await expect.poll(() => page.locator('[data-explorer-file="dist/bundle.js"]').count()).toBe(0)

    await page.getByRole('radio', { name: 'Tree' }).click()
    expect(await page.locator('[data-explorer-file="ignored.log"]').count()).toBe(0)
    expect(await page.locator('[data-explorer-folder="dist"]').count()).toBe(0)

    await page.getByTestId('close-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor({ state: 'detached' })
    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()
    expect(await page.getByTestId('explorer-toggle-ignored').getAttribute('aria-pressed')).toBe('false')
    expect(await page.locator('[data-explorer-file="ignored.log"]').count()).toBe(0)

    // Toggling ignored visibility back on restores ignored entries.
    await page.getByTestId('explorer-toggle-ignored').click()
    await page.locator('[data-explorer-file="ignored.log"]').waitFor()
    await page.locator('[data-explorer-folder="dist"]').waitFor()
  })

  test('copies and cuts files and folders in one repository and pastes them into another repository', async () => {
    const repoA = await createFixture(async (f) => {
      await f.write('README.md', '# Repo A\n')
      await f.write('.agents/skills/spec-driven-development/SKILL.md', '# Spec skill\n')
      await f.write('.agents/skills/spec-driven-development/references/spec-template.md', '# Template\n')
      await f.write('movable.txt', 'move me across repos\n')
      f.commit('Initial repo A', '2026-11-01T10:00:00Z')
    })
    const repoB = await createFixture(async (f) => {
      await f.write('README.md', '# Repo B\n')
      await f.write('target-dir/existing.txt', 'stay intact\n')
      f.commit('Initial repo B', '2026-11-01T10:05:00Z')
    })

    const repoADir = realpathSync(repoA.dir)
    const repoBDir = realpathSync(repoB.dir)
    const repoAName = path.basename(repoADir)

    app = await launchApp({ openPath: [repoADir, repoBDir].join(path.delimiter) })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const repoATab = page.locator(`[data-tab-id="repo:${repoADir}"]`)
    const repoBTab = page.locator(`[data-tab-id="repo:${repoBDir}"]`)

    // Switch to Repo A and open File Explorer.
    await repoATab.click()
    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()

    // Expand `.agents/skills` and copy the `spec-driven-development` folder.
    await page.locator('[data-explorer-folder=".agents"]').click()
    await page.locator('[data-explorer-folder=".agents/skills"]').click()
    const skillFolder = page.locator('[data-explorer-folder=".agents/skills/spec-driven-development"]')
    await skillFolder.waitFor()
    await skillFolder.click({ button: 'right' })
    await page.getByRole('menuitem', { name: /^Copy(?!.*path)/ }).click()
    await page.getByTestId('explorer-clipboard').waitFor()
    expect(await page.getByTestId('explorer-clipboard-source').count()).toBe(0)

    // Close File Explorer, switch to Repo B, and open File Explorer — clipboard must persist and name Repo A.
    await page.getByTestId('close-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor({ state: 'detached' })
    await repoBTab.click()
    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()

    await page.getByTestId('explorer-clipboard').waitFor()
    expect(await page.getByTestId('explorer-clipboard-source').innerText()).toContain(`from ${repoAName}`)

    // Paste folder into collapsed `target-dir` via folder context menu; parent expands and nested contents are copied.
    const targetDir = page.locator('[data-explorer-folder="target-dir"]')
    await targetDir.waitFor()
    expect(await targetDir.getAttribute('aria-expanded')).toBe('false')
    await targetDir.click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Paste "spec-driven-development" into folder/ }).click()

    await expect.poll(() => targetDir.getAttribute('aria-expanded')).toBe('true')
    await page.locator('[data-explorer-folder="target-dir/spec-driven-development"]').waitFor()
    expect(await repoB.read('target-dir/spec-driven-development/SKILL.md')).toBe('# Spec skill\n')
    expect(await repoB.read('target-dir/spec-driven-development/references/spec-template.md')).toBe('# Template\n')
    expect(await repoA.exists('.agents/skills/spec-driven-development/SKILL.md')).toBe(true)

    // Clipboard remains active; pasting into `target-dir` again creates a non-colliding `copy` folder.
    await targetDir.click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Paste "spec-driven-development" into folder/ }).click()
    await page.locator('[data-explorer-folder="target-dir/spec-driven-development copy"]').waitFor()
    expect(await repoB.read('target-dir/spec-driven-development copy/SKILL.md')).toBe('# Spec skill\n')

    // Right-clicking empty area of Repo B's File Explorer pastes the folder at repository root.
    const entriesBody = page.getByTestId('explorer-entries')
    const box = await entriesBody.boundingBox()
    expect(box).not.toBeNull()
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height - 10, { button: 'right' })
    await page.getByRole('menuitem', { name: /Paste "spec-driven-development" at root/ }).click()
    await page.locator('[data-explorer-folder="spec-driven-development"]').waitFor()
    expect(await repoB.read('spec-driven-development/SKILL.md')).toBe('# Spec skill\n')

    // Copy `README.md` in Repo A via keyboard shortcut and paste alongside `README.md` in Repo B -> `README copy.md`.
    await repoATab.click()
    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()
    const repoAReadme = page.locator('[data-explorer-file="README.md"]')
    await repoAReadme.click()
    await repoAReadme.focus()
    await page.keyboard.press(COPY)
    await expect.poll(() => page.getByTestId('explorer-clipboard').innerText()).toContain('README.md')

    await repoBTab.click()
    await page.getByTestId('file-explorer-panel').waitFor()
    const repoBReadme = page.locator('[data-explorer-file="README.md"]')
    await repoBReadme.click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Paste "README\.md" here/ }).click()
    await page.locator('[data-explorer-file="README copy.md"]').waitFor()
    expect(await repoB.read('README.md')).toBe('# Repo B\n')
    expect(await repoB.read('README copy.md')).toBe('# Repo A\n')

    // Cut `README.md` in Repo A: cut styling applies in Repo A, NOT to Repo B's `README.md`, and collision blocks move.
    await repoATab.click()
    await repoAReadme.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Cut' }).click()
    await expect.poll(() => repoAReadme.getAttribute('class')).toContain('og-explorer__row--cut')

    await repoBTab.click()
    await page.getByTestId('file-explorer-panel').waitFor()
    expect(await repoBReadme.getAttribute('class')).not.toContain('og-explorer__row--cut')

    // Clicking empty area targets root; clicking banner Paste rejects overwriting Repo B's `README.md` and keeps clipboard.
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height - 10)
    await page.getByTestId('explorer-paste').click()
    await expect.poll(() => page.getByTestId('explorer-clipboard').count()).toBe(1)
    expect(await repoA.exists('README.md')).toBe(true)
    expect(await repoB.read('README.md')).toBe('# Repo B\n')

    // Open `movable.txt` in Repo A, cut it, switch to Repo B, select `target-dir`, and paste via Mod+V.
    await repoATab.click()
    const movableRow = page.locator('[data-explorer-file="movable.txt"]')
    await movableRow.click()
    await page.getByTestId('file-title').waitFor()
    expect(await page.getByTestId('file-title').innerText()).toContain('movable.txt')
    await movableRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Cut' }).click()

    await repoBTab.click()
    await page.getByTestId('file-explorer-panel').waitFor()
    await targetDir.click()
    await targetDir.focus()
    await page.keyboard.press(PASTE)

    await page.locator('[data-explorer-file="target-dir/movable.txt"]').waitFor()
    await expect.poll(() => page.getByTestId('explorer-clipboard').count()).toBe(0)
    expect(await repoB.read('target-dir/movable.txt')).toBe('move me across repos\n')
    await waitFor(() => repoA.exists('movable.txt'), (exists) => !exists, 'cut file to be removed from source repo')

    // Switching back to Repo A confirms `movable.txt` is gone from its explorer and its open FileView was closed.
    await repoATab.click()
    await expect.poll(() => page.locator('[data-explorer-file="movable.txt"]').count()).toBe(0)
    expect(await page.getByTestId('file-title').count()).toBe(0)
  })

  test('renders and follows file and directory symlinks, handles broken links, and deletes only the link', async () => {
    const externalDir = mkdtempSync(path.join(os.tmpdir(), 'opengit-explorer-symlink-ext-'))
    try {
      mkdirSync(path.join(externalDir, 'nested'), { recursive: true })
      writeFileSync(path.join(externalDir, 'note.md'), '# External Note\n')
      writeFileSync(path.join(externalDir, 'nested', 'deep.ts'), 'export const deep = true\n')

      const fixture = await createFixture(async (f) => {
        await f.write('.gitignore', 'ign-link\n')
        await f.write('README.md', '# Sample Repo\n')
        await f.write('src/app.ts', 'export const a = 1\n')
        f.commit('Initial commit', '2026-11-01T10:00:00Z')
      })

      symlinkSync('src/app.ts', path.join(fixture.dir, 'app-link.ts'))
      symlinkSync('src', path.join(fixture.dir, 'src-link'))
      symlinkSync(externalDir, path.join(fixture.dir, 'ext-link'))
      symlinkSync('src', path.join(fixture.dir, 'ign-link'))
      symlinkSync('does-not-exist.txt', path.join(fixture.dir, 'broken-link.txt'))
      symlinkSync('.', path.join(fixture.dir, 'cycle-link'))

      const { page } = await open(fixture)
      await page.getByTestId('toolbar-explorer').click()
      await page.getByTestId('file-explorer-panel').waitFor()

      // File symlink renders with file-type icon, symlink badge, and left-side full-path + target tooltip.
      const appLink = page.locator('[data-explorer-file="app-link.ts"]')
      await appLink.waitFor()
      expect(await appLink.getAttribute('data-symlink')).toBe('true')
      expect(await appLink.getAttribute('data-tip')).toBe('app-link.ts\nSymbolic link → src/app.ts')
      expect(await appLink.getAttribute('data-tip-side')).toBe('left')
      expect(await appLink.locator('.og-file-icon[data-file-icon="typescript"]').count()).toBe(1)
      expect(await appLink.locator('.og-explorer__symlink-badge').count()).toBe(1)

      // Directory symlinks render as collapsed folders with symlink badge (including ignored dir symlink).
      const srcLink = page.locator('[data-explorer-folder="src-link"]')
      const extLink = page.locator('[data-explorer-folder="ext-link"]')
      const ignLink = page.locator('[data-explorer-folder="ign-link"]')
      await srcLink.waitFor()
      await extLink.waitFor()
      await ignLink.waitFor()
      expect(await srcLink.getAttribute('aria-expanded')).toBe('false')
      expect(await srcLink.getAttribute('data-symlink')).toBe('true')
      expect(await extLink.getAttribute('data-symlink')).toBe('true')
      expect(await extLink.getAttribute('data-tip')).toBe(`ext-link\nSymbolic link → ${externalDir}`)
      expect(await extLink.getAttribute('data-tip-side')).toBe('left')
      expect(await ignLink.getAttribute('data-symlink')).toBe('true')
      expect(await ignLink.getAttribute('data-ignored')).toBe('true')

      // Expand all expands regular folders without expanding unexpanded symlinked folders.
      await page.getByTestId('explorer-expand-all').click()
      await expect.poll(() => page.locator('[data-explorer-folder="src"]').getAttribute('aria-expanded')).toBe('true')
      expect(await srcLink.getAttribute('aria-expanded')).toBe('false')
      expect(await extLink.getAttribute('aria-expanded')).toBe('false')
      expect(await page.locator('[data-explorer-file="ext-link/note.md"]').count()).toBe(0)

      // Toggling ignored files off hides ignored directory symlink and restores it when toggled back on.
      await page.getByTestId('explorer-toggle-ignored').click()
      await expect.poll(() => ignLink.count()).toBe(0)
      await page.getByTestId('explorer-toggle-ignored').click()
      await ignLink.waitFor()

      // Expanding an external non-ignored directory symlink loads non-ignored children and nested subdirectories.
      await extLink.click()
      const extNote = page.locator('[data-explorer-file="ext-link/note.md"]')
      const extNested = page.locator('[data-explorer-folder="ext-link/nested"]')
      await extNote.waitFor()
      await extNested.waitFor()
      expect(await extLink.getAttribute('aria-expanded')).toBe('true')
      expect(await extNote.getAttribute('data-ignored')).toBeNull()
      await extNested.click()
      await page.locator('[data-explorer-file="ext-link/nested/deep.ts"]').waitFor()

      // Opening a file inside an expanded symlinked directory displays its target content.
      await extNote.click()
      await page.getByTestId('file-title').waitFor()
      expect(await page.getByTestId('file-title').innerText()).toContain('ext-link/note.md')
      await expect.poll(() => page.locator('.og-fileview').innerText()).toContain('External Note')

      // Editing and saving through a file symlink updates the target while keeping the symlink intact.
      await appLink.click()
      await expect.poll(() => page.getByTestId('file-title').innerText()).toContain('app-link.ts')
      await page.getByRole('button', { name: 'Edit this file' }).click()
      const editor = page.getByRole('textbox', { name: 'File content' })
      await editor.waitFor()
      await editor.fill('export const a = 2\n')
      await page.keyboard.press(SAVE)
      await expect.poll(() => page.getByTestId('file-unsaved').count()).toBe(0)
      expect(await fixture.read('src/app.ts')).toBe('export const a = 2\n')
      expect(lstatSync(path.join(fixture.dir, 'app-link.ts')).isSymbolicLink()).toBe(true)

      // Path view retains the symlink indicator on file symlinks.
      await page.getByRole('radio', { name: 'Path' }).click()
      const pathAppLink = page.locator('[data-explorer-file="app-link.ts"]')
      await pathAppLink.waitFor()
      expect(await pathAppLink.getAttribute('data-symlink')).toBe('true')
      await page.getByRole('radio', { name: 'Tree' }).click()

      // Refresh keeps expanded symlinked directory open and shows newly added external files.
      writeFileSync(path.join(externalDir, 'added.txt'), 'new\n')
      await page.getByTestId('explorer-refresh').click()
      await page.locator('[data-explorer-file="ext-link/added.txt"]').waitFor()
      expect(await extLink.getAttribute('aria-expanded')).toBe('true')

      // Broken symlink displays broken indicator, omits open/edit/chat actions, and warns instead of opening FileView.
      const brokenLink = page.locator('[data-explorer-file="broken-link.txt"]')
      await brokenLink.waitFor()
      expect(await brokenLink.getAttribute('data-symlink')).toBe('true')
      expect(await brokenLink.getAttribute('data-symlink-broken')).toBe('true')
      expect(await brokenLink.getAttribute('data-tip')).toBe('broken-link.txt\nBroken symbolic link → does-not-exist.txt')
      expect(await brokenLink.getAttribute('data-tip-side')).toBe('left')
      expect(await brokenLink.locator('.og-explorer__broken-icon').count()).toBe(1)

      // Hovering a symlink row renders its full path and link target in a left-side popover.
      const brokenBox = (await brokenLink.boundingBox())!
      await brokenLink.locator('.og-file__name').hover()
      const tooltip = page.locator('.og-tooltip')
      await tooltip.waitFor({ state: 'visible' })
      await expect.poll(() => tooltip.innerText()).toBe('broken-link.txt\nBroken symbolic link → does-not-exist.txt')
      expect(await tooltip.getAttribute('data-side')).toBe('left')
      const brokenTipBox = (await tooltip.boundingBox())!
      expect(brokenTipBox.x + brokenTipBox.width).toBeLessThanOrEqual(brokenBox.x)

      await brokenLink.click()
      await page.locator('.og-toast--error').filter({ hasText: 'Broken symbolic link' }).waitFor()
      expect(await page.getByTestId('file-title').innerText()).toContain('app-link.ts')

      await brokenLink.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Delete link…' }).waitFor()
      expect(await page.getByRole('menuitem', { name: 'Open file' }).count()).toBe(0)
      expect(await page.getByRole('menuitem', { name: 'Edit file' }).count()).toBe(0)
      expect(await page.getByRole('menuitem', { name: 'Add to chat' }).count()).toBe(0)
      await page.keyboard.press('Escape')
      await page.getByRole('menuitem', { name: 'Delete link…' }).waitFor({ state: 'detached' })

      // Deleting a directory symlink warns that only the link is removed and preserves the external target.
      await extLink.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Delete link…' }).click()
      const dialog = page.getByRole('dialog')
      await dialog.waitFor()
      expect(await dialog.innerText()).toContain('Only the symbolic link will be removed')
      expect(await dialog.innerText()).toContain('Its target will not be deleted')
      await dialog.getByRole('button', { name: 'Delete link' }).click()
      await extLink.waitFor({ state: 'detached' })
      expect(() => lstatSync(path.join(fixture.dir, 'ext-link'))).toThrow()
      expect(readFileSync(path.join(externalDir, 'note.md'), 'utf8')).toBe('# External Note\n')
    } finally {
      rmSync(externalDir, { recursive: true, force: true })
    }
  })

  test('opens a built-in terminal rooted at the chosen folder via the File Explorer context menu even when external terminal is preferred', async () => {
    const fixture = await makeRepoFixture()
    const bin = fixture.path('bin')
    const home = fixture.path('home')
    const externalLog = fixture.path('external-terminal.log')
    mkdirSync(bin, { recursive: true })
    mkdirSync(home, { recursive: true })
    const standIn = path.join(bin, 'fake-ext-term')
    writeFileSync(standIn, `#!/bin/sh\nprintf '%s|%s\\n' "$PWD" "$*" >> '${externalLog}'\n`)
    chmodSync(standIn, 0o755)
    writeFileSync(externalLog, '')

    app = await launchApp({ openPath: fixture.dir, path: bin, home })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    const terminalOutput = () =>
      page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off) .xterm-rows').innerText()
    const runInTerminal = async (command: string, expected: string) => {
      await page.locator('[data-testid="terminal-view"]:not(.og-terminal__view--off)').click()
      await page.keyboard.type(command)
      await page.keyboard.press('Enter')
      await expect.poll(() => terminalOutput(), { timeout: 20_000 }).toContain(expected)
    }

    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()

    // Right-clicking `src` and choosing `Open in terminal` opens the built-in terminal inside `src`.
    await page.locator('[data-explorer-folder="src"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open in terminal' }).click()
    await page.getByTestId('terminal-panel').waitFor()
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(1)
    expect(await page.getByTestId('terminal-tab').first().innerText()).toContain('src')
    const realSrc = realpathSync(path.join(fixture.dir, 'src'))
    const srcSelect = page.getByTestId('terminal-tab').first().locator('.og-terminal__select')
    expect(await srcSelect.getAttribute('data-tip')).toBe(realSrc)
    await runInTerminal('echo "CWD=$(pwd -P)"', `CWD=${realSrc}`)

    // Opening `dist` (git-ignored folder) appends and activates a second built-in terminal tab in `dist`.
    await page.locator('[data-explorer-folder="dist"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open in terminal' }).click()
    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(2)
    expect(await page.getByTestId('terminal-tab').nth(1).innerText()).toContain('dist')
    const realDist = realpathSync(path.join(fixture.dir, 'dist'))
    await runInTerminal('echo "DIST=$(pwd -P)"', `DIST=${realDist}`)

    // Even when "Use the built-in terminal" is turned off and a custom external terminal is configured,
    // File Explorer `Open in terminal` still opens in the built-in terminal and never invokes the external terminal.
    await page.getByRole('tablist', { name: 'Open repositories' }).getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByTestId('preferences').waitFor()
    await page.locator('.og-pref__nav').getByRole('button', { name: 'Terminal and editor', exact: true }).click()
    await page.getByRole('switch', { name: 'Use the built-in terminal' }).click()
    await page.getByLabel('Terminal', { exact: true }).selectOption('custom')
    const cmdInput = page.getByTestId('custom-terminal-command')
    await cmdInput.fill(standIn)
    await cmdInput.press('Enter')

    await page.locator('[data-tab-id^="repo:"]').first().click()
    await page.getByTestId('file-explorer-panel').waitFor()
    await page.locator('[data-explorer-folder="src"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open in terminal' }).click()

    await expect.poll(() => page.getByTestId('terminal-tab').count()).toBe(3)
    expect(await page.getByTestId('terminal-tab').nth(2).innerText()).toContain('src 2')
    await runInTerminal('echo "EXT_CHECK=$(pwd -P)"', `EXT_CHECK=${realSrc}`)
    expect(readFileSync(externalLog, 'utf8')).toBe('')
  })
})
