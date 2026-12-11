import type { Locator, Page } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { configureAi, launchApp, standInAgentModel, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await cleanupFixtures()
})

/**
 * Right-click directly over the `prefix + wordMidSlice` word in a single-line input
 * or first-line textarea. Retries briefly so the OS spellchecker finishes marking
 * the word if it runs asynchronously after typing.
 */
async function openSpellingMenuOverWord(
  page: Page,
  field: Locator,
  prefix: string,
  wordMidSlice: string,
  expectedSuggestion: string,
): Promise<void> {
  const coords = await field.evaluate(
    (el, { before, mid }) => {
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      const canvas = document.createElement('canvas')
      const ctx = canvas.getContext('2d')!
      ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
      const paddingLeft = parseFloat(style.paddingLeft) || 0
      const paddingTop = parseFloat(style.paddingTop) || 0
      const borderLeft = parseFloat(style.borderLeftWidth) || 0
      const borderTop = parseFloat(style.borderTopWidth) || 0
      const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4
      const textX = ctx.measureText(before).width + ctx.measureText(mid).width / 2
      const x = rect.left + borderLeft + paddingLeft + textX - el.scrollLeft
      const y =
        el.tagName === 'INPUT'
          ? rect.top + rect.height / 2
          : rect.top + borderTop + paddingTop + lineHeight / 2 - el.scrollTop
      return { x, y }
    },
    { before: prefix, mid: wordMidSlice },
  )

  await expect
    .poll(
      async () => {
        if ((await page.locator('.og-menu').count()) > 0) {
          await page.keyboard.press('Escape')
          await expect.poll(() => page.locator('.og-menu').count()).toBe(0)
        }
        await page.mouse.click(coords.x, coords.y, { button: 'right' })
        await page.getByRole('menu').waitFor({ timeout: 2000 })
        const suggestionCount = await page.getByRole('menuitem', { name: expectedSuggestion, exact: true }).count()
        return suggestionCount > 0
      },
      { timeout: 10_000, interval: 250 },
    )
    .toBe(true)
}

describe('spelling context menu in text inputs', () => {
  test('shows spelling suggestions in Agent Chat input and replaces the misspelled word', async () => {
    const model = await standInAgentModel()
    cleanups.push(model.close)
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page, electron } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, model.url, 'stand-in', 'openai', 'stand-in-key')
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()

    const chatInput = page.getByTestId('chat-input')
    await expect.poll(() => chatInput.isDisabled()).toBe(false)
    await chatInput.click()
    await chatInput.pressSequentially('this is a spellng mistake ', { delay: 10 })

    await openSpellingMenuOverWord(page, chatInput, 'this is a ', 'spellng', 'spelling')

    const menu = page.getByRole('menu')
    await menu.getByRole('menuitem', { name: 'Add to dictionary' }).waitFor()
    await menu.getByRole('menuitem', { name: 'Cut' }).waitFor()
    await menu.getByRole('menuitem', { name: 'Copy' }).waitFor()
    await menu.getByRole('menuitem', { name: 'Paste' }).waitFor()
    await menu.getByRole('menuitem', { name: 'Select all' }).waitFor()

    await menu.getByRole('menuitem', { name: 'spelling', exact: true }).click()
    await expect.poll(() => chatInput.inputValue()).toBe('this is a spelling mistake ')

    // Select all and Copy via the unified context menu.
    await chatInput.click({ button: 'right' })
    await page.getByRole('menu').waitFor()
    await page.getByRole('menuitem', { name: 'Select all' }).click()
    await expect.poll(() => chatInput.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([
      0,
      'this is a spelling mistake '.length,
    ])

    await electron.evaluate(({ clipboard }) => clipboard.writeText(''))
    await chatInput.click({ button: 'right' })
    await page.getByRole('menu').waitFor()
    await page.getByRole('menuitem', { name: 'Copy' }).click()
    await expect
      .poll(() => electron.evaluate(({ clipboard }) => clipboard.readText()))
      .toBe('this is a spelling mistake ')
  })

  test('shows spelling suggestions in other text inputs and suppresses menu on non-editable chrome', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    // Left panel filter input outside Agent Chat.
    const filterInput = page.getByTestId('left-filter')
    await filterInput.click()
    await filterInput.pressSequentially('recieve ', { delay: 10 })

    await openSpellingMenuOverWord(page, filterInput, '', 'recieve', 'receive')
    await page.getByRole('menuitem', { name: 'receive', exact: true }).click()
    await expect.poll(() => filterInput.inputValue()).toBe('receive ')

    // Non-editable chrome must not open a context menu.
    const toolbar = page.locator('.og-toolbar')
    const box = await toolbar.boundingBox()
    expect(box).not.toBeNull()
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2, { button: 'right' })
    await page.waitForTimeout(150)
    expect(await page.locator('.og-menu').count()).toBe(0)
  })
})
