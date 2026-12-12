import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { launchApp, openChanges, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

describe('tooltip positioning', () => {
  test('renders a right-edge button tooltip horizontally within the viewport', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('First', '2026-11-01T10:00:00Z')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page, screenshot } = app

    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-chat').click()
    await page.getByTestId('agent-chat').waitFor()

    const closeBtn = page.getByTestId('chat-close')
    await closeBtn.waitFor()
    const closeBox = await closeBtn.boundingBox()
    expect(closeBox).not.toBeNull()
    await closeBtn.hover()

    const tooltip = page.locator('.og-tooltip')
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe('Close chat')
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')

    const box = await tooltip.boundingBox()
    expect(box).not.toBeNull()
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))

    expect(box!.width).toBeGreaterThan(box!.height)
    expect(box!.height).toBeLessThan(40)
    expect(box!.y + box!.height).toBeLessThanOrEqual(closeBox!.y)
    expect(box!.x).toBeGreaterThanOrEqual(7.5)
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width - 7.5)
    expect(box!.y).toBeGreaterThanOrEqual(7.5)
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height - 7.5)

    await screenshot('tooltip-right-edge')
  })

  test('renders file list hover tooltips to the left of the row without covering adjacent files', async () => {
    let commitSha = ''
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      await f.write('apps/desktop/src/renderer/src/components/diff/DiffView.css', '/* base */\n')
      await f.write('apps/desktop/src/renderer/src/components/diff/DiffView.tsx', 'export const a = 1\n')
      await f.write('apps/desktop/src/renderer/src/views/CompareView.tsx', 'export const b = 1\n')
      f.commit('Initial', '2026-11-01T10:00:00Z')

      await f.write('apps/desktop/src/renderer/src/components/diff/DiffView.css', '/* commit */\n')
      await f.write('apps/desktop/src/renderer/src/components/diff/DiffView.tsx', 'export const a = 2\n')
      await f.write('apps/desktop/src/renderer/src/views/CompareView.tsx', 'export const b = 2\n')
      commitSha = f.commit('Update files', '2026-11-02T10:00:00Z')

      await f.write('apps/desktop/src/renderer/src/components/diff/DiffView.css', '/* dirty */\n')
      await f.write('apps/desktop/src/renderer/src/components/diff/DiffView.tsx', 'export const a = 3\n')
      await f.write('apps/desktop/src/renderer/src/views/CompareView.tsx', 'export const b = 3\n')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page, screenshot } = app

    await page.getByTestId('repo-view').waitFor()
    await openChanges(page)

    const unstaged = page.getByTestId('commit-panel').getByTestId('unstaged-files')
    const aboveRow = unstaged.locator('[data-file="apps/desktop/src/renderer/src/views/CompareView.tsx"]')
    const hoveredRow = unstaged.locator('[data-file="apps/desktop/src/renderer/src/components/diff/DiffView.css"]')
    const belowRow = unstaged.locator('[data-file="apps/desktop/src/renderer/src/components/diff/DiffView.tsx"]')
    await hoveredRow.waitFor()

    const aboveBox = (await aboveRow.boundingBox())!
    const hoveredBox = (await hoveredRow.boundingBox())!
    const belowBox = (await belowRow.boundingBox())!

    await hoveredRow.locator('.og-file__name').hover()

    const tooltip = page.locator('.og-tooltip')
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe('apps/desktop/src/renderer/src/components/diff/DiffView.css')
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    expect(await tooltip.getAttribute('data-side')).toBe('left')

    const tooltipBox = (await tooltip.boundingBox())!
    expect(tooltipBox.x + tooltipBox.width).toBeLessThanOrEqual(hoveredBox.x)
    const hoveredCenterY = hoveredBox.y + hoveredBox.height / 2
    const tooltipCenterY = tooltipBox.y + tooltipBox.height / 2
    expect(Math.abs(tooltipCenterY - hoveredCenterY)).toBeLessThanOrEqual(2)

    const overlaps = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) =>
      a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
    expect(overlaps(tooltipBox, aboveBox)).toBe(false)
    expect(overlaps(tooltipBox, belowBox)).toBe(false)

    await screenshot('tooltip-file-list-left')

    // Commit file list (DiffFileList) in CommitPanel also places tooltips to the left.
    await page.locator(`[data-testid="graph-row"][data-sha="${commitSha}"]`).click()
    const list = page.getByTestId('diff-file-list')
    const commitRow = list.locator('[data-file="apps/desktop/src/renderer/src/components/diff/DiffView.css"]')
    await commitRow.waitFor()
    const commitRowBox = (await commitRow.boundingBox())!
    await commitRow.locator('.og-file__name').hover()
    await expect.poll(() => tooltip.innerText()).toBe('apps/desktop/src/renderer/src/components/diff/DiffView.css')
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    expect(await tooltip.getAttribute('data-side')).toBe('left')
    const commitTooltipBox = (await tooltip.boundingBox())!
    expect(commitTooltipBox.x + commitTooltipBox.width).toBeLessThanOrEqual(commitRowBox.x)
  })
})
