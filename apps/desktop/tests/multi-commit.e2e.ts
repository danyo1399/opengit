import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

const MAC = process.platform === 'darwin'
/** The key that adds a commit to the selection without replacing it. */
const TOGGLE = MAC ? 'Meta' : 'Control'

describe('several commits selected', () => {
  test('the right panel lists them and the files changed across them', async () => {
    const shas: Record<string, string> = {}
    const fixture = await createFixture(async (f) => {
      await f.write('base.txt', 'base\n')
      shas.base = f.commit('Base', '2026-11-01T09:00:00Z')
      await f.write('a.txt', 'a\n')
      shas.a = f.commit('Add a', '2026-11-01T10:00:00Z')
      await f.write('b.txt', 'b\n')
      shas.b = f.commit('Add b', '2026-11-01T11:00:00Z')
      await f.write('c.txt', 'c\n')
      shas.c = f.commit('Add c', '2026-11-01T12:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = await app
    await page.getByTestId('repo-view').waitFor()
    const row = (name: string) => page.locator(`[data-testid="graph-row"][data-sha="${shas[name]}"]`)
    const panel = page.getByTestId('multi-commit-details')
    const changed = () => panel.locator('[data-file]').evaluateAll((rows) => rows.map((item) => item.getAttribute('data-file')).join(','))
    await row('c').waitFor()

    // Selecting with a modifier opens the panel once there are several, with the newest first.
    await row('a').click({ modifiers: [TOGGLE] })
    await row('b').click({ modifiers: [TOGGLE] })
    await panel.waitFor()
    expect(await page.getByTestId('multi-commit-title').innerText()).toBe('2 commits selected')
    const cards = panel.getByTestId('multi-commit-card')
    expect(await cards.evaluateAll((items) => items.map((item) => item.getAttribute('data-sha')))).toEqual([shas.b, shas.a])
    await expect.poll(changed).toBe('a.txt,b.txt')
    expect(await page.getByTestId('multi-commit-gap').count()).toBe(0)

    // Commits that are not consecutive bring in the ones between them, and the panel says so.
    await row('b').click({ modifiers: [TOGGLE] })
    await row('c').click({ modifiers: [TOGGLE] })
    await expect.poll(changed).toBe('a.txt,b.txt,c.txt')
    await page.getByTestId('multi-commit-gap').waitFor()

    // A file opens the combined diff over the graph.
    await panel.locator('[data-file="b.txt"]').click()
    await expect.poll(() => page.getByTestId('diff-title').innerText()).toContain('2 commits')

    // A card shows only that commit.
    await cards.filter({ hasText: 'Add a' }).click()
    await page.getByTestId('commit-details').waitFor()
    expect(await page.getByTestId('commit-title').innerText()).toContain(shas.a.slice(0, 7))
  })

  test('copies all selected commit hashes from the context menu and the multi-commit panel in graph order', async () => {
    const shas: Record<string, string> = {}
    const fixture = await createFixture(async (f) => {
      await f.write('base.txt', 'base\n')
      shas.base = f.commit('Base', '2026-11-01T09:00:00Z')
      await f.write('a.txt', 'a\n')
      shas.a = f.commit('Add a', '2026-11-01T10:00:00Z')
      await f.write('b.txt', 'b\n')
      shas.b = f.commit('Add b', '2026-11-01T11:00:00Z')
      await f.write('c.txt', 'c\n')
      shas.c = f.commit('Add c', '2026-11-01T12:00:00Z')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page } = await app
    await page.getByTestId('repo-view').waitFor()
    const row = (name: string) => page.locator(`[data-testid="graph-row"][data-sha="${shas[name]}"]`)
    await row('c').waitFor()

    // Stand in for the clipboard so the test checks the copied text without touching the system clipboard.
    await page.evaluate(() => {
      const holder = window as unknown as { copied?: string }
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (text: string) => void (holder.copied = text), readText: async () => '' },
        configurable: true,
      })
    })
    const copied = () => page.evaluate(() => (window as unknown as { copied?: string }).copied)

    // Selecting older after newer still copies hashes in graph order (newest first).
    await row('c').click({ modifiers: [TOGGLE] })
    await row('a').click({ modifiers: [TOGGLE] })
    await row('a').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy 2 commit shas', exact: true }).click()
    await expect.poll(copied).toBe(`${shas.c}\n${shas.a}`)
    await page.getByText('2 commit shas copied').waitFor()

    // Shift-selecting a range of 3 commits copies all three from the panel button too.
    await row('a').click()
    await row('c').click({ modifiers: ['Shift'] })
    await page.getByTestId('multi-commit-details').waitFor()
    await page.getByTestId('multi-commit-copy-shas').click()
    await expect.poll(copied).toBe(`${shas.c}\n${shas.b}\n${shas.a}`)
    await page.getByText('3 commit shas copied').waitFor()
  })
})
