import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, openChanges, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

function buildBaseSource(): string {
  const head = [
    "const quoteSource = 'fx'",
    'const quoteAmount = 100',
    'const apiCalculatedSellAmount = 1',
    'const apiCalculatedBuyAmount = 2',
  ]
  const filler = Array.from({ length: 76 }, (_, i) => `const filler_${i + 1} = ${i + 1}`)
  const tail = ['const tailCheck = true', 'const tailEnd = 0', 'const tailDone = true']
  return [...head, ...filler, ...tail].join('\n') + '\n'
}

function buildModifiedSource(): string {
  const head = [
    "const quoteSource = 'fx'",
    'const quoteAmount = 100',
    'const apiCalculatedSellAmount = 1',
    'const apiCalculatedReceiptAmount = quoteAmount',
    'const apiCalculatedTaxAmount = quoteSource',
    'const apiCalculatedBuyAmount = 2',
  ]
  const filler = Array.from({ length: 76 }, (_, i) => {
    const n = i + 1
    if (n === 20 || n === 40 || n === 60) return `const filler_${n}_updated = ${n}`
    return `const filler_${n} = ${n}`
  })
  const tail = ['const tailCheck = true', 'const tailAmount = quoteAmount', 'const tailDone = true']
  return [...head, ...filler, ...tail].join('\n') + '\n'
}

async function openSampleDiff(): Promise<{ app: LaunchedApp; fixture: Fixture }> {
  const fixture = await createFixture(async (f) => {
    await f.write('quote.ts', buildBaseSource())
    f.commit('Initial quote')
    await f.write('quote.ts', buildModifiedSource())
  })
  app = await launchApp({ openPath: fixture.dir })
  const { page } = app
  await page.getByTestId('repo-view').waitFor()
  await page.getByTestId('graph-row').first().waitFor()
  await openChanges(page)
  const fileRow = page.locator('[data-testid="unstaged-files"] [data-file="quote.ts"]')
  await fileRow.waitFor()
  await fileRow.click()
  await page.getByTestId('diff-view').waitFor()
  return { app, fixture }
}

describe('diff view find search', () => {
  test('opens via shortcut and toolbar, highlights plain/glob/regex matches, navigates with arrows, and deduplicates split context', async () => {
    const {
      app: { page },
    } = await openSampleDiff()

    const modKey = process.platform === 'darwin' ? 'Meta+f' : 'Control+f'
    const diffView = page.getByTestId('diff-view')
    const findBar = page.getByTestId('diff-find-bar')
    const findInput = page.getByTestId('diff-find-input')
    const findCount = page.getByTestId('diff-find-count')

    // 1. Cmd/Ctrl+F opens find bar; Escape closes find bar without closing the diff view.
    await page.keyboard.press(modKey)
    await findBar.waitFor()
    await expect.poll(() => findInput.evaluate((el) => document.activeElement === el)).toBe(true)

    await page.keyboard.press('Escape')
    await expect.poll(() => findBar.isVisible()).toBe(false)
    expect(await diffView.isVisible()).toBe(true)

    // 2. Toolbar button opens find bar; plain search highlights matches and steps with Up/Down arrows + wrap-around.
    await page.getByTestId('diff-find-toggle').click()
    await findBar.waitFor()
    await findInput.fill('quote')
    await expect.poll(() => findCount.innerText()).toBe('1 of 5')
    await expect.poll(() => diffView.getByTestId('diff-search-match-current').count()).toBe(1)
    await expect.poll(() => diffView.getByTestId('diff-search-match').count()).toBeGreaterThan(0)

    // ArrowUp from 1 of 5 wraps to 5 of 5 and scrolls down to the tail hunk.
    await page.keyboard.press('ArrowUp')
    await expect.poll(() => findCount.innerText()).toBe('5 of 5')
    await expect.poll(() => diffView.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)

    // ArrowDown from 5 of 5 wraps back to 1 of 5.
    await page.keyboard.press('ArrowDown')
    await expect.poll(() => findCount.innerText()).toBe('1 of 5')

    // Nav buttons also step forward and backward.
    await page.getByTestId('diff-find-next').click()
    await expect.poll(() => findCount.innerText()).toBe('2 of 5')
    await page.getByTestId('diff-find-prev').click()
    await expect.poll(() => findCount.innerText()).toBe('1 of 5')

    // 3. Glob search supports wildcards and brace alternations.
    await page.getByTestId('diff-find-glob').click()
    await findInput.fill('api*Amount')
    await expect.poll(() => findCount.innerText()).toBe('1 of 4')
    await expect.poll(() => diffView.getByTestId('diff-search-match-current').first().innerText()).toBe('apiCalculatedSellAmount')

    await findInput.fill('quote{Amount,Source}')
    await expect.poll(() => findCount.innerText()).toBe('1 of 5')
    await expect.poll(() => diffView.getByTestId('diff-search-match-current').first().innerText()).toBe('quoteSource')

    // 4. Regex search highlights matches and surfaces invalid regex errors inline.
    await page.getByTestId('diff-find-regex').click()
    await findInput.fill('apiCalculated\\w+Amount')
    await expect.poll(() => findCount.innerText()).toBe('1 of 4')
    await expect.poll(() => diffView.getByTestId('diff-search-match-current').first().innerText()).toBe('apiCalculatedSellAmount')

    await findInput.fill('[unclosed')
    await expect.poll(() => findCount.innerText()).not.toBe('')
    await expect.poll(() => diffView.locator('mark').count()).toBe(0)

    // 5. Split view highlights context lines in both panes without double-counting occurrences.
    await page.getByTestId('diff-find-regex').click() // back to plain mode
    await findInput.fill('quote')
    await page.getByRole('radio', { name: 'Split view' }).click()
    await expect.poll(() => findCount.innerText()).toBe('1 of 5')
    // Context line 1 ("quoteSource") is rendered on both old and new sides, so the active match is highlighted on both panes.
    await expect.poll(() => diffView.getByTestId('diff-search-match-current').count()).toBe(2)

    await page.getByTestId('diff-find-close').click()
    await expect.poll(() => findBar.isVisible()).toBe(false)
    await expect.poll(() => diffView.locator('mark').count()).toBe(0)
  })
})
