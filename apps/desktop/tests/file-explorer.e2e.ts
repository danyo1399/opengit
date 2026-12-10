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

    // Tracked files are listed; gitignored files are hidden.
    await page.locator('[data-explorer-file="README.md"]').waitFor()
    await page.locator('[data-explorer-file="src/app.ts"]').waitFor()
    await page.locator('[data-explorer-file="src/utils.ts"]').waitFor()
    expect(await page.locator('[data-explorer-file="ignored.log"]').count()).toBe(0)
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
  })

  test('adds files to chat, asks AI to edit a file, and keeps open files in sync with disk updates', async () => {
    const fixture = await makeRepoFixture()
    const { page } = await open(fixture)

    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()

    // Add file to chat from explorer context menu.
    await page.locator('[data-explorer-file="src/utils.ts"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Add to chat' }).click()
    await page.getByTestId('chat-panel').waitFor()
    await page.getByTestId('chat-panel').getByText('utils.ts').waitFor()

    // Add folder to chat from explorer folder context menu and inline folder hover action (deduplicated).
    const srcFolder = page.locator('[data-explorer-folder="src"]')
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
})
