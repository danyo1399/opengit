import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

async function twoRemoteCommits(): Promise<Fixture> {
  return createFixture(async (f) => {
    await f.write('base.txt', 'base\n')
    f.commit('Base', '2026-11-01T09:00:00Z')
    f.git(['init', '--bare', '-q', '-b', 'main', f.path('origin.git')])
    f.git(['init', '--bare', '-q', '-b', 'main', f.path('upstream.git')])
    f.git(['remote', 'add', 'origin', f.path('origin.git')])
    f.git(['remote', 'add', 'upstream', f.path('upstream.git')])
    f.git(['push', '-q', '-u', 'origin', 'main'])
    f.git(['push', '-q', 'upstream', 'main'])
    await f.write('a.txt', 'a\n')
    f.commit('Add a', '2026-11-01T10:00:00Z')
  })
}

async function open(fixture: Fixture): Promise<LaunchedApp> {
  app = await launchApp({ openPath: fixture.dir })
  await app.page.getByTestId('repo-view').waitFor()
  await app.page.getByTestId('graph-row').first().waitFor()
  return app
}

describe('context menu type-to-filter', () => {
  test('filters items by typing multi-word queries, highlights matches, and runs on Enter', async () => {
    const fixture = await twoRemoteCommits()
    const tipSha = fixture.git(['rev-parse', 'main']).trim()
    const { page } = await open(fixture)

    await page.evaluate(() => {
      const holder = window as unknown as { copied?: string }
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (text: string) => void (holder.copied = text), readText: async () => '' },
        configurable: true,
      })
    })
    const copied = () => page.evaluate(() => (window as unknown as { copied?: string }).copied)

    await page.locator('[data-ref-kind="local"][data-ref-name="main"]').click({ button: 'right' })
    await page.getByRole('menu').waitFor()

    // Typing a multi-word query with Space appends the space instead of triggering an item prematurely.
    await page.keyboard.type('copy sha')

    const filterBar = page.getByTestId('menu-filter')
    await filterBar.waitFor()
    expect(await filterBar.locator('.og-menu__filter-query').textContent()).toBe('copy sha')

    const activeItem = page.locator('.og-menu__item--active')
    await activeItem.waitFor()
    expect(await activeItem.innerText()).toBe('Copy commit sha')
    expect(await activeItem.locator('mark.og-menu__match').allTextContents()).toEqual(['Copy', 'sha'])

    await page.keyboard.press('Enter')
    await expect.poll(() => page.getByRole('menu').count()).toBe(0)
    expect(await copied()).toBe(tipSha)
  })

  test('shows empty state on non-matching query, restores on Backspace, and clears on first Escape', async () => {
    const fixture = await twoRemoteCommits()
    const { page } = await open(fixture)

    await page.locator('[data-ref-kind="local"][data-ref-name="main"]').click({ button: 'right' })
    await page.getByRole('menu').waitFor()

    await page.keyboard.type('pullz')
    await page.getByText('No matching items').waitFor()
    expect(await page.locator('.og-menu__filter--empty').count()).toBe(1)

    await page.keyboard.press('Backspace')
    await page.getByRole('menuitem', { name: 'Pull', exact: true }).waitFor()
    expect(await page.locator('.og-menu__filter--empty').count()).toBe(0)
    expect(await page.locator('.og-menu__item--active').innerText()).toBe('Pull')

    // First Escape clears the filter while keeping the menu open.
    await page.keyboard.press('Escape')
    expect(await page.getByTestId('menu-filter').count()).toBe(0)
    await page.getByRole('menuitem', { name: 'Push', exact: true }).waitFor()

    // Second Escape closes the menu.
    await page.keyboard.press('Escape')
    expect(await page.getByRole('menu').count()).toBe(0)
  })

  test('filters independently inside an open submenu', async () => {
    const fixture = await twoRemoteCommits()
    const { page } = await open(fixture)

    await page.locator('[data-ref-kind="local"][data-ref-name="main"]').click({ button: 'right' })
    await page.getByRole('menu').waitFor()

    await page.keyboard.type('set up')
    expect(await page.locator('.og-menu__item--active').innerText()).toBe('Set upstream')

    await page.keyboard.press('ArrowRight')
    const menus = page.getByRole('menu')
    await expect.poll(() => menus.count()).toBe(2)

    await page.keyboard.type('upst')
    const submenu = menus.nth(1)
    expect(await submenu.getByTestId('menu-filter').locator('.og-menu__filter-query').textContent()).toBe('upst')
    expect(await submenu.getByRole('menuitem').count()).toBe(1)
    expect(await submenu.locator('.og-menu__item--active').innerText()).toBe('upstream/main')

    await page.keyboard.press('Enter')
    await expect.poll(() => page.getByRole('menu').count()).toBe(0)
    await waitFor(
      () => fixture.git(['rev-parse', '--abbrev-ref', 'main@{upstream}']).trim(),
      (upstream) => upstream === 'upstream/main',
      'main upstream to switch to upstream/main',
    )
  })

  test('does not leak typed filter characters into a previously focused input', async () => {
    const fixture = await twoRemoteCommits()
    const { page } = await open(fixture)

    const search = page.getByRole('textbox', { name: 'Search commits' })
    await search.click()
    await search.fill('Add a')
    expect(await search.inputValue()).toBe('Add a')

    const mainLabel = page.locator('[data-ref-kind="local"][data-ref-name="main"]')
    await mainLabel.waitFor()
    await mainLabel.click({ button: 'right' })
    await page.getByRole('menu').waitFor()

    await page.keyboard.type('pull')
    expect(await page.getByTestId('menu-filter').locator('.og-menu__filter-query').textContent()).toBe('pull')
    expect(await search.inputValue()).toBe('Add a')
  })
})
