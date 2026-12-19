import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

const MAC = process.platform === 'darwin'
const MOD = MAC ? 'Meta' : 'Control'
const FORMAT_SHORTCUT_LABEL = MAC ? '⌥⇧F' : 'Alt+Shift+F'

async function open(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

const editor = (page: LaunchedApp['page']) => page.getByRole('textbox', { name: 'File content' })
const unsaved = (page: LaunchedApp['page']) => page.getByTestId('file-unsaved')

async function openFileInExplorer(page: LaunchedApp['page'], filePath: string, edit = true): Promise<void> {
  if ((await page.getByTestId('file-explorer-panel').count()) === 0) {
    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()
  }
  // Expand any parent folders in tree view if needed.
  const parts = filePath.split('/')
  let dir = ''
  for (let i = 0; i < parts.length - 1; i++) {
    dir = dir ? `${dir}/${parts[i]}` : parts[i]
    const folder = page.locator(`[data-explorer-folder="${dir}"]`)
    await folder.waitFor()
    if ((await folder.getAttribute('aria-expanded')) === 'false') {
      await folder.click()
    }
  }
  const row = page.locator(`[data-explorer-file="${filePath}"]`)
  await row.waitFor()
  if (edit) {
    await row.dblclick()
    await editor(page).waitFor()
  } else {
    await row.click()
    await page.locator('.og-code').waitFor()
  }
}

describe('file editor Format Document', () => {
  test('formats via context menu and Alt+Shift+F using repo .prettierrc, strictly in-memory with undo and discard', async () => {
    const rawTs = 'const   greeting="hello";\nconst   items=[1,2,3];\n'
    const formattedTs = "const greeting = 'hello'\nconst items = [1, 2, 3]\n"

    const fixture = await createFixture(async (f) => {
      await f.write('.prettierrc', JSON.stringify({ semi: false, singleQuote: true }, null, 2) + '\n')
      await f.write('src/app.ts', rawTs)
      f.commit('Initial', '2026-12-19T10:00:00Z')
    })

    const { page } = await open(fixture)

    // In read-only view mode, Format Document must not appear in the context menu and shortcut must not edit.
    await openFileInExplorer(page, 'src/app.ts', false)
    const codeBox = await page.locator('.og-code').boundingBox()
    expect(codeBox).not.toBeNull()
    await page.mouse.click(codeBox!.x + 80, codeBox!.y + 16, { button: 'right' })
    const viewMenu = page.getByRole('menu')
    await viewMenu.waitFor()
    expect(await viewMenu.getByRole('menuitem', { name: /Format Document/ }).count()).toBe(0)
    await page.keyboard.press('Escape')

    // Switch to edit mode from File Explorer.
    await openFileInExplorer(page, 'src/app.ts', true)
    expect(await editor(page).inputValue()).toBe(rawTs)

    // Context menu shows "Format Document" with the platform shortcut and formats the buffer.
    const editorBox = await page.locator('.og-editor').boundingBox()
    expect(editorBox).not.toBeNull()
    await page.mouse.click(editorBox!.x + 80, editorBox!.y + 16, { button: 'right' })
    const menu = page.getByRole('menu')
    await menu.waitFor()
    const formatItem = menu.getByRole('menuitem', { name: /Format Document/ })
    await formatItem.waitFor()
    expect(await formatItem.innerText()).toContain(FORMAT_SHORTCUT_LABEL)
    await formatItem.click()

    await expect.poll(() => editor(page).inputValue()).toBe(formattedTs)
    await unsaved(page).first().waitFor()
    expect(await page.getByTestId('file-save').isDisabled()).toBe(false)

    // Formatting is strictly in-memory: disk and git status remain unchanged.
    expect(await fixture.read('src/app.ts')).toBe(rawTs)
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('')

    // Single-step Undo restores the pre-format buffer.
    await editor(page).focus()
    await page.keyboard.press(`${MOD}+z`)
    await expect.poll(() => editor(page).inputValue()).toBe(rawTs)

    // Keybinding Alt+Shift+F (⌥⇧F on macOS) formats without inserting any character.
    await page.keyboard.press('Alt+Shift+KeyF')
    await expect.poll(() => editor(page).inputValue()).toBe(formattedTs)
    expect(await fixture.read('src/app.ts')).toBe(rawTs)
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('')

    // Discarding unsaved changes leaves disk untouched.
    await page.getByTestId('close-view').click()
    const ask = page.getByRole('dialog')
    await ask.getByRole('heading', { name: 'Save changes?' }).waitFor()
    await ask.getByRole('button', { name: "Don't save" }).click()
    await editor(page).waitFor({ state: 'detached' })
    expect(await fixture.read('src/app.ts')).toBe(rawTs)
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('')

    // Formatting an already-formatted saved buffer leaves it clean (no spurious dirty state).
    await openFileInExplorer(page, 'src/app.ts', true)
    await page.keyboard.press('Alt+Shift+KeyF')
    await expect.poll(() => editor(page).inputValue()).toBe(formattedTs)
    await page.keyboard.press(`${MOD}+s`)
    await expect.poll(() => unsaved(page).count()).toBe(0)
    await page.keyboard.press('Alt+Shift+KeyF')
    await page.waitForTimeout(200)
    expect(await unsaved(page).count()).toBe(0)
    expect(await editor(page).inputValue()).toBe(formattedTs)
  })

  test('prefers repo-local node_modules/prettier over bundled Prettier', async () => {
    const rawJs = 'const answer=42\n'
    const fixture = await createFixture(async (f) => {
      await f.write('src/demo.js', rawJs)
      await f.write('.gitignore', 'node_modules/\n')
      f.commit('Initial', '2026-12-19T10:00:00Z')
      // Install a repo-local prettier package (ignored by git) that leaves a deterministic signature.
      await f.write('node_modules/prettier/package.json', JSON.stringify({ name: 'prettier', version: '2.9.9', main: 'index.cjs' }))
      await f.write(
        'node_modules/prettier/index.cjs',
        `module.exports = {
          resolveConfig: async () => ({}),
          format: async (src) => '// formatted-by-repo-local-prettier\\n' + src.replace('answer=42', 'answer = 42'),
        }\n`,
      )
    })

    const { page } = await open(fixture)
    await openFileInExplorer(page, 'src/demo.js', true)
    await page.keyboard.press('Alt+Shift+KeyF')

    await expect.poll(() => editor(page).inputValue()).toBe('// formatted-by-repo-local-prettier\nconst answer = 42\n')
    expect(await fixture.read('src/demo.js')).toBe(rawJs)
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('')
  })

  test('shows an info toast for unsupported files and an error toast for syntax errors without modifying the buffer', async () => {
    const rawTxt = 'plain   text   line\n'
    const brokenTs = 'const broken = (\n'
    const fixture = await createFixture(async (f) => {
      await f.write('notes.txt', rawTxt)
      await f.write('broken.ts', brokenTs)
      f.commit('Initial', '2026-12-19T10:00:00Z')
    })

    const { page } = await open(fixture)

    // Unsupported file type -> non-error info toast ("No formatter found").
    await openFileInExplorer(page, 'notes.txt', true)
    await page.keyboard.press('Alt+Shift+KeyF')
    const infoToast = page.locator('.og-toast--info[role="status"]')
    await infoToast.waitFor()
    expect(await infoToast.innerText()).toContain('No formatter found')
    expect(await page.locator('.og-toast--error[role="alert"]').count()).toBe(0)
    expect(await editor(page).inputValue()).toBe(rawTxt)

    // Close notes.txt (discarding initial draft) and open broken.ts.
    await page.getByTestId('close-view').click()
    const ask = page.getByRole('dialog')
    if (await ask.isVisible().catch(() => false)) {
      await ask.getByRole('button', { name: "Don't save" }).click()
    }
    await editor(page).waitFor({ state: 'detached' })

    // Invalid syntax -> error toast, buffer untouched.
    await openFileInExplorer(page, 'broken.ts', true)
    await page.keyboard.press('Alt+Shift+KeyF')
    const errorToast = page.locator('.og-toast--error[role="alert"]')
    await errorToast.waitFor()
    expect(await errorToast.innerText()).toContain('Could not format document')
    expect(await editor(page).inputValue()).toBe(brokenTs)
  })
})
