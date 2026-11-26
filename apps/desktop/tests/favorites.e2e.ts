import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

const MAC = process.platform === 'darwin'
/** The keys of the n-th favorite: Control+Command+n on a Mac; elsewhere Control+Alt+Shift+n, since Control+Alt+n is a terminal tab. */
const FAVORITE = (n: number) => (MAC ? `Control+Meta+${n}` : `Control+Alt+Shift+${n}`)
const real = async (fixture: Fixture) => fs.realpath(fixture.dir)

async function repository(message: string): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('README.md', `# ${message}\n`)
    f.commit(message)
  })
}

/** Open a second repository in a new tab, then come back to the welcome screen. */
async function welcome(page: LaunchedApp['page']): Promise<void> {
  await page.getByRole('tab', { name: 'Launchpad' }).click()
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByTestId('welcome-view').waitFor()
}

describe('favorite repositories', () => {
  test('keeps favorites above the recent repositories, opens them in order from the keyboard, and keeps them for next time', async () => {
    const first = await repository('First of the first')
    const second = await repository('First of the second')
    const profile = first.path('profile')
    await fs.mkdir(profile, { recursive: true })
    app = await launchApp({ openPath: first.dir, picks: [second.dir], userDataDir: profile })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('tab', { name: 'Launchpad' }).click()
    await page.getByRole('button', { name: 'New tab' }).click()
    await page.getByRole('button', { name: /Open a repository/ }).click()
    await page.locator(`[data-tab-id="repo:${await real(second)}"]`).waitFor()

    await welcome(page)
    const row = (fixture: Fixture) => page.locator(`[data-repo$="${path.basename(fixture.root)}/repo"]`)
    const star = (fixture: Fixture) => row(fixture).getByRole('button', { name: /favorites$/ })
    const favorites = () =>
      page
        .locator('section', { has: page.getByRole('heading', { name: 'Favorites' }) })
        .locator('[data-repo]')
        .evaluateAll((els) => els.map((element) => String(element.getAttribute('data-repo'))))
    // Nothing is a favorite until it is made one.
    expect(await page.getByRole('heading', { name: 'Favorites' }).count()).toBe(0)
    expect(await star(first).getAttribute('aria-pressed')).toBe('false')

    // Starred: listed under Favorites, and starred in both lists.
    await star(second).click()
    await page.getByRole('heading', { name: 'Favorites' }).waitFor()
    await star(first).click()
    // The one added last comes first, and is the first of the keyboard's favorites.
    await expect.poll(favorites).toEqual([await real(first), await real(second)])
    // Starred wherever they are listed: once under Favorites, once under the recent repositories.
    await expect.poll(() => page.locator('[data-repo] [aria-pressed="true"]').count()).toBe(4)

    // A click on a favorite shows its repository, in the tab that already has it.
    await page.locator('section', { has: page.getByRole('heading', { name: 'Favorites' }) }).locator(`[data-repo$="${path.basename(first.root)}/repo"] .og-recent`).click()
    await page.locator(`[data-tab-id="repo:${await real(first)}"][aria-selected="true"]`).waitFor()

    // The keyboard reaches them in the order they are listed, whichever tab is in front.
    await page.keyboard.press(FAVORITE(2))
    await page.locator(`[data-tab-id="repo:${await real(second)}"][aria-selected="true"]`).waitFor()
    await page.keyboard.press(FAVORITE(1))
    await page.locator(`[data-tab-id="repo:${await real(first)}"][aria-selected="true"]`).waitFor()
    // There is no third favorite: nothing happens.
    await page.keyboard.press(FAVORITE(3))
    await page.locator(`[data-tab-id="repo:${await real(first)}"][aria-selected="true"]`).waitFor()

    // Kept for next time.
    await app.close()
    app = null
    app = await launchApp({ userDataDir: profile })
    const again = app.page
    await again.getByTestId('repo-view').waitFor().catch(() => undefined)
    await welcome(again)
    await again.getByRole('heading', { name: 'Favorites' }).waitFor()
    expect(await again.locator('section', { has: again.getByRole('heading', { name: 'Favorites' }) }).locator('[data-repo]').count()).toBe(2)

    // The star takes one out again; so does its menu.
    await again.locator('[data-repo]', { hasText: path.basename(second.root) }).first().getByRole('button', { name: /favorites$/ }).click()
    await expect.poll(() => again.locator('section', { has: again.getByRole('heading', { name: 'Favorites' }) }).locator('[data-repo]').count()).toBe(1)
    const kept = again.locator('section', { has: again.getByRole('heading', { name: 'Favorites' }) }).locator('[data-repo]')
    await kept.locator('.og-recent').click({ button: 'right' })
    await again.getByRole('menuitem', { name: 'Remove from favorites' }).click()
    await again.getByRole('heading', { name: 'Favorites' }).waitFor({ state: 'detached' })
    // Both are still recent repositories, and still on disk.
    expect(await again.locator('section', { has: again.getByRole('heading', { name: 'Recent repositories' }) }).locator('[data-repo]').count()).toBe(2)
    expect(await first.exists('README.md')).toBe(true)
  })
})
