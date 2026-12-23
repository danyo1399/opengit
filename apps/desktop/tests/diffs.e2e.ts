import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, openChanges, waitFor, type LaunchedApp } from './harness'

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

/** A file with 30 lines, changed in two places far enough apart to form two hunks. */
const numbered = (changed: string[]): string =>
  Array.from({ length: 30 }, (_, index) => (changed.includes(`line ${index + 1}`) ? `${index + 1} changed` : `line ${index + 1}`)).join('\n') + '\n'

async function hunkFixture(): Promise<Fixture> {
  return createFixture(async (fixture) => {
    await fixture.write('big.txt', numbered([]))
    fixture.commit('Base')
  })
}

const row = (page: LaunchedApp['page'], sha: string) => page.locator(`[data-testid="graph-row"][data-sha="${sha}"]`)
const unstagedFile = (page: LaunchedApp['page'], file: string) => page.locator(`[data-testid="unstaged-files"] [data-file="${file}"]`)

/**
 * Change a file outside the app and wait until the app lists it as an unstaged change. The lists are
 * in the right panel, which is closed until a graph row is clicked, so this opens it on the working
 * tree's changes from the WIP row the change brings.
 */
async function changeOnDisk(page: LaunchedApp['page'], fixture: Fixture, file: string, content: string): Promise<void> {
  await fixture.write(file, content)
  await openChanges(page)
  await unstagedFile(page, file).waitFor()
}

describe('staging and discarding parts of files', () => {
  /** A file with 30 lines, its eleventh line replaced by two lines of its own: a modification and an addition in one hunk. */
  const withReplacedLine = (): string => {
    const lines = numbered([]).split('\n')
    return [...lines.slice(0, 10), 'new A', 'new B', ...lines.slice(11)].join('\n')
  }
  const added = (page: LaunchedApp['page'], text: string) => page.getByTestId('diff-view').locator('[data-line-type="insert"]', { hasText: text })

  test('unstages picked lines of a staged file next to a change that stays staged, and leaves the working tree alone', async () => {
    const fixture = await hunkFixture()
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'big.txt', withReplacedLine())
    await page.getByTestId('stage-all').click()
    const staged = page.locator('[data-testid="staged-files"] [data-file="big.txt"]')
    await staged.waitFor()
    await staged.click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()
    await expect.poll(() => diff.getByTestId('hunk-action').first().innerText()).toBe('Unstage hunk')
    const inTheIndex = () => fixture.git(['show', ':big.txt'])
    // All of it is staged: the index holds the file as the working tree has it.
    expect(await inTheIndex()).toBe(withReplacedLine())

    // The addition is selected by double-clicking a word and taken out of the index on its own.
    await added(page, 'new B').dblclick()
    const action = diff.getByTestId('hunk-lines-action')
    await expect.poll(() => action.innerText()).toBe('Unstage 1 line')
    await action.click()
    await waitFor(() => inTheIndex(), (text) => !text.includes('new B') && text.includes('new A'), 'the picked line to leave the index')

    // The other side of the modified line: taking the replacement out leaves its deletion staged, so the
    // eleventh line is gone from the index and nothing stands in its place.
    await added(page, 'new A').dblclick()
    await expect.poll(() => action.innerText()).toBe('Unstage 1 line')
    await action.click()
    await waitFor(() => inTheIndex(), (text) => !text.includes('new A'), 'the replacement to leave the index')
    const stagedChange = fixture.git(['diff', '--cached'])
    expect(stagedChange).toContain('-line 11')
    expect(stagedChange.match(/^\+[^+]/gm)).toBeNull()
    // The working tree is as it was, with both lines back among the unstaged changes.
    expect(await fixture.read('big.txt')).toBe(withReplacedLine())
    const unstaged = fixture.git(['diff'])
    expect(unstaged).toContain('+new A')
    expect(unstaged).toContain('+new B')
  })

  test('keeps the lines picked while the diff is read again and reads the same', async () => {
    const fixture = await hunkFixture()
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'big.txt', withReplacedLine())
    await page.getByTestId('stage-all').click()
    const staged = page.locator('[data-testid="staged-files"] [data-file="big.txt"]')
    await staged.waitFor()
    await staged.click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()
    await expect.poll(() => diff.getByTestId('hunk-action').first().innerText()).toBe('Unstage hunk')
    const inTheIndex = () => fixture.git(['show', ':big.txt'])

    // A line is picked from its gutter. Then the repository is read again for a reason of its own: a file appears elsewhere in it.
    await diff.locator('.og-diff__num.og-diff__cell--insert').last().click()
    const action = diff.getByTestId('hunk-lines-action')
    await expect.poll(() => action.innerText()).toBe('Unstage 1 line')
    await changeOnDisk(page, fixture, 'other.txt', 'unrelated to the file being looked at\n')

    // The diff reads as it did, so the pick stands, and acting on it takes that line and only that line out of the index.
    await expect.poll(() => action.innerText()).toBe('Unstage 1 line')
    await action.click()
    await waitFor(() => inTheIndex(), (text) => !text.includes('new B') && text.includes('new A'), 'the picked line to leave the index')
  })

  test('discards picked lines of an unstaged file next to a change that stays, and stages nothing', async () => {
    const fixture = await hunkFixture()
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'big.txt', withReplacedLine())
    await unstagedFile(page, 'big.txt').click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()
    const discardBtn = diff.getByTestId('hunk-lines-discard')

    // The replacement is thrown away; the deletion of the eleventh line and the line after it stay.
    await added(page, 'new A').dblclick()
    await expect.poll(() => discardBtn.innerText()).toBe('Discard 1 line')
    await discardBtn.click()
    await waitFor(() => fixture.read('big.txt'), (text) => !text.includes('new A') && text.includes('new B'), 'the picked line to be thrown away')
    expect(fixture.git(['diff'])).toContain('-line 11')
    expect(fixture.git(['diff'])).toContain('+new B')

    // Then the other line, picked afresh in the diff as it is now.
    await added(page, 'new B').dblclick()
    await expect.poll(() => discardBtn.innerText()).toBe('Discard 1 line')
    await discardBtn.click()
    await waitFor(() => fixture.read('big.txt'), (text) => !text.includes('new B'), 'the second line to be thrown away')
    // The deletion was never picked, so it is the one change left, and nothing was staged by any of it.
    expect(fixture.git(['diff'])).toContain('-line 11')
    expect(fixture.git(['diff']).match(/^\+[^+]/gm)).toBeNull()
    expect(fixture.git(['diff', '--cached']).trim()).toBe('')
  })

  test('stages one hunk, then discards the other', async () => {
    const fixture = await hunkFixture()
    const { page, screenshot } = await open(fixture)
    await changeOnDisk(page, fixture, 'big.txt', numbered(['line 2', 'line 25']))

    // Clicking the file shows its diff.
    await page.locator('[data-testid="unstaged-files"] [data-file="big.txt"]').click()
    await page.getByTestId('diff-view').waitFor()
    await page.getByTestId('hunk-action').nth(1).waitFor()
    await screenshot('unstaged-diff')

    await page.getByTestId('hunk-action').first().click()
    await waitFor(() => fixture.git(['diff', '--cached']), (diff) => diff.includes('2 changed') && !diff.includes('25 changed'), 'only the first hunk to be staged')
    expect(fixture.git(['diff'])).toContain('25 changed')

    // The remaining hunk is discarded directly from the working tree, which keeps the staged one.
    await page.getByTestId('hunk-discard').first().click()
    await waitFor(() => fixture.read('big.txt'), (text) => text.includes('line 25') && text.includes('2 changed'), 'the second change to be thrown away')
    expect(fixture.git(['diff', '--cached'])).toContain('2 changed')
    expect(fixture.git(['diff']).trim()).toBe('')
  })

  test('quick-stages and quick-unstages single lines on gutter hover in inline and split views', async () => {
    const fixture = await hunkFixture()
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'big.txt', withReplacedLine())
    await unstagedFile(page, 'big.txt').click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()

    // Inline (hunk) view: hover an added line and click the green '+' gutter button.
    await added(page, 'new A').hover()
    const quickBtn = diff.getByTestId('diff-line-quick-action')
    await quickBtn.waitFor()
    expect(await quickBtn.getAttribute('aria-label')).toBe('Stage this line')
    await quickBtn.click()
    await waitFor(() => fixture.git(['show', ':big.txt']), (text) => text.includes('new A') && !text.includes('new B'), 'new A to be staged')
    await expect.poll(() => added(page, 'new A').count()).toBe(0)

    // Switch to Split view and quick-stage the remaining line ('new B').
    await page.getByRole('radio', { name: 'Split view' }).click()
    await added(page, 'new B').hover()
    await diff.getByTestId('diff-line-quick-action').click()
    await waitFor(() => fixture.git(['show', ':big.txt']), (text) => text.includes('new B'), 'new B to be staged in split view')

    // Open the staged diff and quick-unstage a single line via the '-' gutter button.
    const staged = page.locator('[data-testid="staged-files"] [data-file="big.txt"]')
    await staged.waitFor()
    await staged.click()
    await expect.poll(() => diff.getByTestId('hunk-action').first().innerText()).toBe('Unstage hunk')
    await added(page, 'new B').hover()
    const unstageQuick = diff.getByTestId('diff-line-quick-action')
    await unstageQuick.waitFor()
    expect(await unstageQuick.getAttribute('aria-label')).toBe('Unstage this line')
    await unstageQuick.click()
    await waitFor(() => fixture.git(['show', ':big.txt']), (text) => !text.includes('new B') && text.includes('new A'), 'new B to be unstaged')
  })

  test('stages, discards (with undo), and unstages via right-click context menu on single and selected lines', async () => {
    const fixture = await hunkFixture()
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'big.txt', numbered(['line 2', 'line 25']))
    await unstagedFile(page, 'big.txt').click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()

    // Right-click a single changed line in hunk 1: menu offers Discard this line, Stage this line, Discard hunk, Stage hunk, Copy.
    await added(page, '2 changed').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Discard this line' }).waitFor()
    await page.getByRole('menuitem', { name: 'Discard hunk' }).waitFor()
    await page.getByRole('menuitem', { name: 'Stage hunk' }).waitFor()
    await page.getByRole('menuitem', { name: 'Copy' }).waitFor()
    await page.getByRole('menuitem', { name: 'Stage this line' }).click()
    await waitFor(() => fixture.git(['diff', '--cached']), (text) => text.includes('+2 changed') && !text.includes('-line 2\n'), 'only the addition to be staged')
    await expect.poll(() => added(page, '2 changed').count()).toBe(0)

    // Right-click the remaining deletion in hunk 1 and discard it, then undo the discard.
    const delLine2 = diff.locator('[data-line-type="delete"]', { hasText: /^line 2$/ })
    await delLine2.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Discard this line' }).click()
    await waitFor(() => fixture.git(['diff']), (text) => !text.includes('-line 2\n'), 'the deletion of line 2 to be discarded')
    await expect.poll(() => delLine2.count()).toBe(0)

    await page.getByRole('button', { name: 'Undo' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Undo' }).click()
    await waitFor(() => fixture.git(['diff']), (text) => text.includes('-line 2\n'), 'the discarded line to be restored by undo')
    await delLine2.waitFor()

    // Select lines across BOTH hunks via gutter Shift-click (hunk 1 deletion + hunk 2 insertion) and stage them together via context menu.
    await diff.locator('.og-diff__num.og-diff__cell--delete').first().click()
    await page.keyboard.down('Shift')
    await diff.locator('.og-diff__num.og-diff__cell--insert').last().click()
    await page.keyboard.up('Shift')
    await added(page, '25 changed').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Discard selected lines (3)' }).waitFor()
    await page.getByRole('menuitem', { name: 'Stage selected lines (3)' }).click()
    await waitFor(
      () => fixture.git(['diff', '--cached']),
      (text) => text.includes('-line 2\n') && text.includes('+25 changed'),
      'selected lines across hunks to be staged',
    )

    // In staged view, selecting multiple lines via gutter Shift-click and right-clicking offers Unstage selected lines (N).
    const staged = page.locator('[data-testid="staged-files"] [data-file="big.txt"]')
    await staged.click()
    await expect.poll(() => diff.getByTestId('hunk-action').first().innerText()).toBe('Unstage hunk')
    await added(page, '25 changed').waitFor()
    await diff.locator('.og-diff__num.og-diff__cell--insert').first().click()
    await page.keyboard.down('Shift')
    await diff.locator('.og-diff__num.og-diff__cell--insert').last().click()
    await page.keyboard.up('Shift')
    await added(page, '25 changed').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Unstage selected lines (3)' }).click()
    await waitFor(
      () => fixture.git(['diff', '--cached']),
      (text) => !text.includes('+2 changed') && !text.includes('+25 changed'),
      'selected staged lines across hunks to be unstaged',
    )
  })

  test('supports character-level word and block selection in inline and split views', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write(
        'sample.ts',
        ['const alpha = "hello world"', 'const middle = 123', 'const beta = "old value"', 'const tail = 999'].join('\n') + '\n',
      )
      f.commit('Base')
    })
    const { page } = await open(fixture)
    await changeOnDisk(
      page,
      fixture,
      'sample.ts',
      ['const alpha = "hello planet"', 'const middle = 123', 'const beta = "new value"', 'const tail = 999'].join('\n') + '\n',
    )
    await unstagedFile(page, 'sample.ts').click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()

    // 1. Selecting a single word inside a changed line selects only those characters (no whole-line picked highlight).
    const firstInsert = diff.locator('.og-diff__code[data-line-type="insert"]', { hasText: 'planet' })
    const box = await firstInsert.boundingBox()
    if (!box) throw new Error('expected insert line bounding box')
    await page.mouse.dblclick(box.x + 185, box.y + box.height / 2)
    const selectedWord = await page.evaluate(() => window.getSelection()?.toString() ?? '')
    expect(selectedWord.trim().length).toBeGreaterThan(0)
    expect(selectedWord).not.toContain('const alpha')
    expect(await diff.locator('.og-diff__cell--picked').count()).toBe(0)
    await expect.poll(() => diff.getByTestId('hunk-lines-action').innerText()).toBe('Stage 1 line')

    // Right-clicking on the selected word offers line actions and Copy.
    await page.mouse.click(box.x + 185, box.y + box.height / 2, { button: 'right' })
    await page.getByRole('menuitem', { name: 'Discard this line' }).waitFor()
    await page.getByRole('menuitem', { name: 'Stage this line' }).waitFor()
    await page.getByRole('menuitem', { name: 'Copy' }).waitFor()
    await page.keyboard.press('Escape')

    // 2. Selecting a word on an unchanged context line highlights only that word and shows no line-stage actions.
    const contextLine = diff.locator('.og-diff__code[data-line-type="context"]', { hasText: 'middle' })
    const ctxBox = await contextLine.boundingBox()
    if (!ctxBox) throw new Error('expected context line bounding box')
    await page.mouse.dblclick(ctxBox.x + 70, ctxBox.y + ctxBox.height / 2)
    const ctxWord = await page.evaluate(() => window.getSelection()?.toString() ?? '')
    expect(ctxWord).toBe('middle')
    await expect.poll(() => diff.getByTestId('hunk-lines-action').count()).toBe(0)
    await page.mouse.click(ctxBox.x + 70, ctxBox.y + ctxBox.height / 2, { button: 'right' })
    expect(await page.getByRole('menuitem', { name: 'Stage this line' }).count()).toBe(0)
    await page.getByRole('menuitem', { name: 'Copy' }).waitFor()
    await page.keyboard.press('Escape')

    // 3. Split view: dragging across lines on the 'new' side locks selection to 'new' (no old-side bleed),
    // and switching to drag on the 'old' side works cleanly on the first try.
    await page.getByRole('radio', { name: 'Split view' }).click()
    const newStart = diff.locator('.og-diff__code[data-side="new"][data-line-type="insert"]', { hasText: 'planet' })
    const newEnd = diff.locator('.og-diff__code[data-side="new"][data-line-type="insert"]', { hasText: 'new value' })
    const nsBox = await newStart.boundingBox()
    const neBox = await newEnd.boundingBox()
    if (!nsBox || !neBox) throw new Error('expected split new-side lines')
    await page.mouse.move(nsBox.x + 30, nsBox.y + nsBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(neBox.x + 120, neBox.y + neBox.height / 2, { steps: 6 })
    await page.mouse.up()
    const splitNewText = await page.evaluate(() => window.getSelection()?.toString() ?? '')
    expect(splitNewText).toContain('planet')
    expect(splitNewText).not.toContain('hello world')
    expect(splitNewText).not.toContain('old value')
    await expect.poll(() => diff.getByTestId('hunk-lines-action').innerText()).toBe('Stage 2 lines')

    // Switch drag to 'old' side and stage the two old deletions via context menu.
    const oldStart = diff.locator('.og-diff__code[data-side="old"][data-line-type="delete"]', { hasText: 'hello world' })
    const oldEnd = diff.locator('.og-diff__code[data-side="old"][data-line-type="delete"]', { hasText: 'old value' })
    const osBox = await oldStart.boundingBox()
    const oeBox = await oldEnd.boundingBox()
    if (!osBox || !oeBox) throw new Error('expected split old-side lines')
    await page.mouse.move(osBox.x + 30, osBox.y + osBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(oeBox.x + 120, oeBox.y + oeBox.height / 2, { steps: 6 })
    await page.mouse.up()
    const splitOldText = await page.evaluate(() => window.getSelection()?.toString() ?? '')
    expect(splitOldText).toContain('hello world')
    expect(splitOldText).not.toContain('hello planet')
    await page.mouse.click(oeBox.x + 60, oeBox.y + oeBox.height / 2, { button: 'right' })
    await page.getByRole('menuitem', { name: 'Stage selected lines (2)' }).click()
    await waitFor(
      () => fixture.git(['diff', '--cached']),
      (text) => text.includes('-const alpha = "hello world"') && text.includes('-const beta = "old value"') && !text.includes('+const alpha'),
      'only the two old deletions to be staged from split-view character selection',
    )
  })

  test('stages, unstages, and discards the open file from the diff header', async () => {
    const fixture = await hunkFixture()
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'big.txt', numbered(['line 3']))
    await unstagedFile(page, 'big.txt').click()
    await page.getByTestId('diff-view').waitFor()

    // Stage File button in the diff header stages the file and closes the diff when no unstaged files remain.
    await page.getByTestId('diff-stage-file').click()
    const staged = page.locator('[data-testid="staged-files"] [data-file="big.txt"]')
    await staged.waitFor()
    await page.getByTestId('diff-title').waitFor({ state: 'detached' })

    // Opening the staged diff shows Unstage File; unstaging the sole staged file closes the diff.
    await staged.click()
    await page.getByTestId('diff-unstage-file').click()
    await unstagedFile(page, 'big.txt').waitFor()
    await page.getByTestId('diff-title').waitFor({ state: 'detached' })

    // Opening the unstaged diff shows Discard file changes; discarding the sole unstaged file closes the diff.
    await unstagedFile(page, 'big.txt').click()
    await page.getByTestId('diff-discard-file').click()
    await page.getByRole('dialog').getByRole('button', { name: 'Discard', exact: true }).click()
    await waitFor(() => fixture.read('big.txt'), (content) => content === numbered([]), 'file changes to be discarded from header')
    await page.getByTestId('diff-title').waitFor({ state: 'detached' })
  })

  test('advances to the next or previous file on stage/unstage, stays open on partial hunk stage, and closes when empty or on stage-all', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'a\n')
      await f.write('b.txt', numbered([]))
      await f.write('c.txt', 'c\n')
      f.commit('Base')
    })
    const { page } = await open(fixture)
    await fixture.write('a.txt', 'a changed\n')
    await fixture.write('b.txt', numbered(['line 2', 'line 28']))
    await fixture.write('c.txt', 'c changed\n')
    await openChanges(page)
    await unstagedFile(page, 'c.txt').waitFor()

    const titlePath = page.getByTestId('diff-title-path')
    const stagedFile = (file: string) => page.locator(`[data-testid="staged-files"] [data-file="${file}"]`)

    // Open middle file b.txt (two hunks). Staging the first hunk keeps b.txt open.
    await unstagedFile(page, 'b.txt').click()
    await page.getByTestId('diff-view').waitFor()
    await expect.poll(() => titlePath.innerText()).toContain('b.txt')
    await page.getByTestId('hunk-action').first().click()
    await stagedFile('b.txt').waitFor()
    await expect.poll(() => page.getByTestId('hunk-action').count()).toBe(1)
    expect(await titlePath.innerText()).toContain('b.txt')

    // Staging the last hunk of b.txt advances to c.txt (the next unstaged file).
    await page.getByTestId('hunk-action').first().click()
    await expect.poll(() => titlePath.innerText()).toContain('c.txt')

    // Staging c.txt (the last unstaged file) steps back to a.txt.
    await page.getByTestId('diff-stage-file').click()
    await expect.poll(() => titlePath.innerText()).toContain('a.txt')

    // Stage All while viewing a.txt closes the diff cleanly.
    await page.getByTestId('stage-all').click()
    await page.getByTestId('diff-title').waitFor({ state: 'detached' })

    // All three files are now staged: unstaging b.txt advances to c.txt.
    await stagedFile('b.txt').click()
    await page.getByTestId('diff-view').waitFor()
    await expect.poll(() => titlePath.innerText()).toContain('b.txt')
    await page.getByTestId('diff-unstage-file').click()
    await expect.poll(() => titlePath.innerText()).toContain('c.txt')
  })

  test('discards a file change and undoes it', async () => {
    const fixture = await hunkFixture()
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'big.txt', numbered(['line 3']))
    const file = unstagedFile(page, 'big.txt')

    await file.hover()
    await file.getByRole('button', { name: 'Discard changes' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Discard', exact: true }).click()
    // Git takes the file away for an instant while it puts the old content back.
    const text = async (): Promise<string> => ((await fixture.exists('big.txt')) ? fixture.read('big.txt') : '')
    await waitFor(text, (content) => content === numbered([]), 'the change to be discarded')
    await expect.poll(() => page.getByTestId('unstaged-files').count()).toBe(0)

    // The discarded change was kept, so undo brings it back.
    await page.getByRole('button', { name: 'Undo' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Undo' }).click()
    await waitFor(text, (content) => content.includes('3 changed'), 'the discarded change to come back')
  })

  test('discards all unstaged changes while keeping staged changes, and undoes it', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('staged.txt', 'staged base\n')
      await f.write('both.txt', 'both base\n')
      await f.write('unstaged.txt', 'unstaged base\n')
      f.commit('Base')
      await f.write('staged.txt', 'staged v2\n')
      await f.write('both.txt', 'both staged\n')
      f.git(['add', 'staged.txt', 'both.txt'])
      await f.write('both.txt', 'both unstaged\n')
      await f.write('unstaged.txt', 'unstaged v2\n')
      await f.write('untracked.txt', 'throw away\n')
    })
    const { page } = await open(fixture)
    await openChanges(page)
    await page.locator('[data-testid="staged-files"] [data-file="staged.txt"]').waitFor()
    await page.locator('[data-testid="unstaged-files"] [data-file="unstaged.txt"]').waitFor()

    // Trigger via the Unstaged Files header icon button.
    await page.getByTestId('discard-unstaged').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('heading', { name: 'Discard all unstaged changes?' }).waitFor()
    expect(await dialog.innerText()).toContain('Staged changes will be kept.')
    await dialog.getByRole('button', { name: 'Discard unstaged' }).click()

    await waitFor(() => fixture.read('unstaged.txt'), (content) => content === 'unstaged base\n', 'unstaged.txt to revert')
    await waitFor(() => fixture.read('both.txt'), (content) => content === 'both staged\n', 'both.txt to revert to staged content')
    await waitFor(() => fixture.exists('untracked.txt'), (exists) => !exists, 'untracked.txt to be deleted')
    expect(fixture.git(['show', ':staged.txt'])).toBe('staged v2\n')
    expect(fixture.git(['show', ':both.txt'])).toBe('both staged\n')
    await expect.poll(() => page.getByTestId('unstaged-files').count()).toBe(0)
    await page.locator('[data-testid="staged-files"] [data-file="both.txt"]').waitFor()

    // Undo brings back the tracked unstaged edits while staged changes stay staged.
    const undoBtn = page.getByRole('button', { name: 'Undo', exact: true })
    await expect.poll(() => undoBtn.getAttribute('data-tip')).toContain('Undo: Discard all unstaged changes')
    await undoBtn.click()
    await page.getByRole('dialog').getByRole('button', { name: 'Undo' }).click()
    await waitFor(() => fixture.read('unstaged.txt'), (content) => content === 'unstaged v2\n', 'unstaged.txt edit to return')
    await waitFor(() => fixture.read('both.txt'), (content) => content === 'both unstaged\n', 'both.txt unstaged edit to return')
    expect(fixture.git(['show', ':staged.txt'])).toBe('staged v2\n')
    expect(fixture.git(['show', ':both.txt'])).toBe('both staged\n')

    // Trigger the same unstaged-only discard from the Unstaged Files overflow menu.
    await page.getByTestId('unstaged-more').click()
    await page.getByRole('menuitem', { name: 'Discard all unstaged changes…' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Discard unstaged' }).click()
    await waitFor(() => fixture.read('unstaged.txt'), (content) => content === 'unstaged base\n', 'unstaged.txt to revert via menu')
    expect(fixture.git(['show', ':staged.txt'])).toBe('staged v2\n')
    expect(fixture.git(['show', ':both.txt'])).toBe('both staged\n')
  })

  test('discards only matching unstaged files under a filter, and discards both staged and unstaged changes via Discard all changes with undo', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('staged.txt', 'staged base\n')
      await f.write('one.txt', 'one base\n')
      await f.write('two.txt', 'two base\n')
      f.commit('Base')
      await f.write('staged.txt', 'staged v2\n')
      f.git(['add', 'staged.txt'])
      await f.write('one.txt', 'one v2\n')
      await f.write('two.txt', 'two v2\n')
    })
    const { page } = await open(fixture)
    await openChanges(page)
    await page.locator('[data-testid="unstaged-files"] [data-file="one.txt"]').waitFor()
    await page.locator('[data-testid="unstaged-files"] [data-file="two.txt"]').waitFor()

    // Filter to one.txt and discard matching unstaged only.
    const filter = page.getByTestId('file-filter')
    await filter.fill('one')
    await expect.poll(() => page.getByTestId('discard-unstaged').getAttribute('aria-label')).toBe('Discard unstaged changes of 1 matching file')
    await page.getByTestId('discard-unstaged').click()
    await page.getByRole('dialog').getByRole('button', { name: 'Discard', exact: true }).click()
    await waitFor(() => fixture.read('one.txt'), (content) => content === 'one base\n', 'one.txt to revert')
    expect(await fixture.read('two.txt')).toBe('two v2\n')
    expect(fixture.git(['show', ':staged.txt'])).toBe('staged v2\n')

    // Clear filter and use top-level Discard all changes: discards both staged and unstaged.
    await page.getByRole('button', { name: 'Clear the file filter' }).click()
    await page.locator('[data-testid="staged-files"] [data-file="staged.txt"]').waitFor()
    await page.getByTestId('discard-all').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('heading', { name: 'Discard all changes?' }).waitFor()
    expect(await dialog.innerText()).toContain('Staged and unstaged changes')
    await dialog.getByRole('button', { name: 'Discard all' }).click()
    await waitFor(() => fixture.git(['status', '--porcelain'], { GIT_OPTIONAL_LOCKS: '0' }).trim(), (out) => out === '', 'both staged and unstaged changes to be discarded')
    expect(await fixture.read('staged.txt')).toBe('staged base\n')
    expect(await fixture.read('two.txt')).toBe('two base\n')

    // Undo restores staged changes as staged and unstaged changes as unstaged.
    const undoBtn = page.getByRole('button', { name: 'Undo', exact: true })
    await expect.poll(() => undoBtn.getAttribute('data-tip')).toContain('Undo: Discard all changes')
    await undoBtn.click()
    await page.getByRole('dialog').getByRole('button', { name: 'Undo' }).click()
    await waitFor(() => fixture.git(['show', ':staged.txt']), (content) => content === 'staged v2\n', 'staged.txt to be restored as staged')
    expect(await fixture.read('two.txt')).toBe('two v2\n')
    expect(fixture.git(['diff', '--name-only']).trim()).toBe('two.txt')
  })

  test('unstages a file without touching its content', async () => {
    const fixture = await hunkFixture()
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'big.txt', numbered(['line 4']))
    await page.getByTestId('stage-all').click()
    await page.locator('[data-testid="staged-files"] [data-file="big.txt"]').waitFor()

    const staged = page.locator('[data-testid="staged-files"] [data-file="big.txt"]')
    await staged.hover()
    await staged.getByRole('button', { name: 'Unstage file' }).click()
    await waitFor(() => fixture.git(['diff', '--cached']).trim(), (diff) => diff === '', 'the file to be unstaged')
    expect(await fixture.read('big.txt')).toContain('4 changed')
    await page.locator('[data-testid="unstaged-files"] [data-file="big.txt"]').waitFor()
  })
  test('keeps Windows line endings when staging a hunk', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('crlf.txt', 'one\r\ntwo\r\nthree\r\nfour\r\n')
      f.commit('Base')
    })
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'crlf.txt', 'one\r\ntwo\r\nTHREE\r\nfour\r\n')
    await unstagedFile(page, 'crlf.txt').click()
    await page.getByTestId('diff-view').waitFor()
    await page.getByTestId('hunk-action').first().click()
    await waitFor(() => fixture.git(['diff', '--cached']).trim(), (diff) => diff !== '', 'the hunk to be staged')
    // The staged file still uses CRLF throughout: staging must not rewrite the file.
    expect(fixture.git(['show', ':crlf.txt'])).toBe('one\r\ntwo\r\nTHREE\r\nfour\r\n')
  })

  test('shows an untracked file as additions and stages part of it', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('Base')
    })
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'new.txt', 'first\nsecond\n')
    await unstagedFile(page, 'new.txt').click()

    const diff = page.getByTestId('diff-view')
    await diff.waitFor()
    await expect.poll(() => diff.innerText()).toContain('first')
    expect(await page.getByTestId('diff-title').innerText()).toBe('new.txt')

    // Selecting part of the first line and staging it adds a file holding only that line.
    await diff.locator('[data-line-type="insert"]', { hasText: 'first' }).dblclick()
    await page.getByTestId('hunk-lines-action').click()
    // A regular file, as the file in the working tree is.
    await waitFor(() => fixture.git(['ls-files', '--stage', 'new.txt']), (out) => out.startsWith('100644 '), 'the picked line to be staged')
    expect(fixture.git(['show', ':new.txt'])).toBe('first\n')
    expect(await fixture.read('new.txt')).toBe('first\nsecond\n')

    // What is left of the file is an ordinary unstaged change now.
    await page.locator('[data-testid="staged-files"] [data-file="new.txt"]').waitFor()
    await page.locator('[data-testid="unstaged-files"] [data-file="new.txt"]').waitFor()
    await page.getByTestId('stage-all').click()
    await waitFor(async () => fixture.git(['diff']).trim(), (diff) => diff === '', 'the rest of the file to be staged')
    expect(fixture.git(['show', ':new.txt'])).toBe('first\nsecond\n')
  })
})

describe('understanding changes', () => {
  test('shows a file at a commit, who wrote each line, and its history', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('notes.txt', 'first line\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await f.write('notes.txt', 'first line\nsecond line\n')
      f.commit('Second', '2026-11-02T10:00:00Z')
    })
    const { page, screenshot } = await open(fixture)
    const second = fixture.git(['rev-parse', 'HEAD']).trim()

    await row(page, second).click()
    await page.getByTestId('commit-title').waitFor()
    await page.getByTestId('diff-file-list').locator('[data-file="notes.txt"]').click()
    await page.getByTestId('diff-view').waitFor()

    // The whole file as this commit has it.
    await page.getByRole('button', { name: 'View file', exact: true }).click()
    await page.getByTestId('file-title').waitFor()
    await expect.poll(() => page.locator('.og-code').innerText()).toContain('second line')
    await screenshot('file-view')
    // Closing it comes back to the graph, with the commit still in the right panel.
    await page.getByTestId('close-view').click()
    await page.getByTestId('commit-title').waitFor()
    await page.getByTestId('diff-file-list').locator('[data-file="notes.txt"]').click()
    await page.getByTestId('diff-view').waitFor()

    // Who wrote each line.
    await page.getByRole('button', { name: 'Blame', exact: true }).click()
    await page.locator('.og-blame').first().waitFor()
    const authors = await page.locator('.og-blame__author').allInnerTexts()
    expect(authors.length).toBe(2)
    expect(new Set(authors)).toEqual(new Set(['Ada Author']))
    expect(await page.getByTestId('blame-title').innerText()).toContain(second.slice(0, 7))
    await screenshot('blame-view')
    // Clicking a line's commit goes to it in the graph, and shows it in the right panel.
    await page.locator('.og-blame__sha').first().click()
    await page.getByTestId('commit-title').waitFor()
    await expect.poll(() => page.getByTestId('blame-title').count()).toBe(0)

    // The commits that touched the file.
    await page.getByTestId('diff-file-list').locator('[data-file="notes.txt"]').click()
    await page.getByRole('button', { name: 'File history' }).click()
    await page.getByTestId('file-history').waitFor()
    expect(await page.getByTestId('file-history').innerText()).toMatch(/Second[\s\S]*First/)
  })

  test('shows the diff of each file opened in turn from the file list', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'alpha\n')
      await f.write('b.txt', 'beta\n')
      f.commit('First')
    })
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'a.txt', 'alpha changed\n')
    await changeOnDisk(page, fixture, 'b.txt', 'beta changed\n')
    const unstaged = (name: string) => unstagedFile(page, name)
    const diff = page.getByTestId('diff-view')

    await unstaged('a.txt').click()
    await expect.poll(() => diff.innerText()).toContain('alpha changed')
    // A second file opened over the first shows its own diff, not a prompt to choose one.
    await unstaged('b.txt').click()
    await expect.poll(() => diff.innerText()).toContain('beta changed')
  })

  test('shows a single path in the diff header, and old → new when renamed or moved', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('docs/features.md', '# Features\n\nline one\nline two\n')
      f.commit('Base', '2026-11-01T10:00:00Z')
    })
    const { page } = await open(fixture)

    // Unstaged edit: shows the file path once with a muted directory prefix.
    await changeOnDisk(page, fixture, 'docs/features.md', '# Features\n\nline one\nline two\nline three\n')
    await unstagedFile(page, 'docs/features.md').click()
    await page.getByTestId('diff-view').waitFor()
    await expect.poll(() => page.getByTestId('diff-title').innerText()).toBe('docs/features.md')
    expect(await page.locator('.og-diffpage__dir').innerText()).toBe('docs/')

    // Staged rename/move: shows oldPath → newPath.
    await fixture.mkdir('notes')
    fixture.git(['mv', 'docs/features.md', 'notes/guide.md'])
    const stagedGuide = page.locator('[data-testid="staged-files"] [data-file="notes/guide.md"]')
    await stagedGuide.waitFor()
    await stagedGuide.click()
    await expect.poll(() => page.getByTestId('diff-title').innerText()).toBe('docs/features.md → notes/guide.md')

    // Committed rename/move: commit details diff also shows oldPath → newPath.
    await page.getByTestId('close-view').click()
    const moveSha = fixture.commit('Move guide', '2026-11-02T10:00:00Z')
    await row(page, moveSha).waitFor()
    await row(page, moveSha).click()
    await page.getByTestId('commit-title').waitFor()
    await page.getByTestId('diff-file-list').locator('[data-file="notes/guide.md"]').click()
    await expect.poll(() => page.getByTestId('diff-title').innerText()).toContain('docs/features.md → notes/guide.md')
  })

  test('keeps the graph in view, with one view over it at most', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('notes.txt', 'first line\n')
      f.commit('First')
    })
    const { page, screenshot } = await open(fixture)
    const head = fixture.git(['rev-parse', 'HEAD']).trim()
    const graphShown = () => row(page, head).isVisible()

    // A commit shows in the right panel, and the graph stays.
    await row(page, head).click()
    await page.getByTestId('commit-title').waitFor()
    expect(await graphShown()).toBe(true)
    await screenshot('commit-panel')

    // A file of it opens its diff over the graph; the whole file then takes the diff's place.
    await page.getByTestId('diff-file-list').locator('[data-file="notes.txt"]').click()
    await page.getByTestId('diff-view').waitFor()
    await screenshot('commit-panel-diff')
    await page.getByRole('button', { name: 'View file', exact: true }).click()
    await page.getByTestId('file-title').waitFor()
    expect(await page.getByTestId('diff-view').count()).toBe(0)

    // One Escape is back to the graph, however the view was reached, and the commit stays shown.
    await page.keyboard.press('Escape')
    await expect.poll(graphShown).toBe(true)
    expect(await page.getByTestId('file-title').count()).toBe(0)
    expect(await page.getByTestId('commit-title').isVisible()).toBe(true)

    // So does the close button.
    await page.getByTestId('diff-file-list').locator('[data-file="notes.txt"]').click()
    await page.getByTestId('diff-view').waitFor()
    await page.getByTestId('close-view').click()
    await expect.poll(graphShown).toBe(true)

    // On the graph, Escape closes the right panel, and the graph is all there is.
    await page.keyboard.press('Escape')
    await expect.poll(() => page.locator('.og-side--right').count()).toBe(0)
    expect(await page.getByTestId('commit-title').count()).toBe(0)
    expect(await graphShown()).toBe(true)
  })

  test('searches file contents and jumps to the match', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('src/app.ts', 'export const answer = 42\nexport const other = 1\n')
      await f.write('README.md', '# Demo\n')
      f.commit('First')
    })
    const { page, screenshot } = await open(fixture)

    await page.keyboard.press('Meta+p')
    await page.locator('.og-fuzzy__input').fill('Search file contents')
    await page.getByRole('dialog', { name: 'Fuzzy finder' }).getByRole('option', { name: /Search file contents/ }).click()
    await page.getByLabel('Search text').fill('answer')
    await page.getByTestId('run-search').click()
    await page.locator('.og-searchview__match').first().waitFor()
    expect(await page.locator('.og-searchview__path').innerText()).toBe('src/app.ts')
    await screenshot('text-search')

    await page.locator('.og-searchview__match').first().click()
    await page.getByTestId('file-title').waitFor()
    await expect.poll(() => page.locator('.og-code__line--focus').innerText()).toContain('export const answer = 42')
  })

  test('renders multi-digit line numbers in file view without truncating them', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('long.txt', Array.from({ length: 120 }, (_, index) => `line ${index + 1}`).join('\n') + '\n')
      f.commit('Add 120-line file', '2026-11-01T10:00:00Z')
    })
    const { page } = await open(fixture)
    const sha = fixture.git(['rev-parse', 'HEAD']).trim()

    await row(page, sha).click()
    await page.getByTestId('commit-title').waitFor()
    await page.getByTestId('diff-file-list').locator('[data-file="long.txt"]').click()
    await page.getByTestId('diff-view').waitFor()

    await page.getByRole('button', { name: 'View file', exact: true }).click()
    await page.getByTestId('file-title').waitFor()
    await page.locator('.og-code__gutter').first().waitFor()

    const measureVisibleGutters = async () =>
      page.locator('.og-code__gutter').evaluateAll((gutters) =>
        gutters.map((gutter) => {
          const style = getComputedStyle(gutter)
          const rect = gutter.getBoundingClientRect()
          const range = document.createRange()
          range.selectNodeContents(gutter)
          const textRect = range.getBoundingClientRect()
          const paddingLeft = parseFloat(style.paddingLeft)
          const paddingRight = parseFloat(style.paddingRight)
          const borderRight = parseFloat(style.borderRightWidth)
          return {
            text: gutter.textContent ?? '',
            scrollWidth: gutter.scrollWidth,
            clientWidth: gutter.clientWidth,
            textLeft: textRect.left,
            textRight: textRect.right,
            contentLeft: rect.left + paddingLeft,
            contentRight: rect.right - borderRight - paddingRight,
          }
        }),
      )

    const topGutters = await measureVisibleGutters()
    expect(topGutters.some((item) => item.text === '20')).toBe(true)
    for (const item of topGutters) {
      expect(item.scrollWidth).toBeLessThanOrEqual(item.clientWidth)
      expect(item.textLeft).toBeGreaterThanOrEqual(item.contentLeft - 0.5)
      expect(item.textRight).toBeLessThanOrEqual(item.contentRight + 0.5)
    }

    const codePadding = await page
      .locator('.og-code__line')
      .first()
      .evaluate((line) => {
        const gutter = line.querySelector('.og-code__gutter')!
        const textEl = line.querySelector('.og-code__text')!
        const range = document.createRange()
        range.selectNodeContents(textEl)
        const textRect = range.getBoundingClientRect()
        const gutterRect = gutter.getBoundingClientRect()
        return {
          paddingLeft: parseFloat(getComputedStyle(textEl).paddingLeft),
          gapFromGutter: textRect.left - gutterRect.right,
        }
      })
    expect(codePadding.paddingLeft).toBe(14)
    expect(codePadding.gapFromGutter).toBeGreaterThanOrEqual(13.5)

    await page.locator('.og-code').evaluate((element) => {
      element.scrollTop = element.scrollHeight
    })
    await page.locator('.og-code__gutter', { hasText: /^120$/ }).waitFor()

    const bottomGutters = await measureVisibleGutters()
    expect(bottomGutters.some((item) => item.text === '120')).toBe(true)
    for (const item of bottomGutters) {
      expect(item.scrollWidth).toBeLessThanOrEqual(item.clientWidth)
      expect(item.textLeft).toBeGreaterThanOrEqual(item.contentLeft - 0.5)
      expect(item.textRight).toBeLessThanOrEqual(item.contentRight + 0.5)
    }
  })

  test("offers hunk, inline and split views, and stages by hunk in each", async () => {
    const fixture = await hunkFixture()
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'big.txt', numbered(['line 5', 'line 25']))
    await unstagedFile(page, 'big.txt').click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()
    const layout = (name: string) => page.getByRole('radio', { name })
    const shown = (text: string) => diff.locator('.og-diff__code', { hasText: new RegExp(`^${text}$`) })

    // The hunk view, the default, shows each change with three lines around it and nothing of the middle of the file.
    expect(await layout('Hunk view').getAttribute('aria-checked')).toBe('true')
    await expect.poll(() => diff.getByTestId('hunk-action').count()).toBe(2)
    expect(await shown('line 15').count()).toBe(0)
    expect(await shown('line 8').count()).toBe(1)

    // Inline shows the whole file in one column, with the hunk actions still over each change.
    await layout('Inline view').click()
    await expect.poll(() => shown('line 15').count()).toBe(1)
    expect(await diff.evaluate((element) => element.classList.contains('og-diff--inline'))).toBe(true)
    expect(await diff.getByTestId('hunk-action').count()).toBe(2)

    // Split shows the whole file on both sides.
    await layout('Split view').click()
    await expect.poll(() => shown('line 15').count()).toBe(2)
    expect(await diff.evaluate((element) => element.classList.contains('og-diff--inline'))).toBe(false)

    // Staging the second hunk from the whole file stages that change alone.
    await diff.getByTestId('hunk-action').nth(1).click()
    await waitFor(() => fixture.git(['diff', '--cached']), (text) => text.includes('+25 changed') && !text.includes('+5 changed'), 'only the second change to be staged')
  })

  test('expands hidden context lines above, between, and below hunks in hunk view and preserves hunk staging', async () => {
    const makeLines = (changed: number[]): string =>
      Array.from({ length: 100 }, (_, index) => {
        const lineNum = index + 1
        return changed.includes(lineNum) ? `${lineNum} changed` : `line ${lineNum}`
      }).join('\n') + '\n'

    const fixture = await createFixture(async (f) => {
      await f.write('context.txt', makeLines([]))
      f.commit('Base')
    })
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'context.txt', makeLines([25, 80]))
    await unstagedFile(page, 'context.txt').click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()

    const shown = (text: string) => diff.locator('.og-diff__code', { hasText: new RegExp(`^${text}$`) })

    // Initially only hunks around lines 25 and 80 are shown; top, middle, and bottom unchanged lines are hidden.
    await expect.poll(() => diff.getByTestId('hunk-action').count()).toBe(2)
    expect(await shown('line 1').count()).toBe(0)
    expect(await shown('line 40').count()).toBe(0)
    expect(await shown('line 95').count()).toBe(0)
    await diff.locator('[data-testid="diff-expand-up"][data-gap="0"]').waitFor()
    await diff.locator('[data-testid="diff-expand-down"][data-gap="1"]').waitFor()
    await diff.locator('[data-testid="diff-expand-up"][data-gap="1"]').waitFor()
    await diff.locator('[data-testid="diff-expand-down"][data-gap="2"]').waitFor()

    // Middle gap (48 lines: 29..76): expand up 20 lines -> 57..76 appear and a standalone gap bar appears.
    await diff.locator('[data-testid="diff-expand-up"][data-gap="1"]').click()
    await expect.poll(() => shown('line 57').count()).toBe(1)
    expect(await shown('line 76').count()).toBe(1)
    expect(await shown('line 56').count()).toBe(0)
    await diff.locator('[data-testid="diff-gap-bar"][data-gap="1"]').waitFor()

    // Middle gap: expand down 20 lines -> 29..48 appear and remaining 8 lines offer "Show 8 hidden lines".
    await diff.locator('[data-testid="diff-expand-down"][data-gap="1"]').click()
    await expect.poll(() => shown('line 29').count()).toBe(1)
    expect(await shown('line 48').count()).toBe(1)
    await diff.locator('[data-testid="diff-expand-all"][data-gap="1"]').waitFor()

    // Middle gap: click expand-all -> 49..56 appear and standalone gap bar 1 disappears.
    await diff.locator('[data-testid="diff-expand-all"][data-gap="1"]').click()
    await expect.poll(() => shown('line 49').count()).toBe(1)
    expect(await shown('line 56').count()).toBe(1)
    expect(await diff.locator('[data-testid="diff-gap-bar"][data-gap="1"]').count()).toBe(0)

    // Top gap (21 lines: 1..21): scroll to top, expand up twice (20 lines, then remaining 1 line).
    await diff.evaluate((element) => {
      element.scrollTop = 0
    })
    await diff.locator('[data-testid="diff-expand-up"][data-gap="0"]').click()
    await expect.poll(() => shown('line 2').count()).toBe(1)
    expect(await shown('line 1').count()).toBe(0)
    await diff.locator('[data-testid="diff-expand-up"][data-gap="0"]').click()
    await expect.poll(() => shown('line 1').count()).toBe(1)
    expect(await diff.locator('[data-testid="diff-expand-up"][data-gap="0"]').count()).toBe(0)

    // Bottom gap (17 lines: 84..100): scroll to bottom and expand down -> lines 84..100 appear and bottom gap bar disappears.
    await diff.evaluate((element) => {
      element.scrollTop = element.scrollHeight
    })
    const bottomBtn = diff.locator('[data-testid="diff-expand-down"][data-gap="2"]')
    await bottomBtn.waitFor()
    await bottomBtn.click()
    await expect.poll(() => shown('line 84').count()).toBe(1)
    expect(await diff.locator('[data-testid="diff-gap-bar"][data-gap="2"]').count()).toBe(0)
    await diff.evaluate((element) => {
      element.scrollTop = element.scrollHeight
    })
    await expect.poll(() => shown('line 100').count()).toBe(1)

    // Stage hunk 2 after context expansion and verify only hunk 2 is staged.
    await diff.getByRole('button', { name: 'Stage hunk 2' }).click()
    await waitFor(
      () => fixture.git(['diff', '--cached']),
      (text) => text.includes('+80 changed') && !text.includes('+25 changed'),
      'only the second hunk to be staged after expanding context',
    )
  })

  test('synchronises split-view horizontal scrolling and shifts all lines at the same rate', async () => {
    const shortLine = 'short_line'
    const mediumLine = `medium_line_${'m'.repeat(43)}`
    const longLine = `long_line_${'l'.repeat(70)}`
    const veryLongLine = `very_long_${'word '.repeat(118)}end`
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', `${shortLine}\n${mediumLine}\n${longLine}\n${veryLongLine}\n`)
      f.commit('First')
    })
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'a.txt', `${shortLine}\n${mediumLine}\n${longLine}\n${veryLongLine} more\n`)
    await unstagedFile(page, 'a.txt').click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()
    await page.getByRole('radio', { name: 'Split view' }).click()
    const newVeryLong = diff.locator('.og-diff__code[data-side="new"]', { hasText: 'more' })
    await newVeryLong.waitFor()

    // However long the lines, both sides fit inside the view and the view itself does not scroll sideways.
    const view = await diff.boundingBox()
    const right = await newVeryLong.boundingBox()
    expect(right && view && right.x + right.width).toBeLessThanOrEqual((view?.x ?? 0) + (view?.width ?? 0))
    expect(await diff.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)

    const measureLefts = () =>
      diff.evaluate((root) => {
        const prefixes = ['short_line', 'medium_line_', 'long_line_', 'very_long_']
        const readSide = (side: 'old' | 'new') =>
          prefixes.map((prefix) => {
            const cell = [...root.querySelectorAll(`.og-diff__code[data-side="${side}"]`)].find((el) =>
              el.textContent?.startsWith(prefix),
            )
            const inner = cell?.querySelector('.og-diff__code-inner')
            if (!inner) return null
            const walker = document.createTreeWalker(inner, NodeFilter.SHOW_TEXT)
            let node: Node | null = walker.nextNode()
            while (node && (node.textContent?.length ?? 0) === 0) node = walker.nextNode()
            if (!node) return null
            const range = document.createRange()
            range.setStart(node, 0)
            range.setEnd(node, 1)
            return range.getBoundingClientRect().left
          })
        return { old: readSide('old'), new: readSide('new') }
      })

    const initialLefts = await measureLefts()
    expect(initialLefts.old.every((v) => v !== null)).toBe(true)
    expect(initialLefts.new.every((v) => v !== null)).toBe(true)

    // Scrolling sideways over the new side moves both scrollbars together and shifts every line uniformly.
    const scrolled = (side: 'old' | 'new') => page.getByTestId(`diff-scroll-${side}`).evaluate((element) => element.scrollLeft)
    await newVeryLong.hover()
    await page.mouse.wheel(200, 0)
    await expect.poll(() => scrolled('new')).toBeGreaterThan(0)
    const afterWheelNew = await scrolled('new')
    expect(Math.abs((await scrolled('old')) - afterWheelNew)).toBeLessThanOrEqual(1)

    const afterWheelLefts = await measureLefts()
    for (const side of ['old', 'new'] as const) {
      for (let i = 0; i < initialLefts[side].length; i++) {
        const shift = initialLefts[side][i]! - afterWheelLefts[side][i]!
        expect(Math.abs(shift - afterWheelNew)).toBeLessThanOrEqual(1.5)
      }
    }

    // Scrolling the old scrollbar programmatically updates the new scrollbar and both sides' line positions.
    await page.getByTestId('diff-scroll-old').evaluate((element) => {
      element.scrollLeft = 80
    })
    await expect.poll(async () => Math.abs((await scrolled('new')) - 80)).toBeLessThanOrEqual(1)

    const afterOldBarLefts = await measureLefts()
    for (const side of ['old', 'new'] as const) {
      for (let i = 0; i < initialLefts[side].length; i++) {
        const shift = initialLefts[side][i]! - afterOldBarLefts[side][i]!
        expect(Math.abs(shift - 80)).toBeLessThanOrEqual(1.5)
      }
    }
  })

  test('ignores whitespace and wraps long lines when asked', async () => {
    const long = `${'word '.repeat(80)}end`
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', `one\ntwo\n${long}\n`)
      f.commit('First')
    })
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'a.txt', `one\n    two  \n${long} more\n`)
    await unstagedFile(page, 'a.txt').click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()
    const changed = () => diff.locator('[data-line-type="insert"]').count()
    await expect.poll(changed).toBe(2)

    // With whitespace ignored, only the line whose words changed is left.
    const whitespace = page.getByRole('button', { name: 'Ignore whitespace' })
    await whitespace.click()
    await expect.poll(() => whitespace.getAttribute('aria-pressed')).toBe('true')
    await expect.poll(changed).toBe(1)

    // Unwrapped, the long line runs off to the side; wrapped, it fits the view and takes more than one line.
    const line = diff.locator('[data-line-type="insert"]').first()
    const fits = () => diff.evaluate((element) => element.scrollWidth <= element.clientWidth)
    expect(await fits()).toBe(false)
    await page.getByRole('button', { name: 'Word wrap' }).click()
    await expect.poll(fits).toBe(true)
    expect((await line.boundingBox())?.height ?? 0).toBeGreaterThan(20)
  })

  test('navigates between changes with toolbar arrows and shows clickable markers beside the scrollbar', async () => {
    const baseLines = Array.from({ length: 160 }, (_, i) => `const line${i + 1} = ${i + 1}`)
    const nextLines = [...baseLines]
    // Change 1 near top (modified), Change 2 in middle (addition), Change 3 near bottom (deletion + modification).
    nextLines[9] = 'const line10 = 100 // modified'
    nextLines.splice(80, 0, 'const insertedA = true', 'const insertedB = true')
    nextLines.splice(145, 2, 'const replacedEnd = 999')

    const fixture = await createFixture(async (f) => {
      await f.write('long.ts', baseLines.join('\n') + '\n')
      f.commit('Base')
    })
    const { page, screenshot } = await open(fixture)
    await changeOnDisk(page, fixture, 'long.ts', nextLines.join('\n') + '\n')
    await unstagedFile(page, 'long.ts').click()

    const diff = page.getByTestId('diff-view')
    await diff.waitFor()
    await page.getByRole('radio', { name: 'Inline view' }).click()
    await expect.poll(() => diff.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)

    // Scrollbar overview rail renders both delete (red) and insert (green) markers.
    const rail = page.getByTestId('diff-markers')
    await rail.waitFor()
    await expect.poll(() => rail.locator('[data-marker-type="delete"]').count()).toBeGreaterThanOrEqual(2)
    await expect.poll(() => rail.locator('[data-marker-type="insert"]').count()).toBeGreaterThanOrEqual(3)

    const prevBtn = page.getByTestId('diff-prev-change')
    const nextBtn = page.getByTestId('diff-next-change')
    expect(await prevBtn.isDisabled()).toBe(false)
    expect(await nextBtn.isDisabled()).toBe(false)

    const activeText = () => diff.locator('[data-active-change="true"]').allInnerTexts().then((rows) => rows.join('\n'))

    // Clicking Next steps down through all three changes and wraps back to the first.
    await nextBtn.click()
    await expect.poll(activeText).toContain('line10 = 100')
    const top1 = await diff.evaluate((el) => el.scrollTop)

    await nextBtn.click()
    await expect.poll(activeText).toContain('insertedA')
    const top2 = await diff.evaluate((el) => el.scrollTop)
    expect(top2).toBeGreaterThan(top1)
    await screenshot('diff-navigation-markers')

    await nextBtn.click()
    await expect.poll(activeText).toContain('replacedEnd')
    const top3 = await diff.evaluate((el) => el.scrollTop)
    expect(top3).toBeGreaterThan(top2)

    // Wrapping past the last change returns to the first change.
    await nextBtn.click()
    await expect.poll(activeText).toContain('line10 = 100')

    // Stepping Previous wraps back to the last change, then steps up to the middle change.
    await prevBtn.click()
    await expect.poll(activeText).toContain('replacedEnd')
    await prevBtn.click()
    await expect.poll(activeText).toContain('insertedA')

    // Clicking the last marker on the overview rail jumps straight to the bottom change.
    const lastMarker = rail.locator('[data-marker-type="insert"]').last()
    const box = await lastMarker.boundingBox()
    if (!box) throw new Error('expected last marker bounding box')
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await expect.poll(activeText).toContain('replacedEnd')
  })
})

describe('acting on commits and branches', () => {
  test("offers a commit menu with compare, tags, reset and a worktree from a commit", async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await f.write('b.txt', 'two\n')
      f.commit('Second', '2026-11-02T10:00:00Z')
    })
    const { page } = await open(fixture)
    const first = fixture.git(['rev-parse', 'main~1']).trim()
    const menu = async (label: string) => {
      await row(page, first).click({ button: 'right' })
      await page.getByRole('menuitem', { name: label, exact: true }).click()
    }

    // The working directory since the first commit: the second commit's file and an edit not committed yet.
    await fixture.write('a.txt', 'one\nmore\n')
    await menu('Compare commit against working directory')
    expect(await page.getByTestId('diff-title').innerText()).toContain('compared with the working directory')
    await page.getByTestId('diff-file-list').locator('[data-file="b.txt"]').waitFor()
    await page.getByTestId('diff-file-list').locator('[data-file="a.txt"]').waitFor()
    await page.keyboard.press('Escape')
    await fixture.write('a.txt', 'one\n')

    // A lightweight tag has no message to give; an annotated one must have one.
    await menu('Create tag here…')
    let dialog = page.getByRole('dialog')
    expect(await dialog.getByLabel('Message').count()).toBe(0)
    await dialog.getByLabel('Tag name').fill('light')
    await dialog.getByRole('button', { name: 'Create tag' }).click()
    await waitFor(() => fixture.git(['tag', '--list']), (tags) => tags.includes('light'), 'the lightweight tag')
    expect(fixture.git(['cat-file', '-t', 'light']).trim()).toBe('commit')
    await menu('Create annotated tag here…')
    dialog = page.getByRole('dialog')
    await dialog.getByLabel('Tag name').fill('heavy')
    await dialog.getByLabel('Message').fill('Release')
    await dialog.getByRole('button', { name: 'Create tag' }).click()
    await waitFor(() => fixture.git(['tag', '--list']), (tags) => tags.includes('heavy'), 'the annotated tag')
    expect(fixture.git(['cat-file', '-t', 'heavy']).trim()).toBe('tag')
    expect(fixture.git(['rev-parse', 'heavy^{commit}']).trim()).toBe(first)

    // A worktree on a new branch made at the commit.
    const folder = fixture.path('commit-worktree')
    await menu('Create worktree from this commit…')
    dialog = page.getByRole('dialog')
    await dialog.getByRole('textbox', { name: 'Folder' }).fill(folder)
    await dialog.getByLabel('New branch name').fill('from-first')
    await dialog.getByRole('button', { name: 'Create worktree' }).click()
    await waitFor(() => fixture.git(['worktree', 'list']), (list) => list.includes('[from-first]'), 'the worktree')
    expect(fixture.git(['rev-parse', 'from-first']).trim()).toBe(first)
    fixture.git(['worktree', 'remove', '--force', folder])

    // Reset from the submenu, soft: the second commit's file stays, staged.
    await row(page, first).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Reset main to this commit' }).hover()
    await page.getByRole('menuitem', { name: /^Soft/ }).click()
    await waitFor(() => fixture.git(['rev-parse', 'main']).trim(), (sha) => sha === first, 'the reset')
    expect(fixture.git(['status', '--porcelain']).trim()).toBe('A  b.txt')
  })

  test('reverts a commit from its menu and cherry-picks one onto the branch', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await f.write('b.txt', 'two\n')
      f.commit('Second', '2026-11-02T10:00:00Z')
      await f.git(['checkout', '-q', '-b', 'side'])
      await f.write('c.txt', 'three\n')
      f.commit('Third', '2026-11-03T10:00:00Z')
      await f.git(['checkout', '-q', 'main'])
    })
    const { page } = await open(fixture)
    const second = fixture.git(['rev-parse', 'main']).trim()

    await row(page, second).click()
    await page.getByTestId('commit-more').click()
    await page.getByRole('menuitem', { name: 'Revert commit' }).click()
    await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (text) => text.startsWith('Revert "Second"'), 'the revert commit')
    expect(await fixture.exists('b.txt')).toBe(false)
    await page.keyboard.press('Escape')

    // Bring a commit from another branch.
    const third = fixture.git(['rev-parse', 'side']).trim()
    await row(page, third).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Cherry-pick commit' }).click()
    await waitFor(() => fixture.git(['log', '--format=%s', '-1']).trim(), (text) => text === 'Third', 'the cherry-picked commit')
    expect(await fixture.read('c.txt')).toBe('three\n')
    // The other branch is untouched.
    expect(fixture.git(['rev-parse', 'side']).trim()).toBe(third)
  })

  test('checks out a commit, then returns to the branch', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await f.write('b.txt', 'two\n')
      f.commit('Second', '2026-11-02T10:00:00Z')
    })
    const { page } = await open(fixture)
    const first = fixture.git(['rev-parse', 'HEAD~1']).trim()

    await row(page, first).click()
    await page.getByTestId('checkout-commit').click()
    await waitFor(() => fixture.git(['rev-parse', 'HEAD']).trim(), (sha) => sha === first, 'the checkout')
    expect(fixture.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('HEAD')
    // The toolbar says HEAD is detached, in view with the panel closed and nothing to commit.
    await page.keyboard.press('Escape')
    await page.getByTestId('commit-title').waitFor({ state: 'detached' })
    await expect.poll(() => page.getByTestId('detached-head').innerText()).toContain('Detached HEAD')
    // The graph lists the detached commit under a HEAD label.
    await expect.poll(() => row(page, first).innerText()).toContain('HEAD')

    await page.locator('[data-branch="main"]').dblclick()
    await waitFor(() => fixture.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim(), (name) => name === 'main', 'the return to main')
    // Back on a branch, the warning goes.
    await page.getByTestId('detached-head').waitFor({ state: 'detached' })
  })

  test('renames a branch and deletes another', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First')
      await f.git(['branch', 'old-name'])
      await f.git(['branch', 'spare'])
    })
    const { page } = await open(fixture)

    await page.locator('[data-branch="old-name"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Rename branch…' }).click()
    const rename = page.getByRole('dialog')
    await rename.getByLabel('New name').fill('new-name')
    await rename.getByRole('button', { name: 'Rename branch' }).click()
    await page.locator('[data-branch="new-name"]').waitFor()
    expect(fixture.git(['branch', '--list']).trim()).toMatch(/new-name/)

    await page.locator('[data-branch="spare"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Delete branch…' }).click()
    const remove = page.getByRole('dialog')
    await remove.getByRole('button', { name: 'Delete branch' }).click()
    await expect.poll(() => page.locator('[data-branch="spare"]').count()).toBe(0)
    expect(fixture.git(['branch', '--list'])).not.toContain('spare')
  })

  test('creates a branch at an older commit without checking it out', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await f.write('b.txt', 'two\n')
      f.commit('Second', '2026-11-02T10:00:00Z')
    })
    const { page } = await open(fixture)
    const first = fixture.git(['rev-parse', 'HEAD~1']).trim()

    await row(page, first).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Create branch here…' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Name').fill('historic')
    await dialog.getByLabel('Check out the new branch').uncheck()
    await dialog.getByRole('button', { name: 'Create branch' }).click()

    await page.locator('[data-branch="historic"]').waitFor()
    expect(fixture.git(['rev-parse', 'historic']).trim()).toBe(first)
    expect(fixture.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main')
  })
})
