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

  test('renders the full file path tooltip when hovering the diff header path', async () => {
    const longPath = 'packages/cy-remittance/send-money/TransactionCalculator/__tests__/useTransactionBehaviour.test.ts'
    const oldRenamePath = 'docs/very-long-directory-name/original-feature-specification.md'
    const newRenamePath = 'notes/another-long-directory-name/updated-feature-specification.md'

    let commitSha = ''
    let renameSha = ''
    const fixture = await createFixture(async (f) => {
      await f.write(longPath, 'export const a = 1\n')
      await f.write(oldRenamePath, '# Feature specification\n\nline one\nline two\nline three\n')
      f.commit('Initial', '2026-11-01T10:00:00Z')

      await f.write(longPath, 'export const a = 2\n')
      commitSha = f.commit('Update transaction behaviour test', '2026-11-02T10:00:00Z')

      await f.mkdir('notes/another-long-directory-name')
      f.git(['mv', oldRenamePath, newRenamePath])
      await f.write(newRenamePath, '# Feature specification\n\nline one\nline two\nline three\nline four\n')
      renameSha = f.commit('Move feature specification', '2026-11-03T10:00:00Z')

      await f.write(longPath, 'export const a = 3\n')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page, screenshot } = app

    await page.getByTestId('repo-view').waitFor()

    const tooltip = page.locator('.og-tooltip')
    const diffPath = page.getByTestId('diff-title-path')
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
    const assertWithinViewport = (box: { x: number; y: number; width: number; height: number }) => {
      expect(box.x).toBeGreaterThanOrEqual(7.5)
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width - 7.5)
      expect(box.y).toBeGreaterThanOrEqual(7.5)
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height - 7.5)
    }

    // 1. Commit diff with target prefix + long path shows only the full path.
    await page.locator(`[data-testid="graph-row"][data-sha="${commitSha}"]`).click()
    await page.getByTestId('diff-file-list').locator(`[data-file="${longPath}"]`).click()
    await page.getByTestId('diff-view').waitFor()
    await diffPath.waitFor()
    await diffPath.hover()

    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe(longPath)
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    assertWithinViewport((await tooltip.boundingBox())!)
    await screenshot('tooltip-diff-header-path')

    // 2. Committed rename diff shows oldPath → newPath.
    await page.getByTestId('close-view').click()
    await page.locator(`[data-testid="graph-row"][data-sha="${renameSha}"]`).click()
    await page.getByTestId('diff-file-list').locator(`[data-file="${newRenamePath}"]`).click()
    await page.getByTestId('diff-view').waitFor()
    await diffPath.waitFor()
    await diffPath.hover()

    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe(`${oldRenamePath} → ${newRenamePath}`)
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    assertWithinViewport((await tooltip.boundingBox())!)

    // 3. Working-tree single-file diff shows the full path.
    await page.getByTestId('close-view').click()
    await openChanges(page)
    await page.getByTestId('commit-panel').getByTestId('unstaged-files').locator(`[data-file="${longPath}"]`).click()
    await page.getByTestId('diff-view').waitFor()
    await diffPath.waitFor()
    await diffPath.hover()

    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe(longPath)
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    assertWithinViewport((await tooltip.boundingBox())!)

    // 4. Multi-file diff header without a file path has no tooltip.
    await page.getByTestId('close-view').click()
    await page.locator(`[data-testid="graph-row"][data-sha="${commitSha}"]`).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Compare commit against working directory', exact: true }).click()
    await diffPath.waitFor()
    await expect.poll(() => diffPath.innerText()).toContain('compared with the working directory')
    expect(await diffPath.getAttribute('data-tip')).toBeNull()
  })

  test('renders file explorer file and folder hover tooltips to the left of the row without covering adjacent rows', async () => {
    const longFolderA = 'demos/3d-horse__jundot-qwen4-35b-a3b-oq6h-mtp-alpha-variant'
    const longFolderB = 'demos/3d-horse__jundot-qwen4-35b-a3b-oq6h-mtp-beta-variant'
    const nestedFileA = `${longFolderA}/index.html`
    const nestedFileB = `${longFolderB}/index.html`

    const fixture = await createFixture(async (f) => {
      await f.write('.gitignore', 'ignored.log\n')
      await f.write(nestedFileA, '<h1>Alpha</h1>\n')
      await f.write(nestedFileB, '<h1>Beta</h1>\n')
      await f.write('README.md', '# Demo\n')
      f.commit('Initial', '2026-11-01T10:00:00Z')
      await f.write('ignored.log', 'debug\n')
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page, screenshot } = app

    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('toolbar-explorer').click()
    const explorer = page.getByTestId('file-explorer-panel')
    await explorer.waitFor()
    await page.getByTestId('explorer-expand-all').click()

    const tooltip = page.locator('.og-tooltip')
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
    const overlaps = (
      a: { x: number; y: number; width: number; height: number },
      b: { x: number; y: number; width: number; height: number },
    ) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
    const assertWithinViewport = (box: { x: number; y: number; width: number; height: number }) => {
      expect(box.x).toBeGreaterThanOrEqual(7.5)
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width - 7.5)
      expect(box.y).toBeGreaterThanOrEqual(7.5)
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height - 7.5)
    }

    const demosFolder = explorer.locator('[data-explorer-folder="demos"]')
    const folderA = explorer.locator(`[data-explorer-folder="${longFolderA}"]`)
    const fileA = explorer.locator(`[data-explorer-file="${nestedFileA}"]`)
    const folderB = explorer.locator(`[data-explorer-folder="${longFolderB}"]`)
    await folderA.waitFor()
    await fileA.waitFor()
    await folderB.waitFor()

    const demosBox = (await demosFolder.boundingBox())!
    const folderABox = (await folderA.boundingBox())!
    const fileABox = (await fileA.boundingBox())!
    const folderBBox = (await folderB.boundingBox())!

    // 1. Hovering a folder row in Tree view shows its full path to the left without covering adjacent rows.
    await folderA.locator('.og-file__name').hover()
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe(longFolderA)
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    expect(await tooltip.getAttribute('data-side')).toBe('left')

    const folderTipBox = (await tooltip.boundingBox())!
    expect(folderTipBox.x + folderTipBox.width).toBeLessThanOrEqual(folderABox.x)
    expect(Math.abs(folderTipBox.y + folderTipBox.height / 2 - (folderABox.y + folderABox.height / 2))).toBeLessThanOrEqual(2)
    expect(overlaps(folderTipBox, demosBox)).toBe(false)
    expect(overlaps(folderTipBox, fileABox)).toBe(false)
    assertWithinViewport(folderTipBox)
    await screenshot('tooltip-explorer-folder-left')

    // 2. Hovering a file row in Tree view shows its full path to the left without covering adjacent rows.
    await fileA.locator('.og-file__name').hover()
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe(nestedFileA)
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    expect(await tooltip.getAttribute('data-side')).toBe('left')

    const fileTipBox = (await tooltip.boundingBox())!
    expect(fileTipBox.x + fileTipBox.width).toBeLessThanOrEqual(fileABox.x)
    expect(Math.abs(fileTipBox.y + fileTipBox.height / 2 - (fileABox.y + fileABox.height / 2))).toBeLessThanOrEqual(2)
    expect(overlaps(fileTipBox, folderABox)).toBe(false)
    expect(overlaps(fileTipBox, folderBBox)).toBe(false)
    assertWithinViewport(fileTipBox)
    await screenshot('tooltip-explorer-file-left')

    // 3. Hovering an inline row control/badge still shows its own tooltip without duplicates.
    const ignoredRow = explorer.locator('[data-explorer-file="ignored.log"]')
    await ignoredRow.waitFor()
    await ignoredRow.locator('.og-file__name').hover()
    await ignoredRow.locator('.og-explorer__ignored-icon').hover()
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe('Ignored by Git')
    expect(await tooltip.count()).toBe(1)

    await ignoredRow.getByRole('button', { name: 'Edit file' }).hover()
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe('Edit file')
    expect(await tooltip.count()).toBe(1)

    // 4. Hovering a file row in Path view also shows its full path to the left.
    await explorer.getByRole('radio', { name: 'Path' }).click()
    const pathFileB = explorer.locator(`[data-explorer-file="${nestedFileB}"]`)
    await pathFileB.waitFor()
    const pathFileBBox = (await pathFileB.boundingBox())!
    await pathFileB.locator('.og-file__name').hover()
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe(nestedFileB)
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    expect(await tooltip.getAttribute('data-side')).toBe('left')
    const pathTipBox = (await tooltip.boundingBox())!
    expect(pathTipBox.x + pathTipBox.width).toBeLessThanOrEqual(pathFileBBox.x)
    assertWithinViewport(pathTipBox)
  })

  test('renders remote URL hover popovers to the right of each remote row without covering adjacent rows', async () => {
    const originUrl = 'git@github.com:octocat/opengit-demo-repository.git'
    const upstreamFetchUrl = 'https://github.com/upstream-org/very-long-repository-name-for-wrapping-check.git'
    const upstreamPushUrl = 'git@github.com:octocat/very-long-repository-name-for-wrapping-check.git'
    const localUrl = '/tmp/local-bare-remote.git'

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('Initial', '2026-11-01T10:00:00Z')
      f.git(['remote', 'add', 'origin', originUrl])
      f.git(['remote', 'add', 'upstream', upstreamFetchUrl])
      f.git(['remote', 'set-url', '--push', 'upstream', upstreamPushUrl])
      f.git(['remote', 'add', 'local', localUrl])
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page, screenshot } = app

    await page.getByTestId('repo-view').waitFor()

    const originRow = page.locator('[data-remote="origin"]')
    const upstreamRow = page.locator('[data-remote="upstream"]')
    const localRow = page.locator('[data-remote="local"]')
    await originRow.waitFor()
    await upstreamRow.waitFor()
    await localRow.waitFor()

    const originBox = (await originRow.boundingBox())!
    const upstreamBox = (await upstreamRow.boundingBox())!
    const localBox = (await localRow.boundingBox())!

    const tooltip = page.locator('.og-tooltip')
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
    const overlaps = (
      a: { x: number; y: number; width: number; height: number },
      b: { x: number; y: number; width: number; height: number },
    ) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
    const assertWithinViewport = (box: { x: number; y: number; width: number; height: number }) => {
      expect(box.x).toBeGreaterThanOrEqual(7.5)
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width - 7.5)
      expect(box.y).toBeGreaterThanOrEqual(7.5)
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height - 7.5)
    }

    // 1. Hovering origin shows its single SSH URL to the right, vertically centered.
    await originRow.locator('.og-row__label').hover()
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe(originUrl)
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    expect(await tooltip.count()).toBe(1)
    expect(await tooltip.getAttribute('data-side')).toBe('right')
    const originTipBox = (await tooltip.boundingBox())!
    expect(originTipBox.x).toBeGreaterThanOrEqual(originBox.x + originBox.width)
    expect(Math.abs(originTipBox.y + originTipBox.height / 2 - (originBox.y + originBox.height / 2))).toBeLessThanOrEqual(2)
    expect(overlaps(originTipBox, upstreamBox)).toBe(false)
    expect(overlaps(originTipBox, localBox)).toBe(false)
    assertWithinViewport(originTipBox)
    await screenshot('tooltip-remote-origin-right')

    // 2. Hovering upstream shows distinct fetch and push URLs on separate lines.
    await upstreamRow.locator('.og-row__label').hover()
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe(`Fetch: ${upstreamFetchUrl}\nPush: ${upstreamPushUrl}`)
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    expect(await tooltip.count()).toBe(1)
    expect(await tooltip.getAttribute('data-side')).toBe('right')
    const upstreamTipBox = (await tooltip.boundingBox())!
    expect(upstreamTipBox.x).toBeGreaterThanOrEqual(upstreamBox.x + upstreamBox.width)
    expect(Math.abs(upstreamTipBox.y + upstreamTipBox.height / 2 - (upstreamBox.y + upstreamBox.height / 2))).toBeLessThanOrEqual(2)
    expect(overlaps(upstreamTipBox, originBox)).toBe(false)
    expect(overlaps(upstreamTipBox, localBox)).toBe(false)
    assertWithinViewport(upstreamTipBox)
    await screenshot('tooltip-remote-upstream-right')

    // 3. Hovering local shows its filesystem path URL to the right.
    await localRow.locator('.og-row__label').hover()
    await tooltip.waitFor({ state: 'visible' })
    await expect.poll(() => tooltip.innerText()).toBe(localUrl)
    await expect.poll(() => tooltip.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')
    expect(await tooltip.count()).toBe(1)
    expect(await tooltip.getAttribute('data-side')).toBe('right')
    const localTipBox = (await tooltip.boundingBox())!
    expect(localTipBox.x).toBeGreaterThanOrEqual(localBox.x + localBox.width)
    expect(Math.abs(localTipBox.y + localTipBox.height / 2 - (localBox.y + localBox.height / 2))).toBeLessThanOrEqual(2)
    assertWithinViewport(localTipBox)

    // 4. Inline row buttons keep their own tooltip without duplicates, and hovering back restores the URL popover.
    await originRow.locator('.og-row__label').hover()
    await expect.poll(() => tooltip.innerText()).toBe(originUrl)
    await originRow.getByRole('button', { name: 'Fetch origin', exact: true }).hover()
    await expect.poll(() => tooltip.innerText()).toBe('Fetch origin')
    expect(await tooltip.count()).toBe(1)

    await originRow.getByRole('button', { name: 'Open origin in browser', exact: true }).hover()
    await expect.poll(() => tooltip.innerText()).toBe('Open origin in browser')
    expect(await tooltip.count()).toBe(1)

    await originRow.locator('.og-row__label').hover()
    await expect.poll(() => tooltip.innerText()).toBe(originUrl)
    expect(await tooltip.count()).toBe(1)
    expect(await tooltip.getAttribute('data-side')).toBe('right')
  })
})
