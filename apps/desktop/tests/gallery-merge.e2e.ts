import { expect, test } from 'vitest'
import type { Locator, Page } from 'playwright-core'
import { launchApp, waitFor, type LaunchedApp } from './harness'

/** Blocks of the gallery's text fixture, and what each choice makes of them. */
const FIRST_BLOCK = `<<<<<<< main
  if (conflicts > 0) {
    throw new ConflictError(path, conflicts)
||||||| merged common ancestors
  if (conflicts > 0) {
    throw new Error(path + ' still has conflicts: ' + conflicts)
=======
  if (conflicts !== 0) {
    throw new Error('Unresolved conflicts in ' + path)
>>>>>>> feature/merge-tool
`
const SECOND_BLOCK = `<<<<<<< main
  log.debug('resolved', path)
=======
  stats.increment('files.resolved')
  stats.record(path)
>>>>>>> feature/merge-tool
`
const THIRD_BLOCK = `<<<<<<< main
  return side === 'ours' ? 'Current change' : 'Incoming change'
=======
  return side === 'ours' ? 'HEAD' : 'Merged'
>>>>>>> feature/merge-tool
`
const TAKEN_OURS = '  if (conflicts > 0) {\n    throw new ConflictError(path, conflicts)\n'
const TAKEN_THEIRS = "  stats.increment('files.resolved')\n  stats.record(path)\n"
const TAKEN_BOTH = "  return side === 'ours' ? 'Current change' : 'Incoming change'\n  return side === 'ours' ? 'HEAD' : 'Merged'\n"

/** React applies a click before Playwright's click returns, but polls keep the tests honest. */
const textIs = (locator: Locator, text: string) => waitFor(() => locator.textContent(), (value) => value === text, text)
const countIs = (locator: Locator, count: number) => waitFor(() => locator.count(), (value) => value === count, `${count} elements`)
const valueIs = (locator: Locator, text: string) => waitFor(() => locator.inputValue(), (value) => value === text, 'the output text')

const bar = (page: Page, action: string, conflict: number) => page.locator(`[data-testid="${action}"][data-conflict="${conflict}"]`)

async function openGallery(run: (app: LaunchedApp, page: Page) => Promise<void>) {
  const app = await launchApp({ gallery: 'merge' })
  try {
    const { page } = app
    await page.getByTestId('gallery-ready').waitFor()
    await textIs(page.getByTestId('merge-counter'), '0 of 3 conflicts resolved')
    // Syntax highlighting starts once the first frame is on screen.
    await page.waitForTimeout(800)
    // Opening no repository at all is an error the app reports over the gallery.
    const dismiss = page.getByRole('button', { name: 'Dismiss' })
    while (await dismiss.count()) await dismiss.first().click()
    await run(app, page)
  } finally {
    await app.close()
  }
}

test('merge tool gallery', async () => {
  await openGallery(async (app, page) => {
    const output = page.getByTestId('merge-output')
    const save = page.getByTestId('merge-save')
    const original = await output.inputValue()
    expect(original.match(/^<{7} /gm)?.length).toBe(3)
    await countIs(page.getByTestId('take-ours'), 3)
    await countIs(page.getByTestId('take-base'), 1)
    await countIs(page.getByTestId('merge-chip'), 3)
    await page.getByText('Current: main').first().waitFor()
    await page.getByText('Incoming: feature/merge-tool').first().waitFor()
    expect(await save.isDisabled()).toBe(true)

    // Raw git markers stay out of the visible code layer; styled dividers take their place.
    const visibleCode = await page.locator('.og-merge-editor__code').innerText()
    expect(visibleCode).not.toContain('<<<<<<<')
    expect(visibleCode).not.toContain('|||||||')
    expect(visibleCode).not.toContain('=======')
    expect(visibleCode).not.toContain('>>>>>>>')
    await countIs(page.locator('.og-merge-editor__divider--theirs'), 3)
    await countIs(page.locator('.og-merge-editor__divider--end'), 3)
    await countIs(page.locator('.og-merge-editor__divider--base'), 1)
    console.log(await app.screenshot('merge-gallery'))

    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light'
    })
    await page.waitForTimeout(600)
    console.log(await app.screenshot('merge-gallery-light'))
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark'
    })
    await page.waitForTimeout(600)

    // Take ours resolves the first conflict and the counter follows.
    await bar(page, 'take-ours', 0).click()
    await textIs(page.getByTestId('merge-counter'), '1 of 3 conflicts resolved')
    await valueIs(output, original.replace(FIRST_BLOCK, TAKEN_OURS))
    const chip0 = page.locator('[data-testid="merge-chip"][data-conflict="0"]')
    expect(await chip0.isDisabled()).toBe(false)
    expect(await chip0.getAttribute('class')).toContain('og-merge-chip--resolved')
    await countIs(page.locator('[data-testid="resolved-region"][data-conflict="0"]'), 1)
    expect(await page.locator('[data-testid="resolved-region"][data-conflict="0"]').innerText()).toContain('Conflict 1')
    expect(await page.locator('[data-testid="resolved-region"][data-conflict="0"]').innerText()).toContain('Ours')
    await countIs(page.locator('.og-merge-row--resolved'), 2)
    await countIs(page.getByTestId('take-ours'), 2)

    await bar(page, 'take-theirs', 1).click()
    await textIs(page.getByTestId('merge-counter'), '2 of 3 conflicts resolved')
    await bar(page, 'take-both', 2).click()
    await textIs(page.getByTestId('merge-counter'), '3 of 3 conflicts resolved')
    await valueIs(
      output,
      original.replace(FIRST_BLOCK, TAKEN_OURS).replace(SECOND_BLOCK, TAKEN_THEIRS).replace(THIRD_BLOCK, TAKEN_BOTH),
    )
    expect(await page.getByTestId('take-ours').count()).toBe(0)
    expect(await page.locator('.og-merge-editor__divider').count()).toBe(0)
    await countIs(page.getByTestId('resolved-region'), 3)
    expect(await page.locator('[data-testid="resolved-region"][data-conflict="1"]').innerText()).toContain('Theirs')
    expect(await page.locator('[data-testid="resolved-region"][data-conflict="2"]').innerText()).toContain('Both')
    expect(await save.isDisabled()).toBe(false)
    console.log(await app.screenshot('merge-gallery-resolved'))

    // Clicking a resolved chip jumps to and highlights that region and its side-pane context.
    await chip0.click()
    expect(await chip0.getAttribute('aria-current')).toBe('true')
    await countIs(page.locator('.og-merge-row--resolved-current'), 2)
    expect(await page.locator('[data-testid="merge-ours-pane"] .og-merge-row--active').count()).toBeGreaterThan(0)
    expect(await page.locator('[data-testid="merge-theirs-pane"] .og-merge-row--active').count()).toBeGreaterThan(0)

    await page.getByRole('button', { name: 'Next conflict' }).click()
    expect(await page.locator('[data-testid="merge-chip"][data-conflict="1"]').getAttribute('aria-current')).toBe('true')

    // Only lines near the viewport are drawn.
    expect(await page.locator('.og-merge-editor__code .og-merge-row').count()).toBeLessThan(80)
  })
})

test('merge tool undoes edits and takes lines from the side panes', async () => {
  await openGallery(async (app, page) => {
    const output = page.getByTestId('merge-output')
    const counter = page.getByTestId('merge-counter')
    const undo = page.getByRole('button', { name: 'Undo' })
    const redo = page.getByRole('button', { name: 'Redo' })
    const original = await output.inputValue()
    const resolved = original.replace(FIRST_BLOCK, TAKEN_OURS)
    expect(await undo.isDisabled()).toBe(true)

    // A button-driven edit cannot be undone natively, so the history covers it.
    await bar(page, 'take-ours', 0).click()
    await textIs(counter, '1 of 3 conflicts resolved')
    await page.keyboard.press('ControlOrMeta+z')
    await textIs(counter, '0 of 3 conflicts resolved')
    await valueIs(output, original)
    await page.keyboard.press('ControlOrMeta+Shift+z')
    await textIs(counter, '1 of 3 conflicts resolved')
    await valueIs(output, resolved)

    // So does typing, a burst at a time.
    await output.focus()
    await output.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length))
    await page.keyboard.type('typed')
    await valueIs(output, `${resolved}typed`)
    await page.keyboard.press('ControlOrMeta+z')
    await valueIs(output, resolved)
    await redo.click()
    await valueIs(output, `${resolved}typed`)
    await undo.click()
    await valueIs(output, resolved)
    expect(await redo.isDisabled()).toBe(false)

    // Tab indents and Enter starts a new line, like any editor.
    await output.focus()
    await output.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length))
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    await valueIs(output, `${resolved}\n  `)
    for (let i = 0; i < 3 && (await output.inputValue()) !== resolved; i++) await page.keyboard.press('ControlOrMeta+z')
    await valueIs(output, resolved)

    // Clicking line text in side panes does not insert into output; only explicit checkboxes add lines.
    await page.locator('[data-testid="merge-ours-pane"] [data-line="9"]').click()
    await page.locator('[data-testid="merge-ours-pane"] [data-line="10"] .og-merge-row__text').click()
    await valueIs(output, resolved)
    await textIs(counter, '1 of 3 conflicts resolved')

    const oursRow10 = page.locator('[data-testid="merge-ours-pane"] [data-line="10"]')
    const oursCheck10 = oursRow10.getByTestId('merge-line-check')
    await oursCheck10.click()
    const once = resolved.replace(SECOND_BLOCK, "  log.debug('resolved', path)\n")
    await valueIs(output, once)
    await textIs(counter, '2 of 3 conflicts resolved')
    await textIs(oursCheck10, '1')
    expect(await oursCheck10.getAttribute('aria-checked')).toBe('true')
    expect(await oursRow10.getAttribute('class')).toContain('og-merge-row--picked')
    await textIs(page.getByTestId('merge-ours-picked-count'), '1 added')

    const theirsCheck10 = page.locator('[data-testid="merge-theirs-pane"] [data-line="10"] [data-testid="merge-line-check"]')
    await theirsCheck10.click()
    await valueIs(output, resolved.replace(SECOND_BLOCK, "  log.debug('resolved', path)\n  stats.record(path)\n"))
    await textIs(theirsCheck10, '2')
    expect(await theirsCheck10.getAttribute('aria-checked')).toBe('true')
    await textIs(page.getByTestId('merge-theirs-picked-count'), '1 added')
    console.log(await app.screenshot('merge-gallery-picked'))

    await page.keyboard.press('ControlOrMeta+z')
    await valueIs(output, once)
    await countIs(page.getByTestId('merge-theirs-picked-count'), 0)

    await oursCheck10.click()
    await valueIs(output, resolved)
    await textIs(counter, '1 of 3 conflicts resolved')
    await countIs(page.getByTestId('merge-ours-picked-count'), 0)
  })
})

test('merge tool refuses to save leftover conflict markers', async () => {
  await openGallery(async (app, page) => {
    const output = page.getByTestId('merge-output')
    const counter = page.getByTestId('merge-counter')
    const save = page.getByTestId('merge-save')
    const warning = page.getByText('A conflict marker is left over', { exact: false })
    const original = await output.inputValue()
    expect(await warning.count()).toBe(0)

    // Deleting a start marker by hand leaves an incomplete block behind.
    await output.evaluate((el: HTMLTextAreaElement) => {
      const start = el.value.indexOf('<<<<<<< main')
      el.focus()
      el.setSelectionRange(start, start + '<<<<<<< main\n'.length)
    })
    await page.keyboard.press('Backspace')
    await textIs(counter, '1 of 3 conflicts resolved')
    await warning.first().waitFor()
    await countIs(page.locator('.og-merge-row--stray'), 2)
    expect(await page.locator('.og-merge-row--stray .og-merge-row__text').nth(0).innerText()).toContain('||||||| merged common ancestors')
    expect(await page.locator('.og-merge-row--stray .og-merge-row__text').nth(1).innerText()).toContain('>>>>>>> feature/merge-tool')
    expect(await save.isDisabled()).toBe(true)
    console.log(await app.screenshot('merge-gallery-leftover'))

    // Undo brings the conflict back.
    await page.keyboard.press('ControlOrMeta+z')
    await valueIs(output, original)
    await textIs(counter, '0 of 3 conflicts resolved')
    expect(await warning.count()).toBe(0)

    // Clearing the output by hand resolves everything.
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await valueIs(output, '')
    await textIs(counter, '3 of 3 conflicts resolved')
    expect(await save.isDisabled()).toBe(false)
    await page.keyboard.press('ControlOrMeta+z')
    await valueIs(output, original)
    expect(await save.isDisabled()).toBe(true)
  })
})

test('merge tool scrolls long files to their conflicts', async () => {
  await openGallery(async (app, page) => {
    await page.getByRole('button', { name: 'long', exact: true }).click()
    const output = page.getByTestId('merge-output')
    await textIs(page.getByTestId('merge-counter'), '0 of 3 conflicts resolved')
    await waitFor(async () => (await output.inputValue()).split('\n').length, (length) => length > 1500, 'the long fixture')
    expect(await page.locator('.og-merge-editor__code .og-merge-row').count()).toBeLessThan(80)
    expect(await page.locator('.og-merge-pane--ours .og-merge-row').count()).toBeLessThan(80)

    // Next scrolls all three panes to the following conflict.
    await page.getByRole('button', { name: 'Next conflict' }).click()
    await waitFor(() => page.getByTestId('merge-chip').nth(1).getAttribute('aria-current'), (value) => value === 'true', 'chip 2 current')
    await page.waitForTimeout(900)
    const scrolled = await page.evaluate(() => ({
      output: document.querySelector<HTMLTextAreaElement>('[data-testid="merge-output"]')?.scrollTop ?? 0,
      ours: document.querySelector<HTMLElement>('[data-testid="merge-ours-pane"]')?.scrollTop ?? 0,
      theirs: document.querySelector<HTMLElement>('[data-testid="merge-theirs-pane"]')?.scrollTop ?? 0,
    }))
    expect(scrolled.output).toBeGreaterThan(2000)
    expect(scrolled.ours).toBeGreaterThan(2000)
    expect(scrolled.theirs).toBeGreaterThan(2000)
    console.log(await app.screenshot('merge-gallery-long'))

    // Scrolling one side scrolls the other two with it.
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('[data-testid="merge-ours-pane"]')!.scrollTop = 400
    })
    await page.waitForTimeout(200)
    const synced = await page.evaluate(() => ({
      output: document.querySelector<HTMLTextAreaElement>('[data-testid="merge-output"]')?.scrollTop ?? 0,
      theirs: document.querySelector<HTMLElement>('[data-testid="merge-theirs-pane"]')?.scrollTop ?? 0,
    }))
    expect(Math.abs(synced.output - 400)).toBeLessThan(2)
    expect(Math.abs(synced.theirs - 400)).toBeLessThan(2)

    // The end of the file stays in reach, and its last lines are drawn.
    const bottom = await output.evaluate((el: HTMLTextAreaElement) => {
      el.scrollTop = el.scrollHeight
      return { top: el.scrollTop, max: el.scrollHeight - el.clientHeight, last: el.value.trimEnd().split('\n').at(-1) }
    })
    await page.waitForTimeout(200)
    expect(Math.abs((await output.evaluate((el: HTMLTextAreaElement) => el.scrollTop)) - bottom.max)).toBeLessThan(2)
    expect(bottom.top).toBe(bottom.max)
    await page.locator('.og-merge-editor__code .og-merge-row__text', { hasText: bottom.last }).first().waitFor()

    // Bars off screen are scrolled to before they are clicked.
    for (const [action, conflict] of [
      ['take-theirs', 1],
      ['take-ours', 0],
      ['take-both', 2],
    ] as const) {
      await bar(page, action, conflict).click()
    }
    await textIs(page.getByTestId('merge-counter'), '3 of 3 conflicts resolved')
    expect((await output.inputValue()).match(/^(<{7}|={7}|>{7})/m)).toBeNull()
    expect(await page.getByTestId('merge-save').isDisabled()).toBe(false)
  })
})

test('merge tool aligns lopsided sides with phantom rows and toggles scroll sync', async () => {
  await openGallery(async (_app, page) => {
    await page.getByRole('button', { name: 'lopsided', exact: true }).click()
    const output = page.getByTestId('merge-output')
    await textIs(page.getByTestId('merge-counter'), '0 of 1 conflicts resolved')
    await waitFor(async () => (await output.inputValue()).split('\n').length, (length) => length > 300, 'the lopsided fixture')

    // Word diff highlights appear across Ours, Theirs, and Output and can be toggled off/on.
    const wordToggle = page.getByTestId('merge-word-diff')
    expect(await wordToggle.getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => page.locator('[data-testid="merge-ours-pane"] .og-merge-word--ours').count(), (c) => c > 0, 'ours word highlights')
    await waitFor(() => page.locator('[data-testid="merge-theirs-pane"] .og-merge-word--theirs').count(), (c) => c > 0, 'theirs word highlights')
    await waitFor(() => page.locator('.og-merge-editor__code .og-merge-word').count(), (c) => c > 0, 'output word highlights')

    await wordToggle.click()
    expect(await wordToggle.getAttribute('aria-pressed')).toBe('false')
    await countIs(page.locator('.og-merge-word'), 0)

    await wordToggle.click()
    expect(await wordToggle.getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => page.locator('[data-testid="merge-ours-pane"] .og-merge-word--ours').count(), (c) => c > 0, 'restored word highlights')

    // Horizontal scrolling stays synced between Ours and Theirs (while Output stays independent).
    const syncToggle = page.getByTestId('merge-sync-scroll')
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('[data-testid="merge-ours-pane"]')!.scrollLeft = 240
    })
    await page.waitForTimeout(200)
    const hSynced = await page.evaluate(() => ({
      ours: document.querySelector<HTMLElement>('[data-testid="merge-ours-pane"]')?.scrollLeft ?? 0,
      theirs: document.querySelector<HTMLElement>('[data-testid="merge-theirs-pane"]')?.scrollLeft ?? 0,
      output: document.querySelector<HTMLTextAreaElement>('[data-testid="merge-output"]')?.scrollLeft ?? 0,
    }))
    expect(hSynced.ours).toBeGreaterThan(200)
    expect(Math.abs(hSynced.theirs - hSynced.ours)).toBeLessThan(2)
    expect(hSynced.output).toBe(0)

    // Unlinking stops horizontal sync between Ours and Theirs until re-linked.
    await syncToggle.click()
    expect(await syncToggle.getAttribute('aria-pressed')).toBe('false')
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('[data-testid="merge-ours-pane"]')!.scrollLeft = 80
    })
    await page.waitForTimeout(200)
    const hUnlinked = await page.evaluate(() => ({
      ours: document.querySelector<HTMLElement>('[data-testid="merge-ours-pane"]')?.scrollLeft ?? 0,
      theirs: document.querySelector<HTMLElement>('[data-testid="merge-theirs-pane"]')?.scrollLeft ?? 0,
    }))
    expect(Math.abs(hUnlinked.ours - 80)).toBeLessThan(2)
    expect(Math.abs(hUnlinked.theirs - hSynced.theirs)).toBeLessThan(2)

    await syncToggle.click()
    expect(await syncToggle.getAttribute('aria-pressed')).toBe('true')
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('[data-testid="merge-ours-pane"]')!.scrollLeft = 0
    })
    await page.waitForTimeout(200)
    expect(await page.evaluate(() => document.querySelector<HTMLElement>('[data-testid="merge-theirs-pane"]')?.scrollLeft ?? -1)).toBe(0)

    // Theirs is padded with phantom rows so both top panes share the exact same scrollHeight.
    const heights = await page.evaluate(() => ({
      ours: document.querySelector<HTMLElement>('[data-testid="merge-ours-pane"]')?.scrollHeight ?? 0,
      theirs: document.querySelector<HTMLElement>('[data-testid="merge-theirs-pane"]')?.scrollHeight ?? 0,
    }))
    expect(heights.ours).toBeGreaterThan(6000)
    expect(heights.theirs).toBe(heights.ours)

    // Scroll into the lopsided tail: Theirs renders phantom rows and clicking one does not edit Output.
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('[data-testid="merge-ours-pane"]')!.scrollTop = 1200
    })
    await waitFor(
      () => page.locator('[data-testid="merge-theirs-pane"] .og-merge-row--phantom').count(),
      (count) => count > 0,
      'phantom rows in Theirs',
    )
    const beforePick = await output.inputValue()
    await page.locator('[data-testid="merge-theirs-pane"] .og-merge-row--phantom').first().click()
    expect(await output.inputValue()).toBe(beforePick)

    // Resolving with Ours and trimming to the first 80 lines keeps matching lines 1:1 in Output and Ours.
    await bar(page, 'take-ours', 0).click()
    await textIs(page.getByTestId('merge-counter'), '1 of 1 conflicts resolved')
    await output.evaluate((el: HTMLTextAreaElement) => {
      const kept = el.value.split('\n').slice(0, 120).join('\n') + '\n'
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(el, kept)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await waitFor(async () => (await output.inputValue()).split('\n').length, (length) => length === 121, 'trimmed output')

    const lineHeight = await output.evaluate((el: HTMLTextAreaElement) => parseFloat(getComputedStyle(el).lineHeight) || 20)
    await output.evaluate((el: HTMLTextAreaElement, top: number) => {
      el.scrollTop = top
    }, 60 * lineHeight)
    await page.waitForTimeout(200)
    const afterTrimSync = await page.evaluate(() => ({
      output: document.querySelector<HTMLTextAreaElement>('[data-testid="merge-output"]')?.scrollTop ?? 0,
      ours: document.querySelector<HTMLElement>('[data-testid="merge-ours-pane"]')?.scrollTop ?? 0,
      theirs: document.querySelector<HTMLElement>('[data-testid="merge-theirs-pane"]')?.scrollTop ?? 0,
    }))
    expect(Math.abs(afterTrimSync.ours - afterTrimSync.output)).toBeLessThan(2)
    expect(Math.abs(afterTrimSync.theirs - afterTrimSync.ours)).toBeLessThan(2)

    // Unlinking scroll sync lets Ours scroll independently; re-linking restores sync.
    expect(await syncToggle.getAttribute('aria-pressed')).toBe('true')
    await syncToggle.click()
    expect(await syncToggle.getAttribute('aria-pressed')).toBe('false')

    const beforeUnlinked = await page.evaluate(() => ({
      output: document.querySelector<HTMLTextAreaElement>('[data-testid="merge-output"]')?.scrollTop ?? 0,
      theirs: document.querySelector<HTMLElement>('[data-testid="merge-theirs-pane"]')?.scrollTop ?? 0,
    }))
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('[data-testid="merge-ours-pane"]')!.scrollTop = 200
    })
    await page.waitForTimeout(200)
    const afterUnlinked = await page.evaluate(() => ({
      output: document.querySelector<HTMLTextAreaElement>('[data-testid="merge-output"]')?.scrollTop ?? 0,
      theirs: document.querySelector<HTMLElement>('[data-testid="merge-theirs-pane"]')?.scrollTop ?? 0,
    }))
    expect(Math.abs(afterUnlinked.output - beforeUnlinked.output)).toBeLessThan(2)
    expect(Math.abs(afterUnlinked.theirs - beforeUnlinked.theirs)).toBeLessThan(2)

    await syncToggle.click()
    expect(await syncToggle.getAttribute('aria-pressed')).toBe('true')
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('[data-testid="merge-ours-pane"]')!.scrollTop = 300
    })
    await page.waitForTimeout(200)
    const relinked = await page.evaluate(() => ({
      output: document.querySelector<HTMLTextAreaElement>('[data-testid="merge-output"]')?.scrollTop ?? 0,
      theirs: document.querySelector<HTMLElement>('[data-testid="merge-theirs-pane"]')?.scrollTop ?? 0,
    }))
    expect(Math.abs(relinked.output - 300)).toBeLessThan(2)
    expect(Math.abs(relinked.theirs - 300)).toBeLessThan(2)
  })
})

test('merge tool picks a side for binary files', async () => {
  await openGallery(async (app, page) => {
    await page.getByRole('button', { name: 'binary', exact: true }).click()
    await page.getByText("This file can't be merged line by line").waitFor()
    await countIs(page.getByTestId('merge-save'), 0)
    await countIs(page.getByTestId('use-base'), 0)
    await countIs(page.getByTestId('use-ours'), 1)
    expect(await page.getByTestId('use-ours').isEnabled()).toBe(true)
    await page.getByText('No preview available').first().waitFor()
    console.log(await app.screenshot('merge-gallery-binary'))

    await page.getByRole('button', { name: 'image', exact: true }).click()
    await countIs(page.locator('.og-merge__image img'), 3)
    await countIs(page.getByTestId('use-base'), 1)
    console.log(await app.screenshot('merge-gallery-image'))
  })
})

test('merge tool finds text and jumps to lines in output', async () => {
  await openGallery(async (_app, page) => {
    const output = page.getByTestId('merge-output')
    const findBar = page.getByTestId('merge-find-bar')
    const findInput = page.getByTestId('merge-find-input')
    const findCount = page.getByTestId('merge-find-count')

    await page.keyboard.press('ControlOrMeta+f')
    await findBar.waitFor()
    await expect.poll(() => findInput.evaluate((el) => document.activeElement === el)).toBe(true)

    // Hidden block markers (`<<<<<<< main`) are not searched.
    await findInput.fill('main')
    await textIs(findCount, 'No matches')

    await findInput.fill('conflicts')
    await textIs(findCount, '1 of 10')
    await countIs(page.locator('.og-merge-match--current'), 1)

    await page.getByTestId('merge-find-word').click()
    await textIs(findCount, '1 of 8')
    await page.getByTestId('merge-find-word').click()
    await textIs(findCount, '1 of 10')

    await page.getByTestId('merge-find-case').click()
    await findInput.fill('Conflicts')
    await textIs(findCount, '1 of 2')
    await page.getByTestId('merge-find-case').click()

    await findInput.fill('conflicts')
    await textIs(findCount, '1 of 10')
    await findInput.press('Enter')
    await textIs(findCount, '2 of 10')
    await findInput.press('Shift+Enter')
    await textIs(findCount, '1 of 10')
    await page.getByTestId('merge-find-next').click()
    await textIs(findCount, '2 of 10')

    // Escape closes Find and selects the active match in the Output editor.
    await findInput.press('Escape')
    await countIs(findBar, 0)
    await expect.poll(() => output.evaluate((el: HTMLTextAreaElement) => document.activeElement === el)).toBe(true)
    const selected = await output.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))
    expect(selected.toLowerCase()).toBe('conflicts')

    // Finding a distant symbol in a 1500+ line file scrolls the Output pane to reveal it.
    await page.getByRole('button', { name: 'long', exact: true }).click()
    await waitFor(async () => (await output.inputValue()).split('\n').length, (length) => length > 1500, 'the long fixture')
    await page.keyboard.press('ControlOrMeta+f')
    await findBar.waitFor()
    await findInput.fill('resolveFile')
    await textIs(findCount, '1 of 1')
    await waitFor(() => output.evaluate((el: HTMLTextAreaElement) => el.scrollTop), (top) => top > 2000, 'scroll to distant match')
    await findInput.press('Escape')

    // Go to line jumps back near line 10 and updates the cursor position indicator.
    await page.getByTestId('merge-goto-line').click()
    const gotoInput = page.getByTestId('merge-goto-input')
    await gotoInput.waitFor()
    await gotoInput.fill('10')
    await gotoInput.press('Enter')
    await countIs(page.getByTestId('merge-goto-bar'), 0)
    await waitFor(() => output.evaluate((el: HTMLTextAreaElement) => el.scrollTop), (top) => top < 400, 'scroll back to line 10')
    await textIs(page.getByTestId('merge-goto-line'), 'Ln 10, Col 1')
  })
})

test('merge tool AI suggestion panel is spacious, resizable, expandable, and collapsible', async () => {
  await openGallery(async (app, page) => {
    await page.getByRole('button', { name: 'ai', exact: true }).click()
    const panel = page.getByTestId('ai-review-panel')
    await panel.waitFor()

    // Ensure any stale persisted height is cleared before measuring auto-sizing.
    const resizer = page.getByTestId('ai-review-resizer')
    await resizer.dblclick()

    const initialBox = await panel.boundingBox()
    expect(initialBox).not.toBeNull()
    expect(initialBox!.height).toBeGreaterThan(280)

    // Diff previews inside cards should not have their own cramped vertical scroll clip.
    const secondDiffMetrics = await page.locator('.og-merge-ai__diff-lines').nth(1).evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }))
    expect(secondDiffMetrics.clientHeight).toBeGreaterThan(200)
    expect(secondDiffMetrics.scrollHeight).toBeLessThanOrEqual(secondDiffMetrics.clientHeight + 1)

    console.log(await app.screenshot('merge-gallery-ai'))

    // Drag the bottom edge upward to shrink the panel, then double-click to reset.
    const resizerBox = await resizer.boundingBox()
    expect(resizerBox).not.toBeNull()
    const startX = resizerBox!.x + resizerBox!.width / 2
    const startY = resizerBox!.y + resizerBox!.height / 2
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(startX, startY - 100, { steps: 5 })
    await page.mouse.up()

    const resizedBox = await panel.boundingBox()
    expect(resizedBox).not.toBeNull()
    expect(resizedBox!.height).toBeLessThan(initialBox!.height - 60)

    await resizer.dblclick()
    await waitFor(
      async () => (await panel.boundingBox())?.height ?? 0,
      (h) => Math.abs(h - initialBox!.height) < 4,
      'panel height to reset after double-clicking resizer',
    )

    // Expand over the merge panes, screenshot, and restore with Escape.
    const panesBox = await page.locator('.og-merge__panes').boundingBox()
    expect(panesBox).not.toBeNull()
    await page.getByTestId('ai-review-expand').click()
    await waitFor(
      async () => (await panel.boundingBox())?.height ?? 0,
      (h) => Math.abs(h - panesBox!.height) <= 2,
      'panel to expand to full panes height',
    )
    console.log(await app.screenshot('merge-gallery-ai-expanded'))

    await page.keyboard.press('Escape')
    await waitFor(
      async () => (await panel.boundingBox())?.height ?? 0,
      (h) => h < panesBox!.height - 40,
      'panel to restore to docked height on Escape',
    )

    // Collapse to header bar and re-open.
    await page.getByTestId('ai-review-collapse').click()
    await countIs(page.getByTestId('ai-hunk-card'), 0)
    const collapsedBox = await panel.boundingBox()
    expect(collapsedBox).not.toBeNull()
    expect(collapsedBox!.height).toBeLessThan(60)

    await page.getByTestId('ai-review-collapse').click()
    await countIs(page.getByTestId('ai-hunk-card'), 2)
  })
})

test('merge tool collapses and expands the Ours / Theirs section', async () => {
  await openGallery(async (app, page) => {
    const output = page.getByTestId('merge-output')
    const sidesToggle = page.getByTestId('merge-toggle-sides')
    const baseToggle = page.getByTestId('merge-toggle-base')

    await countIs(page.getByTestId('merge-ours-pane'), 1)
    await countIs(page.getByTestId('merge-theirs-pane'), 1)
    expect(await sidesToggle.getAttribute('aria-pressed')).toBe('true')
    await page.getByTestId('merge-collapse-sides').waitFor()

    const initialOutputBox = await output.boundingBox()
    expect(initialOutputBox).not.toBeNull()

    // Collapsing from the Theirs header gives Output full vertical height.
    await page.getByTestId('merge-collapse-sides').click()
    await countIs(page.getByTestId('merge-ours-pane'), 0)
    await countIs(page.getByTestId('merge-theirs-pane'), 0)
    const collapsedBar = page.getByTestId('merge-sides-collapsed')
    await collapsedBar.waitFor()
    expect(await collapsedBar.getAttribute('aria-expanded')).toBe('false')
    expect(await sidesToggle.getAttribute('aria-pressed')).toBe('false')

    await waitFor(
      async () => ((await output.boundingBox())?.height ?? 0) - initialOutputBox!.height,
      (delta) => delta > 100,
      'output height to grow after collapsing sides',
    )
    console.log(await app.screenshot('merge-gallery-sides-collapsed'))

    // Switching to a long file keeps the collapsed state, fills the taller viewport, and syncs on re-expand.
    await page.getByRole('button', { name: 'long', exact: true }).click()
    await textIs(page.getByTestId('merge-counter'), '0 of 3 conflicts resolved')
    await waitFor(async () => (await output.inputValue()).split('\n').length, (length) => length > 1500, 'the long fixture')
    await collapsedBar.waitFor()
    await waitFor(
      () => page.locator('.og-merge-editor__code .og-merge-row').count(),
      (count) => count > 20,
      'output rows to render for taller viewport',
    )

    await page.getByRole('button', { name: 'Next conflict' }).click()
    await waitFor(() => page.getByTestId('merge-chip').nth(1).getAttribute('aria-current'), (value) => value === 'true', 'chip 2 current')
    await waitFor(
      () => output.evaluate((el: HTMLTextAreaElement) => el.scrollTop),
      (top) => top > 2000,
      'output to scroll to distant conflict while collapsed',
    )

    await collapsedBar.click()
    await countIs(page.getByTestId('merge-ours-pane'), 1)
    await countIs(page.getByTestId('merge-theirs-pane'), 1)
    expect(await sidesToggle.getAttribute('aria-pressed')).toBe('true')
    await waitFor(
      () => page.locator('[data-testid="merge-ours-pane"]').evaluate((el) => el.scrollTop),
      (top) => top > 2000,
      'ours pane to sync to scrolled conflict on re-expand',
    )
    await waitFor(
      () => page.locator('[data-testid="merge-theirs-pane"]').evaluate((el) => el.scrollTop),
      (top) => top > 2000,
      'theirs pane to sync to scrolled conflict on re-expand',
    )

    // Collapsing via the toolbar button and clicking Base re-expands with Base visible.
    await sidesToggle.click()
    await collapsedBar.waitFor()
    await baseToggle.click()
    await countIs(page.getByTestId('merge-ours-pane'), 1)
    await countIs(page.getByTestId('merge-base-pane'), 1)
    await countIs(page.getByTestId('merge-theirs-pane'), 1)
    expect(await sidesToggle.getAttribute('aria-pressed')).toBe('true')
    expect(await baseToggle.getAttribute('aria-pressed')).toBe('true')

    // Collapsed state persists across page reload.
    await sidesToggle.click()
    await collapsedBar.waitFor()
    expect(await page.evaluate(() => localStorage.getItem('opengit.merge-sides-collapsed'))).toBe('true')

    await page.reload()
    await page.getByTestId('gallery-ready').waitFor()
    await page.getByTestId('merge-sides-collapsed').waitFor()
    await countIs(page.getByTestId('merge-ours-pane'), 0)
    await countIs(page.getByTestId('merge-theirs-pane'), 0)

    // Restore default expanded state so localStorage stays clean.
    await page.getByTestId('merge-sides-collapsed').click()
    await countIs(page.getByTestId('merge-ours-pane'), 1)
    await countIs(page.getByTestId('merge-theirs-pane'), 1)
  })
})

test('merge tool displays deleted lines in side panes and output', async () => {
  await openGallery(async (app, page) => {
    await page.getByRole('button', { name: 'deletions', exact: true }).click()
    const output = page.getByTestId('merge-output')
    await textIs(page.getByTestId('merge-counter'), '0 of 2 conflicts resolved')

    // Theirs deleted `onClick={onPick ? onPickLine : undefined}` from Base while Ours added `onContextMenu`.
    const theirsDeleted = page.locator('[data-testid="merge-theirs-pane"] [data-testid="merge-deleted-row"]')
    await countIs(theirsDeleted, 1)
    expect(await theirsDeleted.first().innerText()).toContain('onClick={onPick ? onPickLine : undefined}')
    await countIs(page.locator('[data-testid="merge-theirs-pane"] .og-merge-row--phantom'), 1)

    // Clicking a deleted row does not edit Output.
    const beforeClick = await output.inputValue()
    await theirsDeleted.first().click()
    expect(await output.inputValue()).toBe(beforeClick)

    // Ours deleted both lines in conflict 2 (`<span>{label}</span>` and `<span>ready</span>`).
    const oursDeleted = page.locator('[data-testid="merge-ours-pane"] [data-testid="merge-deleted-row"]')
    await countIs(oursDeleted, 2)
    expect(await oursDeleted.nth(0).innerText()).toContain('<span>{label}</span>')
    expect(await oursDeleted.nth(1).innerText()).toContain('<span>ready</span>')

    // Output surfaces the deletions on the conflict headers and end divider preview.
    expect(await page.locator('[data-testid="output-theirs-deleted"][data-conflict="0"]').innerText()).toContain('Deleted 1 line')
    expect(await page.locator('[data-testid="output-theirs-deleted-preview"][data-conflict="0"]').innerText()).toContain(
      'onClick={onPick ? onPickLine : undefined}',
    )
    expect(await page.locator('[data-testid="output-ours-deleted"][data-conflict="1"]').innerText()).toContain('Deleted 2 lines')

    console.log(await app.screenshot('merge-gallery-deletions'))

    // Taking Theirs on conflict 1 applies the deletion and marks it Removed.
    await bar(page, 'take-theirs', 0).click()
    await textIs(page.getByTestId('merge-counter'), '1 of 2 conflicts resolved')
    expect(await page.locator('[data-testid="resolved-region"][data-conflict="0"]').innerText()).toContain('Theirs')
    expect(await page.locator('[data-testid="resolved-region"][data-conflict="0"]').innerText()).toContain('Removed')
  })
})
