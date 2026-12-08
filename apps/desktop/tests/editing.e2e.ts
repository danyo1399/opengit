import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, openChanges, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

const MAC = process.platform === 'darwin'
/** The keys that save in an editor and move to the end of its text. */
const SAVE = MAC ? 'Meta+s' : 'Control+s'
const TO_END = MAC ? 'Meta+ArrowDown' : 'Control+End'

/** Put the caret at the end of the last line of text, before the newline that ends the file. */
async function endOfLastLine(page: LaunchedApp['page']): Promise<void> {
  await page.keyboard.press(TO_END)
  await page.keyboard.press('ArrowLeft')
}

/** A repository with three committed files: LF, Windows line endings, and one starting with a byte-order mark. */
async function fixture_(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('notes.txt', 'first line\nsecond line\n')
    await f.write('windows.txt', 'one\r\ntwo\r\n')
    await fs.writeFile(path.join(f.dir, 'mark.txt'), '\ufeffwith a mark\n', 'utf8')
    f.commit('First', '2026-11-01T10:00:00Z')
  })
}

async function open(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

/**
 * Change a file outside the app and wait until the app lists it as an unstaged change. The lists are
 * in the right panel, which is closed until a graph row is clicked, so this opens it on the working
 * tree's changes from the WIP row the change brings.
 */
async function changeOnDisk(page: LaunchedApp['page'], fixture: Fixture, file: string, content: string): Promise<void> {
  await fixture.write(file, content)
  await openChanges(page)
  await page.locator(`[data-testid="unstaged-files"] [data-file="${file}"]`).waitFor()
}

const unstaged = (page: LaunchedApp['page'], file: string) => page.locator(`[data-testid="unstaged-files"] [data-file="${file}"]`)
const editor = (page: LaunchedApp['page']) => page.getByRole('textbox', { name: 'File content' })
const back = (page: LaunchedApp['page']) => page.getByTestId('close-view').click()
const unsaved = (page: LaunchedApp['page']) => page.getByTestId('file-unsaved')

/** From the panel, through a file's diff, into the file for editing. */
async function startEditing(page: LaunchedApp['page'], file: string): Promise<void> {
  await unstaged(page, file).click()
  await page.getByRole('button', { name: 'Edit this file' }).click()
  await editor(page).waitFor()
}

describe('editing files', () => {
  test('edits a file from its diff and saves with the keyboard, keeping its line endings', async () => {
    const fixture = await fixture_()
    const { page, screenshot } = await open(fixture)
    await changeOnDisk(page, fixture, 'notes.txt', 'first line\nsecond line\nthird line\n')

    await startEditing(page, 'notes.txt')
    await endOfLastLine(page)
    await page.keyboard.type(' and in the app')
    // Marked as unsaved on the file, and where the file is listed.
    await unsaved(page).first().waitFor()
    await unstaged(page, 'notes.txt').locator('[data-testid="file-unsaved"]').waitFor()
    // Nothing is written until it is saved.
    expect(await fixture.read('notes.txt')).toBe('first line\nsecond line\nthird line\n')
    await screenshot('edit-file')
    await page.keyboard.press(SAVE)
    await expect.poll(() => unsaved(page).count()).toBe(0)
    expect(await fixture.read('notes.txt')).toBe('first line\nsecond line\nthird line and in the app\n')

    // A file with Windows line endings keeps them.
    await back(page)
    await changeOnDisk(page, fixture, 'windows.txt', 'one\r\ntwo\r\nthree\r\n')
    await startEditing(page, 'windows.txt')
    await page.keyboard.press(TO_END)
    await page.keyboard.type('four')
    await page.keyboard.press(SAVE)
    await expect.poll(() => unsaved(page).count()).toBe(0)
    expect(await fixture.read('windows.txt')).toBe('one\r\ntwo\r\nthree\r\nfour')
  })

  test('asks what to do with unsaved edits when the file is left', async () => {
    const fixture = await fixture_()
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'notes.txt', 'first line\nsecond line\nthird line\n')
    const onDisk = 'first line\nsecond line\nthird line\n'

    // Don't save: the edits are dropped and the file on disk is as it was.
    await startEditing(page, 'notes.txt')
    await endOfLastLine(page)
    await page.keyboard.type(' not kept')
    await page.keyboard.press('Escape')
    const ask = page.getByRole('dialog')
    await ask.getByRole('heading', { name: 'Save changes?' }).waitFor()
    await ask.getByRole('button', { name: "Don't save" }).click()
    await editor(page).waitFor({ state: 'detached' })
    expect(await fixture.read('notes.txt')).toBe(onDisk)

    // Save: the edits are written on the way out.
    await startEditing(page, 'notes.txt')
    await endOfLastLine(page)
    await page.keyboard.type(' kept')
    await back(page)
    await ask.getByRole('heading', { name: 'Save changes?' }).waitFor()
    await ask.getByRole('button', { name: 'Save', exact: true }).click()
    await editor(page).waitFor({ state: 'detached' })
    expect(await fixture.read('notes.txt')).toBe('first line\nsecond line\nthird line kept\n')

    // Closed without choosing: the file stays open, edits and all.
    await startEditing(page, 'notes.txt')
    await endOfLastLine(page)
    await page.keyboard.type(' still here')
    await back(page)
    await ask.getByRole('heading', { name: 'Save changes?' }).waitFor()
    await page.keyboard.press('Escape')
    await expect.poll(() => ask.count()).toBe(0)
    await editor(page).waitFor()
    await unsaved(page).first().waitFor()
  })

  test('offers to save edits before staging the file, or to stage only what is on disk', async () => {
    const fixture = await fixture_()
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'notes.txt', 'first line\nsecond line\nthird line\n')
    const ask = page.getByRole('dialog')
    const stage = async (file: string) => {
      const row = page.locator(`[data-file="${file}"]`).first()
      // The row's actions are there for the keyboard as for the pointer. Focusing the row shows them whatever becomes of the pointer.
      await row.focus()
      await row.hover()
      await row.getByRole('button', { name: 'Stage file' }).click()
      await ask.getByRole('heading', { name: `"${file}" has unsaved changes` }).waitFor()
    }

    // Only what is saved to disk is staged; the edits stay unsaved.
    await startEditing(page, 'notes.txt')
    await endOfLastLine(page)
    await page.keyboard.type(' unsaved')
    await stage('notes.txt')
    await ask.getByRole('button', { name: 'Stage saved changes only' }).click()
    await waitFor(() => fixture.git(['show', ':notes.txt']), (text) => text === 'first line\nsecond line\nthird line\n', 'the saved text to be staged')
    await page.locator('[data-testid="staged-files"] [data-file="notes.txt"] [data-testid="file-unsaved"]').waitFor()

    // Or they are saved first and staged with the rest. (Leaving the first file asks about its edits.)
    await back(page)
    await ask.getByRole('heading', { name: 'Save changes?' }).waitFor()
    await ask.getByRole('button', { name: "Don't save" }).click()
    await editor(page).waitFor({ state: 'detached' })
    await changeOnDisk(page, fixture, 'windows.txt', 'one\r\ntwo\r\nthree\r\n')
    await startEditing(page, 'windows.txt')
    await endOfLastLine(page)
    await page.keyboard.type(' saved')
    await stage('windows.txt')
    await ask.getByRole('button', { name: 'Save and stage' }).click()
    await waitFor(() => fixture.git(['show', ':windows.txt']), (text) => text === 'one\r\ntwo\r\nthree saved\r\n', 'the edits to be saved and staged')
    await expect.poll(() => unsaved(page).count()).toBe(0)
  })

  test('edits the working copy of a file that is being looked at in a commit', async () => {
    const fixture = await fixture_()
    const { page } = await open(fixture)
    await page.getByTestId('graph-row').first().click()
    await page.getByTestId('diff-file-list').locator('[data-file="mark.txt"]').click()
    // Seen at a commit, the way in says where the editing happens.
    await page.getByRole('button', { name: 'Edit in working directory' }).click()
    await editor(page).waitFor()
    await endOfLastLine(page)
    await page.keyboard.type(' and more')
    await page.keyboard.press(SAVE)
    await expect.poll(() => unsaved(page).count()).toBe(0)
    // The byte-order mark the file began with is still there.
    expect(await fs.readFile(path.join(fixture.dir, 'mark.txt'), 'utf8')).toBe('\ufeffwith a mark and more\n')
  })

  test('edits a file that is not UTF-8 in its own encoding, and saves it back in it', async () => {
    const latin1 = (text: string): Buffer => Buffer.from(text, 'latin1')
    const fixture = await createFixture(async (f) => {
      await fs.writeFile(path.join(f.dir, 'latin.txt'), latin1('café\n'))
      f.commit('First')
    })
    const { page } = await open(fixture)
    // Written as bytes, so not through changeOnDisk; the panel is opened on the change as it does.
    await fs.writeFile(path.join(fixture.dir, 'latin.txt'), latin1('café au lait\n'))
    await openChanges(page)
    await unstaged(page, 'latin.txt').waitFor()

    // Known for what it is, and edited as it reads in that.
    await unstaged(page, 'latin.txt').click()
    await page.getByRole('button', { name: 'Edit this file' }).click()
    await editor(page).waitFor()
    expect(await page.getByTestId('file-encoding').inputValue()).toBe('windows-1252')
    expect(await editor(page).inputValue()).toContain('café au lait')
    // Saved in it: the same bytes as before, for the same characters.
    await endOfLastLine(page)
    await page.keyboard.type('!')
    await page.keyboard.press(SAVE)
    await waitFor(() => fs.readFile(path.join(fixture.dir, 'latin.txt')), (bytes) => bytes.equals(latin1('café au lait!\n')), 'the file to be saved in its encoding')
    expect(await page.getByTestId('file-encoding').inputValue()).toBe('windows-1252')
  })

  test('reads and writes a UTF-16 file as UTF-16, keeping its line endings, and saves in another encoding when one is chosen', async () => {
    const utf16 = (text: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
    const fixture = await createFixture(async (f) => {
      await fs.writeFile(path.join(f.dir, 'notes.txt'), utf16('first line\r\nsecond line\r\n'))
      f.commit('First')
    })
    const notes = path.join(await fs.realpath(fixture.dir), 'notes.txt')
    // The file is unchanged, so it is reached through the fuzzy finder's picker.
    app = await launchApp({ openPath: fixture.dir, picks: [notes] })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    await page.keyboard.press(MAC ? 'Meta+p' : 'Control+p')
    await page.locator('.og-fuzzy__input').fill('Edit a file')
    await page.getByRole('dialog', { name: 'Fuzzy finder' }).getByRole('option', { name: /Edit a file/ }).click()
    await editor(page).waitFor()
    expect(await page.getByTestId('file-encoding').inputValue()).toBe('utf-16le')
    expect(await editor(page).inputValue()).toBe('first line\nsecond line\n')

    // Saved as UTF-16 with its mark, and with the line endings it had.
    await endOfLastLine(page)
    await page.keyboard.type(' and more')
    await page.keyboard.press(SAVE)
    await waitFor(() => fs.readFile(notes), (bytes) => bytes.equals(utf16('first line\r\nsecond line and more\r\n')), 'the file to be saved as UTF-16')

    // Another encoding chosen, the next save is in it: UTF-8, with no mark.
    await page.getByTestId('file-encoding').selectOption('utf-8')
    // Back into the editor, which the menu had the keyboard.
    await editor(page).focus()
    await endOfLastLine(page)
    await page.keyboard.type('!')
    await page.keyboard.press(SAVE)
    await waitFor(() => fs.readFile(notes), (bytes) => bytes.equals(Buffer.from('first line\r\nsecond line and more!\r\n', 'utf8')), 'the file to be saved as UTF-8')
    expect(await page.getByTestId('file-encoding').inputValue()).toBe('utf-8')
  })

  test('creates a file and opens it for editing', async () => {
    const fixture = await fixture_()
    const { page } = await open(fixture)
    // From the Actions button: with nothing changed there is no WIP row, so the changes panel is closed.
    await page.getByRole('toolbar', { name: 'Repository actions' }).getByRole('button', { name: 'Actions', exact: true }).click()
    await page.locator('.og-fuzzy__input').fill('New file')
    await page.getByRole('dialog', { name: 'Fuzzy finder' }).getByRole('option', { name: /New file/ }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Path', { exact: true }).fill('../outside.txt')
    await dialog.getByRole('button', { name: 'Create file' }).click()
    await expect.poll(() => dialog.innerText()).toContain('Enter a path inside the repository.')

    await dialog.getByLabel('Path', { exact: true }).fill('src/greeting.ts')
    await dialog.getByRole('button', { name: 'Create file' }).click()
    await editor(page).waitFor()
    await page.keyboard.type("export const greeting = 'hello'")
    await page.keyboard.press('Enter')
    await page.keyboard.press(SAVE)
    await expect.poll(() => unsaved(page).count()).toBe(0)
    expect(await fixture.read('src/greeting.ts')).toBe("export const greeting = 'hello'\n")
    expect(await fixture.exists('../outside.txt')).toBe(false)

    // The File menu has it too.
    await app!.electron.evaluate(({ Menu }) => {
      Menu.getApplicationMenu()!.getMenuItemById('file')!.submenu!.items.find((item) => item.label === 'New File…')!.click(undefined as never)
    })
    await page.getByRole('dialog').getByLabel('Path', { exact: true }).waitFor()
  })

  test('warns when the file was changed elsewhere while it was being edited', async () => {
    const fixture = await fixture_()
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'notes.txt', 'first line\nsecond line\nthird line\n')

    await startEditing(page, 'notes.txt')
    await endOfLastLine(page)
    await page.keyboard.type(' from the app')
    // An agent, a build or another editor writes the file meanwhile.
    await fixture.write('notes.txt', 'written elsewhere\n')

    await page.keyboard.press(SAVE)
    const warn = page.getByRole('dialog')
    await warn.getByRole('heading', { name: '"notes.txt" changed on disk' }).waitFor()
    // Keep editing: the file is left to the other writer.
    await warn.getByRole('button', { name: 'Keep editing' }).click()
    expect(await fixture.read('notes.txt')).toBe('written elsewhere\n')
    await unsaved(page).first().waitFor()

    // Or overwrite it knowingly.
    await page.keyboard.press(SAVE)
    await warn.getByRole('heading', { name: '"notes.txt" changed on disk' }).waitFor()
    await warn.getByRole('button', { name: 'Overwrite' }).click()
    expect(await fixture.read('notes.txt')).toBe('first line\nsecond line\nthird line from the app\n')
    await expect.poll(() => unsaved(page).count()).toBe(0)
  })

  test('opens the editor from the file’s menu too', async () => {
    const fixture = await fixture_()
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'notes.txt', 'first line\nsecond line\nthird line\n')

    await unstaged(page, 'notes.txt').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Edit file' }).click()
    await editor(page).waitFor()
    expect(await page.getByTestId('file-title').innerText()).toContain('notes.txt')
    // What is on disk is what the editor starts from.
    await expect.poll(() => editor(page).inputValue()).toContain('third line')
  })

  test('deletes a file from its menu; a committed one then shows as a deletion that can be discarded', async () => {
    const fixture = await fixture_()
    const { page } = await open(fixture)

    // The commit panel lists changed files, so the file has one to reach its menu.
    await changeOnDisk(page, fixture, 'notes.txt', 'changed\n')
    await unstaged(page, 'notes.txt').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Delete file…' }).click()
    const ask = page.getByRole('dialog')
    await ask.getByRole('heading', { name: 'Delete "notes.txt"?' }).waitFor()
    await ask.getByRole('button', { name: 'Delete file' }).click()
    await waitFor(() => fixture.exists('notes.txt'), (exists) => !exists, 'the file to be deleted')

    // A committed file shows as a deletion, which can be discarded to bring it back.
    const deleted = page.locator('[data-testid="unstaged-files"] [data-file="notes.txt"]')
    await deleted.waitFor()
    await expect.poll(() => deleted.getAttribute('data-status')).toBe('D')
    await deleted.hover()
    await deleted.getByRole('button', { name: 'Discard changes' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Discard', exact: true }).click()
    await waitFor(() => fixture.exists('notes.txt'), (exists) => exists, 'the file to come back')
    expect(await fixture.read('notes.txt')).toBe('first line\nsecond line\n')
  })

  test('fits multi-digit line numbers inside the editor gutter without overflowing onto code', async () => {
    const fixture = await fixture_()
    const { page } = await open(fixture)
    const content = Array.from({ length: 120 }, (_, index) => `line ${index + 1}`).join('\n')
    await changeOnDisk(page, fixture, 'long.txt', content)

    await startEditing(page, 'long.txt')
    await expect.poll(() => page.locator('.og-editor__gutter > div').count()).toBe(120)

    const measurements = await page.locator('.og-editor__gutter').evaluate((gutter) => {
      const style = getComputedStyle(gutter)
      const rect = gutter.getBoundingClientRect()
      const paddingLeft = parseFloat(style.paddingLeft)
      const paddingRight = parseFloat(style.paddingRight)
      const borderRight = parseFloat(style.borderRightWidth)
      const contentLeft = rect.left + paddingLeft
      const contentRight = rect.right - borderRight - paddingRight
      const rows = Array.from(gutter.children).map((row) => {
        const range = document.createRange()
        range.selectNodeContents(row)
        const textRect = range.getBoundingClientRect()
        return {
          text: row.textContent ?? '',
          textLeft: textRect.left,
          textRight: textRect.right,
          contentLeft,
          contentRight,
        }
      })
      return {
        scrollWidth: gutter.scrollWidth,
        clientWidth: gutter.clientWidth,
        sample20: rows[19],
        sample120: rows[119],
      }
    })

    expect(measurements.scrollWidth).toBeLessThanOrEqual(measurements.clientWidth)
    for (const sample of [measurements.sample20, measurements.sample120]) {
      expect(sample.textLeft).toBeGreaterThanOrEqual(sample.contentLeft - 0.5)
      expect(sample.textRight).toBeLessThanOrEqual(sample.contentRight + 0.5)
    }
    expect(measurements.sample20.text).toBe('20')
    expect(measurements.sample120.text).toBe('120')

    const editorPadding = await page.locator('.og-editor').evaluate((editor) => {
      const gutter = editor.querySelector('.og-editor__gutter')!
      const line = editor.querySelector('.og-editor__line')!
      const input = editor.querySelector('.og-editor__input')!
      const gutterRect = gutter.getBoundingClientRect()
      const lineStyle = getComputedStyle(line)
      const inputRect = input.getBoundingClientRect()
      const inputStyle = getComputedStyle(input)
      const range = document.createRange()
      range.selectNodeContents(line)
      const textRect = range.getBoundingClientRect()
      return {
        linePaddingLeft: parseFloat(lineStyle.paddingLeft),
        inputPaddingLeft: parseFloat(inputStyle.paddingLeft),
        inputPaddingRight: parseFloat(inputStyle.paddingRight),
        textLeft: textRect.left,
        gutterRight: gutterRect.right,
        inputContentLeft: inputRect.left + parseFloat(inputStyle.paddingLeft),
      }
    })
    expect(editorPadding.linePaddingLeft).toBe(14)
    expect(editorPadding.inputPaddingLeft).toBe(14)
    expect(editorPadding.inputPaddingRight).toBe(0)
    expect(editorPadding.textLeft - editorPadding.gutterRight).toBeCloseTo(14, 0)
    expect(Math.abs(editorPadding.textLeft - editorPadding.gutterRight - 14)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(editorPadding.textLeft - editorPadding.inputContentLeft)).toBeLessThanOrEqual(0.5)
  })

  test('supports right-click cut/copy/paste/select-all and OS shortcuts in the file editor', async () => {
    const fixture = await fixture_()
    const { page, electron } = await open(fixture)
    await changeOnDisk(page, fixture, 'notes.txt', 'alpha line\nbeta line\n')

    // Single-click opens in view mode; double-clicking in File Explorer switches into edit mode.
    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()
    const explorerRow = page.locator('[data-explorer-file="notes.txt"]')
    await explorerRow.click()
    await page.locator('.og-code').waitFor()
    await explorerRow.dblclick()
    await editor(page).waitFor()

    const mod = MAC ? 'Meta' : 'Control'
    const modSymbol = MAC ? '⌘' : 'Ctrl+'

    // Right-click in the empty space below the last line still opens the editor context menu.
    const editorBox = await page.locator('.og-editor').boundingBox()
    expect(editorBox).not.toBeNull()
    await page.mouse.click(editorBox!.x + editorBox!.width / 2, editorBox!.y + editorBox!.height - 16, { button: 'right' })
    const menu = page.getByRole('menu')
    await menu.waitFor()
    await expect.poll(() => menu.getByRole('menuitem', { name: 'Cut' }).getAttribute('aria-disabled')).toBe('true')
    await expect.poll(() => menu.getByRole('menuitem', { name: 'Copy' }).getAttribute('aria-disabled')).toBe('true')
    expect(await menu.getByRole('menuitem', { name: 'Cut' }).innerText()).toContain(`${modSymbol}X`)
    expect(await menu.getByRole('menuitem', { name: 'Copy' }).innerText()).toContain(`${modSymbol}C`)
    expect(await menu.getByRole('menuitem', { name: 'Paste' }).innerText()).toContain(`${modSymbol}V`)
    expect(await menu.getByRole('menuitem', { name: 'Select all' }).innerText()).toContain(`${modSymbol}A`)

    // Context menu Select all selects the whole file, then right-click Copy copies it.
    await menu.getByRole('menuitem', { name: 'Select all' }).click()
    await expect.poll(() => editor(page).evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 21])

    await page.mouse.click(editorBox!.x + 120, editorBox!.y + 12, { button: 'right' })
    await page.getByRole('menu').waitFor()
    await page.getByRole('menuitem', { name: 'Copy' }).click()
    await waitFor(
      () => electron.evaluate(({ clipboard }) => clipboard.readText()),
      (text) => text === 'alpha line\nbeta line\n',
      'copied file text on clipboard',
    )

    // Context menu Cut removes the selection and updates clipboard; Mod+Z restores it.
    await page.mouse.click(editorBox!.x + 120, editorBox!.y + 12, { button: 'right' })
    await page.getByRole('menu').waitFor()
    await page.getByRole('menuitem', { name: 'Cut' }).click()
    await expect.poll(() => editor(page).inputValue()).toBe('')
    await page.keyboard.press(`${mod}+z`)
    await expect.poll(() => editor(page).inputValue()).toBe('alpha line\nbeta line\n')

    // Context menu Paste replaces selection with clipboard text.
    await electron.evaluate(({ clipboard }) => clipboard.writeText('pasted content\n'))
    await page.keyboard.press(`${mod}+a`)
    await expect.poll(() => editor(page).evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 21])
    await page.mouse.click(editorBox!.x + 120, editorBox!.y + 12, { button: 'right' })
    await page.getByRole('menu').waitFor()
    await page.getByRole('menuitem', { name: 'Paste' }).click()
    await expect.poll(() => editor(page).inputValue()).toBe('pasted content\n')

    // OS keyboard shortcuts Mod+A, Mod+C, Mod+X, Mod+V work inside the editor.
    await editor(page).focus()
    await page.keyboard.press(`${mod}+a`)
    await page.keyboard.press(`${mod}+c`)
    await waitFor(
      () => electron.evaluate(({ clipboard }) => clipboard.readText()),
      (text) => text === 'pasted content\n',
      'Mod+C clipboard text',
    )
    await page.keyboard.press(`${mod}+x`)
    await expect.poll(() => editor(page).inputValue()).toBe('')
    await page.keyboard.press(`${mod}+v`)
    await expect.poll(() => editor(page).inputValue()).toBe('pasted content\n')
  })

  test('preserves drag selection across virtual scroll and supports Mod+A / Edit -> Select All in file view', async () => {
    const content = Array.from({ length: 150 }, (_, index) => `line ${index + 1} content`).join('\n')
    const fixture = await createFixture(async (f) => {
      await f.write('long.txt', content)
      f.commit('Initial', '2026-11-01T10:00:00Z')
    })
    const { page, electron } = await open(fixture)

    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()
    await page.locator('[data-explorer-file="long.txt"]').click()
    const codeView = page.locator('.og-code')
    await codeView.waitFor()

    // Drag from line 1, scroll far past OVERSCAN=20 so line 1 unmounts, and finish drag on line 140.
    const line1Text = codeView.locator('.og-code__line[data-line="0"] .og-code__text')
    await line1Text.waitFor()
    const line1Box = await line1Text.boundingBox()
    expect(line1Box).not.toBeNull()

    await page.mouse.move(line1Box!.x + 16, line1Box!.y + line1Box!.height / 2)
    await page.mouse.down()

    // Scroll to around line 140 while holding the mouse button down.
    await codeView.evaluate((el) => {
      el.scrollTop = 132 * 20
    })
    const line140Text = codeView.locator('.og-code__line[data-line="139"] .og-code__text')
    await line140Text.waitFor()
    // Confirm line 1 has been unmounted by virtual scrolling.
    expect(await codeView.locator('.og-code__line[data-line="0"]').count()).toBe(0)

    const line140Box = await line140Text.boundingBox()
    expect(line140Box).not.toBeNull()
    await page.mouse.move(line140Box!.x + line140Box!.width - 24, line140Box!.y + line140Box!.height / 2)
    await page.mouse.up()

    // Right-click Copy must still copy from line 1 through line 140.
    await page.mouse.click(line140Box!.x + 40, line140Box!.y + line140Box!.height / 2, { button: 'right' })
    const menu = page.getByRole('menu')
    await menu.waitFor()
    await menu.getByRole('menuitem', { name: 'Copy' }).click()
    await waitFor(
      () => electron.evaluate(({ clipboard }) => clipboard.readText()),
      (text) => text.startsWith('line 1 content\n') && text.includes('line 140 content'),
      'virtual-scroll drag selection copied from line 1 to 140',
    )

    // Mod+A selects all 150 lines, and Mod+C copies all of them.
    const mod = MAC ? 'Meta' : 'Control'
    await electron.evaluate(({ clipboard }) => clipboard.writeText('cleared'))
    await codeView.focus()
    await page.keyboard.press(`${mod}+a`)
    await page.keyboard.press(`${mod}+c`)
    await waitFor(
      () => electron.evaluate(({ clipboard }) => clipboard.readText()),
      (text) => text === content,
      'Mod+A + Mod+C copies entire 150-line file',
    )

    // Application Edit -> Select All menu item also selects the whole file in CodeView.
    await electron.evaluate(({ clipboard }) => clipboard.writeText('cleared-again'))
    await codeView.click()
    await electron.evaluate(({ BrowserWindow, Menu }) => {
      const edit = Menu.getApplicationMenu()!.getMenuItemById('edit')!
      const selectAll = edit.submenu!.items.find((item) => item.label === 'Select All')!
      selectAll.click(undefined as never, BrowserWindow.getAllWindows()[0], BrowserWindow.getAllWindows()[0].webContents)
    })
    await page.mouse.click(line140Box!.x + 40, line140Box!.y + line140Box!.height / 2, { button: 'right' })
    await page.getByRole('menu').waitFor()
    await page.getByRole('menuitem', { name: 'Copy' }).click()
    await waitFor(
      () => electron.evaluate(({ clipboard }) => clipboard.readText()),
      (text) => text === content,
      'Edit -> Select All selects entire 150-line file',
    )
  })

  test('toggles word wrap in file viewer and editor and removes duplicate Ask AI button', async () => {
    const longLine = Array.from({ length: 40 }, (_, i) => `segment_${i}`).join(' ')
    const fixture = await createFixture(async (f) => {
      await f.write('wide.txt', `${longLine}\nsecond line\n`)
      f.commit('Initial', '2026-11-01T10:00:00Z')
    })
    const { page } = await open(fixture)

    await page.getByTestId('toolbar-explorer').click()
    await page.getByTestId('file-explorer-panel').waitFor()
    await page.locator('[data-explorer-file="wide.txt"]').click()
    const codeView = page.locator('.og-code')
    await codeView.waitFor()

    // Only "Add to chat" is present (no duplicate "Ask AI" button).
    await page.getByTestId('file-add-to-chat').waitFor()
    expect(await page.getByTestId('file-ask-ai-edit').count()).toBe(0)

    // Initially word wrap is off and the viewer overflows horizontally.
    const wrapToggle = page.getByTestId('file-word-wrap-toggle')
    await wrapToggle.waitFor()
    expect(await wrapToggle.getAttribute('aria-pressed')).toBe('false')
    await expect
      .poll(() => codeView.evaluate((el) => el.scrollWidth > el.clientWidth))
      .toBe(true)

    // Toggling word wrap on wraps lines in view mode.
    await wrapToggle.click()
    expect(await wrapToggle.getAttribute('aria-pressed')).toBe('true')
    await expect
      .poll(() => codeView.evaluate((el) => el.scrollWidth <= el.clientWidth))
      .toBe(true)

    // Switch to edit mode: word wrap persists, lines wrap without horizontal overflow, and gutter row height matches wrapped line height.
    await page.getByRole('button', { name: 'Edit this file' }).click()
    await editor(page).waitFor()
    expect(await wrapToggle.getAttribute('aria-pressed')).toBe('true')
    await expect
      .poll(() => page.locator('.og-editor').evaluate((el) => el.scrollWidth <= el.clientWidth))
      .toBe(true)
    const wrappedMetrics = await page.locator('.og-editor').evaluate((el) => {
      const line1 = el.querySelector('.og-editor__line')!.getBoundingClientRect().height
      const gutter1 = el.querySelector('.og-editor__gutter > div')!.getBoundingClientRect().height
      return { line1, gutter1 }
    })
    expect(wrappedMetrics.line1).toBeGreaterThan(20)
    expect(Math.abs(wrappedMetrics.line1 - wrappedMetrics.gutter1)).toBeLessThanOrEqual(1)

    // Toggle word wrap back off in edit mode: horizontal overflow returns and line height returns to 20px.
    await wrapToggle.click()
    expect(await wrapToggle.getAttribute('aria-pressed')).toBe('false')
    await expect
      .poll(() => page.locator('.og-editor').evaluate((el) => el.scrollWidth > el.clientWidth))
      .toBe(true)
  })
})
