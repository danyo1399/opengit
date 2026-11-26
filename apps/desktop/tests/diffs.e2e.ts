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

    // The addition is picked by a click and taken out of the index on its own.
    await added(page, 'new B').click()
    const action = diff.getByTestId('hunk-lines-action')
    await expect.poll(() => action.innerText()).toBe('Unstage 1 line')
    await action.click()
    await waitFor(() => inTheIndex(), (text) => !text.includes('new B') && text.includes('new A'), 'the picked line to leave the index')

    // The other side of the modified line: taking the replacement out leaves its deletion staged, so the
    // eleventh line is gone from the index and nothing stands in its place.
    await added(page, 'new A').click()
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

    // A line is picked. Then the repository is read again for a reason of its own: a file appears elsewhere in it.
    await added(page, 'new B').click()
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
    await page.getByRole('radio', { name: 'Discard' }).click()
    const action = diff.getByTestId('hunk-lines-action')

    // The replacement is thrown away; the deletion of the eleventh line and the line after it stay.
    await added(page, 'new A').click()
    await expect.poll(() => action.innerText()).toBe('Discard 1 line')
    await action.click()
    await waitFor(() => fixture.read('big.txt'), (text) => !text.includes('new A') && text.includes('new B'), 'the picked line to be thrown away')
    expect(fixture.git(['diff'])).toContain('-line 11')
    expect(fixture.git(['diff'])).toContain('+new B')

    // Then the other line, picked afresh in the diff as it is now.
    await added(page, 'new B').click()
    await expect.poll(() => action.innerText()).toBe('Discard 1 line')
    await action.click()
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

    // The remaining hunk is discarded from the working tree, which keeps the staged one.
    await page.getByRole('radio', { name: 'Discard' }).click()
    await page.getByTestId('hunk-action').first().click()
    await waitFor(() => fixture.read('big.txt'), (text) => text.includes('line 25') && text.includes('2 changed'), 'the second change to be thrown away')
    expect(fixture.git(['diff', '--cached'])).toContain('2 changed')
    expect(fixture.git(['diff']).trim()).toBe('')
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
    expect(await page.getByTestId('diff-title').innerText()).toContain('new.txt')

    // Picking the first line and staging it adds a file holding only that line.
    await diff.locator('[data-line-type="insert"]', { hasText: 'first' }).click()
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

  test('scrolls each side of the split view sideways on its own', async () => {
    const long = `${'word '.repeat(120)}end`
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', `one\n${long}\n`)
      f.commit('First')
    })
    const { page } = await open(fixture)
    await changeOnDisk(page, fixture, 'a.txt', `one\n${long} more\n`)
    await unstagedFile(page, 'a.txt').click()
    const diff = page.getByTestId('diff-view')
    await diff.waitFor()
    await page.getByRole('radio', { name: 'Split view' }).click()
    const newLine = diff.locator('.og-diff__code[data-side="new"]', { hasText: 'more' })
    await newLine.waitFor()

    // However long the lines, both sides are in view, and the view itself does not scroll sideways.
    const view = await diff.boundingBox()
    const right = await newLine.boundingBox()
    expect(right && view && right.x + right.width).toBeLessThanOrEqual((view?.x ?? 0) + (view?.width ?? 0))
    expect(await diff.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)

    // Scrolling sideways over the new side moves the new side only.
    const scrolled = (side: 'old' | 'new') => page.getByTestId(`diff-scroll-${side}`).evaluate((element) => element.scrollLeft)
    await newLine.hover()
    await page.mouse.wheel(400, 0)
    await expect.poll(() => scrolled('new')).toBeGreaterThan(0)
    expect(await scrolled('old')).toBe(0)
    expect(await newLine.evaluate((element) => getComputedStyle(element).textIndent)).not.toBe('0px')
    expect(await diff.locator('.og-diff__code[data-side="old"]', { hasText: 'word' }).first().evaluate((element) => getComputedStyle(element).textIndent)).toBe('0px')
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
    const folder = fixture.path('../commit-worktree')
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

    await page.locator('[data-branch="main"]').click()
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
