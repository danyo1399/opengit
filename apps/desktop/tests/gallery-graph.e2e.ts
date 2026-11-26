import { expect, test } from 'vitest'
import type { Page } from 'playwright-core'
import { launchApp, type LaunchedApp } from './harness'

const row = (page: Page, sha: string) => page.locator(`[data-testid="graph-row"][data-sha="${sha}"]`)
const label = (page: Page, sha: string, name: string) => row(page, sha).locator(`[data-ref-name="${name}"]`)
const wip = (page: Page) => page.getByTestId('graph-wip')
/** The scroll container the graph is drawn in. */
const stage = (page: Page) => page.getByTestId('commit-graph')
const selection = (page: Page) => page.getByTestId('gallery-selection').innerText()
const lastEvent = (page: Page) => page.getByTestId('gallery-event').innerText()

/** A point on a row's message, well clear of its labels. */
async function messagePoint(page: Page, sha: string): Promise<{ x: number; y: number }> {
  const box = await row(page, sha).boundingBox()
  if (!box) throw new Error(`row ${sha} is not on screen`)
  return { x: box.x + box.width * 0.6, y: box.y + box.height / 2 }
}

/** A point on a ref label. */
async function labelPoint(page: Page, sha: string, name: string): Promise<{ x: number; y: number }> {
  const box = await label(page, sha, name).boundingBox()
  if (!box) throw new Error(`label ${name} is not on screen`)
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

/** The middle of the graph, `fromBottom` pixels above its bottom edge. */
async function aboveBottom(page: Page, fromBottom: number): Promise<{ x: number; y: number }> {
  const box = await stage(page).boundingBox()
  if (!box) throw new Error('the graph is not on screen')
  return { x: box.x + box.width / 2, y: box.y + box.height - fromBottom }
}

/** Press on a point, move far enough to start a drag, and stop. */
async function beginDrag(page: Page, at: { x: number; y: number }): Promise<void> {
  await page.mouse.move(at.x, at.y)
  await page.mouse.down()
  await page.mouse.move(at.x + 14, at.y + 4)
}

/** Launch the app into the gallery and wait until its rows are up. */
async function withGraph(run: (app: LaunchedApp) => Promise<void>): Promise<void> {
  const app = await launchApp({ gallery: 'graph' })
  try {
    const { page } = app
    await page.getByTestId('gallery-ready').waitFor()
    await row(page, 'm20').waitFor()
    // Whatever the app does at startup is not under test here: get its notices out of the way.
    await page.waitForTimeout(300)
    const dismiss = page.getByRole('button', { name: 'Dismiss' })
    for (let i = 0; i < 8 && (await dismiss.count()) > 0; i++) await dismiss.first().click()
    await run(app)
  } finally {
    await app.close()
  }
}

test('commit graph gallery', async () => {
  await withGraph(async (app) => {
    const { page } = app
    await page.waitForTimeout(200)
    console.log(await app.screenshot('graph-gallery'))

    // Rows are rendered for the commits on screen, and only for those.
    const rendered = await page.getByTestId('graph-row').count()
    expect(rendered).toBeGreaterThan(20)
    expect(rendered).toBeLessThan(40)
    expect(await wip(page).innerText()).toContain('// WIP')
    expect(await wip(page).locator('.og-graph-ref--current').innerText()).toBe('feature/search')

    // Clicking a row reports a selection.
    await row(page, 'm20').click()
    await expect.poll(() => selection(page)).toBe('m20')
    expect(await row(page, 'm20').getAttribute('class')).toContain('og-graph-row--primary')

    // Arrow keys move the selection and report it too.
    await page.keyboard.press('ArrowDown')
    await expect.poll(() => selection(page)).toBe('h01')
    await page.keyboard.press('ArrowUp')
    await expect.poll(() => selection(page)).toBe('m20')

    // Cmd/Ctrl-click toggles a row; Shift-click reports the range from the primary row.
    // s03 is three rows above m20 in the fixture, with s02 and s01 in between.
    await row(page, 's03').click({ modifiers: ['ControlOrMeta'] })
    await expect.poll(() => selection(page)).toBe('s03, m20')
    await row(page, 'm20').click({ modifiers: ['ControlOrMeta'] })
    await expect.poll(() => selection(page)).toBe('s03')

    // J and K move a row like the arrows; with Shift they follow the branch, to the
    // first parent and back to the child along it, past the rows of other branches in between.
    await row(page, 'm20').click()
    await page.keyboard.press('j')
    await expect.poll(() => selection(page)).toBe('h01')
    await page.keyboard.press('k')
    await expect.poll(() => selection(page)).toBe('m20')
    await page.keyboard.press('Shift+ArrowDown')
    await expect.poll(() => selection(page)).toBe('m19')
    await page.keyboard.press('Shift+K')
    await expect.poll(() => selection(page)).toBe('m20')
    await page.keyboard.press('ArrowUp')
    expect(await selection(page)).not.toBe('m20')

    await row(page, 'm20').click()
    await row(page, 's03').click({ modifiers: ['Shift'] })
    await expect.poll(() => selection(page)).toBe('m20, s03, s02, s01')
    expect(await page.locator('.og-graph-row--selected').count()).toBe(3)
    expect(await page.locator('.og-graph-row--primary').count()).toBe(1)
    await page.mouse.move(2, 2)
    await page.waitForTimeout(150)
    console.log(await app.screenshot('graph-gallery-selected'))

    // The WIP row is clicked on its own and never joins the selection.
    await wip(page).click()
    await expect.poll(() => lastEvent(page)).toBe('wip selected')
    expect(await selection(page)).toBe('m20, s03, s02, s01')

    // Home and End jump to the ends of the history and scroll the row into view.
    await page.keyboard.press('End')
    await expect.poll(() => selection(page)).toBe('m01')
    await row(page, 'm01').waitFor()
    await page.mouse.move(2, 2)
    await page.waitForTimeout(200)
    console.log(await app.screenshot('graph-gallery-end'))
    await page.keyboard.press('Home')
    await expect.poll(() => selection(page)).toBe('s07')

    // A row shows the rest of its message after the summary, rather than in a tooltip.
    expect(await row(page, 's05').locator('.og-graph-row__body').innerText()).toContain('forgiving about typos')
    await row(page, 's05').hover()
    await page.waitForTimeout(600)
    expect(await page.locator('.og-tooltip').count()).toBe(0)

    // The same graph in the light theme.
    await page.mouse.move(2, 2)
    await page.evaluate("document.documentElement.dataset.theme = 'light'")
    await page.waitForTimeout(300)
    console.log(await app.screenshot('graph-gallery-light'))

    // Without the date column the messages get the room. There is no author column: hovering a
    // commit's avatar says who wrote it.
    await page.getByRole('button', { name: 'Date' }).click()
    await expect.poll(() => page.locator('.og-graph-row__date').count()).toBe(0)
    await row(page, 's05').getByTestId('graph-node').hover()
    await page.locator('.og-tooltip').waitFor()
    expect(await page.locator('.og-tooltip').innerText()).toMatch(/^Mary Jackson <.+@.+>\nAuthored /)
    await page.waitForTimeout(150)
    console.log(await app.screenshot('graph-gallery-compact'))
  })
})

test('commit graph scrolls a long history', async () => {
  await withGraph(async (app) => {
    const { page } = app
    await page.getByRole('button', { name: '5,000 commits' }).click()
    await row(page, 'c04999').waitFor()
    // Only the rows on screen are in the document.
    const rendered = () => page.getByTestId('graph-row').count()
    expect(await rendered()).toBeLessThan(60)
    await row(page, 'c04999').click()

    // Scrolling stays cheap all the way down: the document never holds more than a screen of rows.
    const centre = await aboveBottom(page, 400)
    await page.mouse.move(centre.x, centre.y)
    const started = Date.now()
    for (let step = 0; step < 40; step++) await page.mouse.wheel(0, 600)
    await page.waitForTimeout(300)
    console.log(`40 wheel steps over 5,000 commits: ${Date.now() - started} ms, ${await rendered()} rows rendered`)
    expect(await rendered()).toBeLessThan(60)
    console.log(await app.screenshot('graph-gallery-long'))

    // Reaching the end asks for more history once; staying there does not ask again.
    await page.keyboard.press('End')
    await expect.poll(() => selection(page)).toBe('c00000')
    await row(page, 'c00000').waitFor()
    await expect.poll(() => lastEvent(page)).toBe('load more #1')
    await page.mouse.move(centre.x, centre.y)
    for (let step = 0; step < 5; step++) await page.mouse.wheel(0, 600)
    await page.waitForTimeout(200)
    expect(await lastEvent(page)).toBe('load more #1')

    // Leaving and coming back is a new gesture, so it asks again.
    await page.keyboard.press('Home')
    await expect.poll(() => selection(page)).toBe('c04999')
    await page.getByTestId('graph-wip').waitFor()
    await page.keyboard.press('End')
    await expect.poll(() => lastEvent(page)).toBe('load more #2')
  })
})

test('commit graph context menus', async () => {
  await withGraph(async (app) => {
    const { page } = app

    // A right click on a row reports the commit and where it happened. (A row that is on screen:
    // scrolling to one would reach the end of the history and log a `load more` as well.)
    await row(page, 'm14').click({ button: 'right' })
    await expect.poll(() => lastEvent(page)).toMatch(/^context m14 at \d+, \d+$/)

    // A right click on a branch label goes to the branch menu instead.
    await label(page, 'm20', 'main').click({ button: 'right' })
    await expect.poll(() => lastEvent(page)).toBe('branch context main on m20')

    // The WIP row is not a commit, and neither is the space below the last row.
    await wip(page).click({ button: 'right' })
    await expect.poll(() => lastEvent(page)).toMatch(/^context none at /)
    await page.setViewportSize({ width: 1440, height: 1400 })
    await row(page, 'm01').waitFor()
    const empty = await aboveBottom(page, 50)
    await page.mouse.click(empty.x, empty.y, { button: 'right' })
    await expect.poll(() => lastEvent(page)).toMatch(/^context none at /)
    await page.mouse.move(2, 2)
    await page.waitForTimeout(300)
    console.log(await app.screenshot('graph-gallery-tall'))
  })
})

test('commit graph drag and drop', async () => {
  await withGraph(async (app) => {
    const { page } = app

    // Dragging a commit onto another row. Nothing happens within a few pixels of the press.
    const from = await messagePoint(page, 's06')
    const onto = await messagePoint(page, 'm20')
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x + 3, from.y)
    expect(await page.locator('.og-commit-graph__ghost').count()).toBe(0)
    await page.mouse.move(from.x + 14, from.y + 4)
    await page.locator('.og-commit-graph__ghost').waitFor()
    expect(await page.locator('.og-commit-graph__ghost').innerText()).toBe('Highlight matches in the results')
    await page.mouse.move(onto.x, onto.y, { steps: 6 })
    await row(page, 'm20').and(page.locator('.og-graph-row--drop')).waitFor()
    await page.mouse.move(onto.x - 20, onto.y, { steps: 4 })
    await page.waitForTimeout(200)
    console.log(await app.screenshot('graph-gallery-drag'))
    await page.mouse.up()
    await expect.poll(() => lastEvent(page)).toBe('drop commit s06 onto commit m20')
    expect(await page.locator('.og-commit-graph__ghost').count()).toBe(0)

    // A secondary button never starts a drag.
    await page.mouse.move(from.x, from.y)
    await page.mouse.down({ button: 'right' })
    await page.mouse.move(from.x + 40, from.y + 40, { steps: 4 })
    expect(await page.locator('.og-commit-graph__ghost').count()).toBe(0)
    await page.mouse.up({ button: 'right' })
    await expect.poll(() => lastEvent(page)).toMatch(/^context /)

    // Pressing a label and letting go is a plain click.
    await label(page, 'm20', 'main').click()
    await expect.poll(() => selection(page)).toBe('m20')

    // Dragging near the bottom edge keeps the list scrolling.
    const start = await messagePoint(page, 's06')
    const edge = await aboveBottom(page, 12)
    await beginDrag(page, start)
    await page.mouse.move(edge.x, edge.y, { steps: 6 })
    await row(page, 'm01').waitFor({ timeout: 10_000 })
    expect(await page.locator('.og-commit-graph__ghost').count()).toBe(1)
    await page.mouse.up()
    await page.mouse.move(2, 2)

    // A release over empty space is not a drop.
    await page.setViewportSize({ width: 1440, height: 1400 })
    await row(page, 'm01').waitFor()
    const before = await lastEvent(page)
    const loose = await messagePoint(page, 's06')
    await beginDrag(page, loose)
    const blank = await aboveBottom(page, 50)
    await page.mouse.move(blank.x, blank.y, { steps: 6 })
    expect(await page.locator('.og-graph-row--drop').count()).toBe(0)
    await page.mouse.up()
    expect(await lastEvent(page)).toBe(before)

    // A branch label drags its branch: onto a row, and onto another label.
    const main = await labelPoint(page, 'm20', 'main')
    await beginDrag(page, main)
    await page.locator('.og-graph-ref--floating').waitFor()
    expect(await page.locator('.og-graph-ref--floating').innerText()).toBe('main')
    const s05 = await messagePoint(page, 's05')
    await page.mouse.move(s05.x, s05.y, { steps: 6 })
    await page.mouse.up()
    await expect.poll(() => lastEvent(page)).toBe('drop branch main on m20 onto commit s05')

    const s04 = await messagePoint(page, 's04')
    const search = await labelPoint(page, 's07', 'feature/search')
    await beginDrag(page, s04)
    await page.mouse.move(search.x, search.y, { steps: 6 })
    await label(page, 's07', 'feature/search').and(page.locator('.og-graph-ref--drop')).waitFor()
    await page.waitForTimeout(200)
    console.log(await app.screenshot('graph-gallery-drag-label'))
    await page.mouse.up()
    await expect.poll(() => lastEvent(page)).toBe('drop commit s04 onto branch feature/search on s07')
  })
})

test('commit graph branch and tag column', async () => {
  await withGraph(async (app) => {
    const { page } = app
    // Labels come first, then the graph, then the messages, under headings of their own.
    const header = page.getByTestId('commit-graph-header')
    expect(await header.innerText()).toMatch(/Branch \/ Tag\s+Graph\s+Commit message/i)
    const mainLabel = await label(page, 'm20', 'main').boundingBox()
    const message = await row(page, 'm20').locator('.og-graph-row__message').boundingBox()
    if (!mainLabel || !message) throw new Error('row m20 is not on screen')
    expect(mainLabel.x).toBeLessThan(message.x)

    // A local branch and its remote copy at the same commit share a label.
    expect(await label(page, 'm20', 'main').getByTestId('ref-remote').count()).toBe(1)
    expect(await label(page, 'm20', 'origin/main').count()).toBe(0)

    // What does not fit is folded into a count, which lists it when hovered.
    const more = row(page, 'm20').getByTestId('ref-more')
    expect(await more.innerText()).toMatch(/^\+\d$/)
    expect(await label(page, 'm20', 'v1.1.0-rc.1').isVisible()).toBe(false)
    // Hovering the labels that are shown does not open the list; hovering the count does.
    await label(page, 'm20', 'main').hover()
    await page.waitForTimeout(100)
    expect(await label(page, 'm20', 'v1.1.0-rc.1').isVisible()).toBe(false)
    await more.hover()
    await label(page, 'm20', 'v1.1.0-rc.1').waitFor()
    // The list stays open on the way down to it, and its labels are labels like any other.
    await label(page, 'm20', 'release/1.1').hover()
    await page.waitForTimeout(150)
    console.log(await app.screenshot('graph-gallery-refs-hover'))
    await label(page, 'm20', 'release/1.1').click({ button: 'right' })
    await expect.poll(() => lastEvent(page)).toBe('branch context release/1.1 on m20')
    await page.mouse.move(2, 2)

    // Dragging the column's edge widens it until everything fits, and moves the messages along.
    const handle = await page.getByTestId('graph-refs-resize').boundingBox()
    if (!handle) throw new Error('the resize handle is not on screen')
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
    await page.mouse.down()
    await page.mouse.move(handle.x + 220, handle.y + handle.height / 2, { steps: 6 })
    await page.mouse.up()
    await expect.poll(() => more.count()).toBe(0)
    expect(await label(page, 'm20', 'v1.1.0-rc.1').isVisible()).toBe(true)
    const moved = await row(page, 'm20').locator('.og-graph-row__message').boundingBox()
    expect(moved!.x - message.x).toBeGreaterThan(200)
    await page.mouse.move(2, 2)
    await page.waitForTimeout(150)
    console.log(await app.screenshot('graph-gallery-refs-wide'))

    // A double click puts it back.
    await page.getByTestId('graph-refs-resize').dblclick()
    await expect.poll(() => more.count()).toBe(1)
  })
})
