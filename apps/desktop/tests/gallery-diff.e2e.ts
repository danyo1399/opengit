import { expect, test } from 'vitest'
import type { Locator, Page } from 'playwright-core'
import type { DiffLine, FileDiff } from '@opengit/core'
import { buildModel, segments, visibleRange, type Mark } from '../src/renderer/src/components/diff/diffModel'
import { launchApp } from './harness'

const token = (offset: number, length: number, color?: string) => ({ offset, length, color })
const removed = (start: number, end: number): Mark => ({ start, end, mark: 'del' })
/** Spans as [text, mark, colour], with '' for none. */
const brief = (text: string, tokens?: ReturnType<typeof token>[], marks?: Mark[]) =>
  segments(text, tokens, marks).map((part) => [part.text, part.mark ?? '', part.color ?? ''])

test('diff model: spans, rows and the rendered window', () => {
  // A changed word that begins inside a syntax token splits the token.
  expect(brief('abc def', [token(0, 4, '#a'), token(4, 3, '#b')], [removed(1, 3)])).toEqual([
    ['a', '', '#a'],
    ['bc', 'del', '#a'],
    [' ', '', '#a'],
    ['def', '', '#b'],
  ])
  // A changed range that spans several tokens marks each of them.
  expect(brief('one two', [token(0, 3, '#a'), token(3, 1, '#c'), token(4, 3, '#b')], [removed(0, 7)])).toEqual([
    ['one', 'del', '#a'],
    [' ', 'del', '#c'],
    ['two', 'del', '#b'],
  ])
  // Tokens of one colour next to each other are a single span, and text without either is plain.
  expect(segments('a b c', [token(0, 1), token(1, 1), token(2, 1), token(3, 1), token(4, 1)], undefined)).toEqual([
    { text: 'a b c', color: undefined, style: undefined, mark: undefined },
  ])
  expect(segments('', undefined, undefined)).toEqual([])
  expect(segments('x', [token(0, 0), token(0, 1)], undefined).map((part) => part.text).join('')).toBe('x')

  const line = (type: DiffLine['type'], text: string, oldNumber: number | null, newNumber: number | null): DiffLine => ({
    type,
    text,
    oldLineNumber: oldNumber,
    newLineNumber: newNumber,
    noNewline: false,
  })
  const file: FileDiff = {
    path: 'a.ts',
    oldPath: 'a.ts',
    status: 'modified',
    binary: false,
    additions: 2,
    deletions: 1,
    isImage: false,
    truncated: false,
    hunks: [
      {
        oldStart: 1,
        oldLines: 4,
        newStart: 1,
        newLines: 5,
        lines: [
          line('context', 'one', 1, 1),
          line('context', 'two', 2, 2),
          line('delete', 'three', 3, null),
          line('insert', 'three!', null, 3),
          line('insert', 'extra', null, 4),
          line('context', 'four', 4, 5),
        ],
      },
      {
        oldStart: 40,
        oldLines: 2,
        newStart: 41,
        newLines: 2,
        lines: [line('context', 'late', 40, 41), line('delete', 'x', 41, null)],
      },
    ],
  }
  // Split pairs the deletion with its addition and leaves the other addition on its own; inline keeps them apart.
  const split = buildModel(file, 'split')
  expect(split.hunks.map((hunk) => hunk.rows.map((row) => [row.old, row.new, row.compare]))).toEqual([
    [
      [0, 0, null],
      [1, 1, null],
      [2, 3, [2, 3]],
      [-1, 4, null],
      [5, 5, null],
    ],
    [
      [0, 0, null],
      [1, -1, null],
    ],
  ])
  expect(buildModel(file, 'inline').hunks[0].rows.map((row) => [row.old, row.new, row.compare])).toEqual([
    [0, 0, null],
    [1, 1, null],
    [2, -1, [2, 3]],
    [-1, 3, [2, 3]],
    [-1, 4, null],
    [5, 5, null],
  ])
  // Two bars of 24px and seven rows of 20px; the columns fit the longest line of each side.
  expect([...split.tops]).toEqual([0, 24, 44, 64, 84, 104, 124, 148, 168])
  expect(split.height).toBe(188)
  expect(split.columns).toEqual({ digits: 2, old: 5, new: 6 })
  // At the top the window runs to eight rows below a viewport of five; far down it keeps only the last rows.
  expect(visibleRange(split, 0, 100)).toEqual({ first: 0, last: 8 })
  expect(visibleRange(split, 188, 100)).toEqual({ first: 1, last: 8 })
  expect(visibleRange(split, 0, 0)).toEqual({ first: 0, last: -1 })
})

/** For each line, the text of the words in it that the word diff marks as changed. */
function changedWords(view: Locator, kind: 'add' | 'del'): Promise<string[]> {
  return view
    .locator(`[data-line-type] .og-diff__word--${kind}`)
    .evaluateAll((spans) => {
      const lines = new Map<Element, string>()
      for (const span of spans) {
        const line = span.parentElement
        if (line) lines.set(line, (lines.get(line) ?? '') + (span.textContent ?? ''))
      }
      return [...lines.values()]
    })
}

/** Waits until the highlighter has coloured the lines on screen and its hunk by hunk pass has settled. */
async function waitForHighlight(page: Page): Promise<void> {
  await page.getByTestId('diff-view').first().locator('[data-line-type] span[style]').first().waitFor()
  await page.waitForTimeout(500)
}

/**
 * Drives the diff gallery: checks that lines are rendered with their types,
 * that word diffs and syntax colours show up, that hunks and lines can be
 * picked, and saves screenshots in both themes.
 */
test('diff view gallery', async () => {
  const app = await launchApp({ gallery: 'diff' })
  const { page } = app
  try {
    const gallery = page.getByTestId('gallery-ready')
    await gallery.waitFor()
    // The shell around the gallery reports that no repository is open; its toast would cover the screenshots.
    while (await page.getByRole('button', { name: 'Dismiss' }).count()) {
      await page.getByRole('button', { name: 'Dismiss' }).first().click()
    }
    await waitForHighlight(page)

    const split = page.getByTestId('diff-view').first()
    const status = page.getByTestId('gallery-action')

    // The first hunk pairs its changed lines; an addition without a deletion has one cell.
    const types = await split.locator('[data-line-type]').evaluateAll((cells) => cells.map((cell) => cell.getAttribute('data-line-type')))
    expect(types.slice(0, 16)).toEqual([
      'context',
      'context',
      'context',
      'context',
      'context',
      'context',
      'delete',
      'insert',
      'insert',
      'insert',
      'context',
      'context',
      'context',
      'context',
      'context',
      'context',
    ])
    // Only the lines around the viewport are in the DOM, not the whole file.
    expect(types.length).toBeGreaterThan(40)
    expect(types.length).toBeLessThan(160)

    // Line numbers sit in hidden gutters; the text is in the cells next to them.
    const gutters = split.locator('.og-diff__num')
    expect(await gutters.evaluateAll((cells) => cells.every((cell) => cell.getAttribute('aria-hidden') === 'true'))).toBe(true)
    expect(await gutters.nth(6).innerText()).toBe('9')
    const firstDelete = split.locator('[data-line-type="delete"]').first()
    expect(await firstDelete.innerText()).toBe('const MIN_REFRESH_DELAY_MS = 500')
    expect(await firstDelete.getAttribute('data-side')).toBe('old')
    expect(await split.locator('[data-line-type="insert"]').first().innerText()).toBe('const MIN_REFRESH_DELAY_MS = 250')

    // Hunk bars show their range and section, and offer a button.
    const bars = split.locator('.og-diff__hunk')
    expect(await bars.first().locator('.og-diff__hunk-text').innerText()).toBe("@@ -6,7 +6,9 @@ const log = createLogger('tokenStore')")
    expect(await bars.first().getByTestId('hunk-action').getAttribute('aria-label')).toBe('Stage hunk 1')

    // Word diffs mark just the tokens that changed; everything around them stays plain.
    expect((await changedWords(split, 'del')).slice(0, 4)).toEqual(['500', 'isExpired', 'isExpired', 'expiresAt'])
    expect((await changedWords(split, 'add')).slice(0, 4)).toEqual(['250', 'hasExpired', 'hasExpired', 'latestUse'])
    expect(await firstDelete.locator('.og-diff__word--del').innerText()).toBe('500')
    expect(await split.locator('[data-line-type="context"] .og-diff__word--del').count()).toBe(0)

    // The highlighter colours the code: a keyword and an identifier next to it get colours of their own.
    const colourOf = (word: string) =>
      split
        .locator('[data-line-type] span[style]')
        .evaluateAll((spans, text) => spans.filter((span) => span.textContent === text).map((span) => span.getAttribute('style')), word)
    const keyword = await colourOf('const')
    const identifier = await colourOf('DEFAULT_LEEWAY_SECONDS')
    expect(keyword.length).toBeGreaterThan(4)
    expect(new Set(keyword).size).toBe(1)
    expect(identifier[0]).not.toBe(keyword[0])

    // Hunk actions: the bar shows its button when hovered.
    await bars.nth(2).hover()
    await bars.nth(2).getByTestId('hunk-action').click()
    expect(await status.innerText()).toBe('Stage hunk 3 of tokenStore.ts')

    // Picking a line offers a second button with exactly that line; picking it again unpicks it.
    const firstBar = bars.first()
    await firstDelete.click()
    expect(await firstBar.getByTestId('hunk-lines-action').innerText()).toBe('Stage 1 line')
    expect(await firstDelete.evaluate((cell) => cell.classList.contains('og-diff__cell--picked'))).toBe(true)
    await firstBar.getByTestId('hunk-lines-action').click()
    expect(await status.innerText()).toBe('Stage 1 line of tokenStore.ts: hunk 1, lines 3')
    await firstDelete.click()
    expect(await firstBar.getByTestId('hunk-lines-action').count()).toBe(0)
    // Each side of a modified row is picked separately: the new gutter takes the insertion, not the deletion.
    const newGutter = split.locator('.og-diff__num[data-side="new"]').nth(3)
    expect(await newGutter.innerText()).toBe('9')
    await newGutter.click()
    await firstBar.getByTestId('hunk-lines-action').click()
    expect(await status.innerText()).toBe('Stage 1 line of tokenStore.ts: hunk 1, lines 4')
    await newGutter.click()
    expect(await firstBar.getByTestId('hunk-lines-action').count()).toBe(0)

    // Dragging from a deletion over the rows below picks their lines, on both sides of the rows in between.
    const from = await firstDelete.boundingBox()
    const to = await split.locator('[data-line-type="insert"]').nth(2).boundingBox()
    if (!from || !to) throw new Error('the lines to drag over are not rendered')
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 6 })
    await page.mouse.up()
    expect(await firstBar.getByTestId('hunk-lines-action').innerText()).toBe('Stage 3 lines')
    expect(await split.locator('.og-diff__cell--picked').count()).toBe(6)

    // Shift-click extends the range from the line picked last, across the rows in between.
    const definition = split.locator('[data-line-type="delete"]', { hasText: 'private isExpired(token: Token): boolean {' })
    const comparison = split.locator('[data-line-type="insert"]', { hasText: 'return this.clock.now() >= latestUse * 1000' })
    const first = await definition.boundingBox()
    const second = await comparison.boundingBox()
    if (!first || !second) throw new Error('the lines to compare are not rendered')
    // Pressed at their visible start: the cells are wider than the viewport and must not be scrolled into view.
    await page.mouse.click(first.x + 40, first.y + first.height / 2)
    await page.keyboard.down('Shift')
    await page.mouse.click(second.x + 80, second.y + second.height / 2)
    await page.keyboard.up('Shift')
    await bars.nth(2).getByTestId('hunk-lines-action').click()
    expect(await status.innerText()).toBe('Stage 4 lines of tokenStore.ts: hunk 3, lines 10, 11, 14, 15')
    // Each side is half the view however long its lines, so the view never scrolls sideways and the
    // actions of a hunk sit at its right edge.
    expect(await split.evaluate((element) => [element.scrollLeft, element.scrollWidth > element.clientWidth])).toEqual([0, false])
    const action = await bars.nth(2).getByTestId('hunk-action').boundingBox()
    const viewport = await split.boundingBox()
    if (!action || !viewport) throw new Error('the hunk actions are not rendered')
    expect(action.x + action.width).toBeLessThanOrEqual(viewport.x + viewport.width)
    console.log(await app.screenshot('diff-gallery'))

    // Scrolling one side sideways moves its text only: the headings of the hunks and the other side stay put.
    await split.getByTestId('diff-scroll-new').evaluate((element) => {
      element.scrollLeft = 400
    })
    await page.waitForTimeout(200)
    const indent = (side: 'old' | 'new') =>
      split.locator(`.og-diff__code[data-side="${side}"]`).first().evaluate((element) => getComputedStyle(element).textIndent)
    expect(await indent('new')).not.toBe('0px')
    expect(await indent('old')).toBe('0px')
    const heading = await bars.first().locator('.og-diff__hunk-text').evaluate((element) => Math.round(element.getBoundingClientRect().left))
    expect(heading).toBeLessThan(40)
    console.log(await app.screenshot('diff-gallery-scrolled'))
    await split.getByTestId('diff-scroll-new').evaluate((element) => {
      element.scrollLeft = 0
    })

    // Scrolling to the end renders the last lines, with the note about the missing newline.
    await split.evaluate((element) => {
      element.scrollTop = element.scrollHeight
    })
    await split.locator('.og-diff__eof').waitFor()
    expect(await split.locator('.og-diff__eof').allInnerTexts()).toEqual(['No newline at end of file'])
    expect(await split.locator('[data-line-type="insert"]').last().innerText()).toMatch(/^\}[\s\S]*No newline at end of file$/)
    console.log(await app.screenshot('diff-gallery-end'))

    // The inline and the binary example share the second screen of the gallery.
    await gallery.evaluate((element) => {
      element.scrollTop = element.clientHeight
    })
    await page.waitForTimeout(300)
    const views = page.getByTestId('diff-view')
    const inline = views.nth(1)
    expect(await inline.locator('[data-line-type]').first().getAttribute('data-line-type')).toBe('context')
    expect(await inline.locator('[data-line-type]').evaluateAll((cells) => cells.length)).toBeLessThan(40)
    expect(await inline.locator('.og-diff__hunk-text').first().innerText()).toBe('@@ -1,24 +1,33 @@')
    expect(await inline.locator('.og-diff__hunk').first().getByTestId('hunk-action').getAttribute('aria-label')).toBe(
      'Discard hunk 1',
    )
    expect(await views.nth(2).innerText()).toContain('Binary file not shown')
    console.log(await app.screenshot('diff-gallery-inline'))

    await gallery.evaluate((element) => {
      element.scrollTop = element.clientHeight * 2
    })
    await views.nth(3).locator('img').first().waitFor()
    expect(await views.nth(3).locator('img').count()).toBe(2)
    expect(await views.nth(3).innerText()).toContain('360 × 220')
    console.log(await app.screenshot('diff-gallery-states'))

    // A diff of thousands of lines only keeps the lines around the viewport in the DOM.
    await gallery.evaluate((element) => {
      element.scrollTop = element.clientHeight * 3
    })
    await page.waitForTimeout(300)
    const long = views.nth(7)
    await long.evaluate((element) => {
      element.scrollTop = (element.scrollHeight - element.clientHeight) / 2
    })
    await page.waitForTimeout(300)
    expect(await long.locator('[data-line-type]').count()).toBeLessThan(120)
    const numbers = await long
      .locator('.og-diff__num')
      .evaluateAll((cells) => cells.map((cell) => Number(cell.textContent)).filter((number) => number > 0))
    expect(Math.min(...numbers)).toBeGreaterThan(8000)
    expect(Math.max(...numbers)).toBeLessThan(10000)
    expect(await long.locator('.og-diff__notice').innerText()).toContain('too large')
    console.log(await app.screenshot('diff-gallery-long'))

    // Another file opens at its first hunk, without the lines picked in the one before.
    await long.locator('[data-line-type="insert"]').first().click()
    await long.getByTestId('hunk-lines-action').waitFor()
    await page.getByTestId('gallery-switch-file').click()
    expect(await long.locator('.og-diff__cell--picked').count()).toBe(0)
    expect(await long.getByTestId('hunk-lines-action').count()).toBe(0)
    expect(await long.evaluate((element) => element.scrollTop)).toBe(0)
    expect(await long.locator('[data-line-type="insert"]').first().innerText()).toContain('status: 404')

    // Scrolling the long diff stays cheap: forty frames of it, one after the other.
    const frames = await long.evaluate(async (element) => {
      const started = performance.now()
      for (let i = 0; i < 40; i++) {
        element.scrollTop += 320
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      }
      return performance.now() - started
    })
    process.stdout.write(`forty scroll frames of the long diff took ${frames.toFixed(0)}ms\n`)

    // The same views in the light theme. The gallery hands the theme on to the highlighter,
    // so the tokens are coloured again rather than keeping the colours of the dark theme.
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light'
      const gallery = document.querySelector<HTMLElement>('[data-testid="gallery-ready"]')
      const split = document.querySelector<HTMLElement>('[data-testid="diff-view"]')
      if (gallery) gallery.scrollTop = 0
      if (split) split.scrollTop = 0
    })
    await expect.poll(async () => (await colourOf('const'))[0]).not.toBe(keyword[0])
    await page.waitForTimeout(300)
    console.log(await app.screenshot('diff-gallery-light'))
    await gallery.evaluate((element) => {
      element.scrollTop = element.clientHeight
    })
    await page.waitForTimeout(300)
    console.log(await app.screenshot('diff-gallery-light-inline'))
    await gallery.evaluate((element) => {
      element.scrollTop = element.clientHeight * 2
    })
    await page.waitForTimeout(300)
    console.log(await app.screenshot('diff-gallery-light-states'))
  } finally {
    await app.close()
  }
})
