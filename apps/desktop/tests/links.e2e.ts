import { promises as fs } from 'node:fs'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures, type Fixture } from './fixture'
import { ensureSectionOpen, launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

type Page = LaunchedApp['page']

const ADDRESS = 'https://github.com/octocat/demo.git'
const LINK = 'opengit://repo?url=https%3A%2F%2Fgithub.com%2Foctocat%2Fdemo.git'

/** A repository that is reached at ADDRESS, so that a link names it. */
async function repository(): Promise<{ fixture: Fixture; base: string; tip: string }> {
  const shas: { base: string; tip: string } = { base: '', tip: '' }
  const fixture = await createFixture(async (f) => {
    await f.write('README.md', '# demo\n')
    shas.base = f.commit('Base', '2026-11-01T10:00:00Z')
    await f.write('a.txt', 'a\n')
    shas.tip = f.commit('Add a', '2026-11-01T11:00:00Z')
    f.git(['branch', 'feature/login', 'main'])
    f.git(['tag', 'v1.0.0', 'main'])
    // By name only: nothing here reaches GitHub.
    f.git(['remote', 'add', 'origin', ADDRESS])
  })
  return { fixture, ...shas }
}

async function open(options: Parameters<typeof launchApp>[0] = {}): Promise<LaunchedApp> {
  app = await launchApp(options)
  await app.page.getByTestId('welcome-view').or(app.page.getByTestId('repo-view')).first().waitFor()
  return app
}

/** Stand in for the clipboard, and read it. */
async function clipboard(page: Page): Promise<() => Promise<string | undefined>> {
  await page.evaluate(() => {
    const holder = window as unknown as { copied?: string }
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => void (holder.copied = text), readText: async () => '' },
      configurable: true,
    })
  })
  return () => page.evaluate(() => (window as unknown as { copied?: string }).copied)
}

describe('deep links', () => {
  test('copies the link to a commit, a branch and a tag, and a link opens the repository on what it names', { timeout: 90_000 }, async () => {
    const { fixture, base, tip } = await repository()
    const profile = fixture.path('profile')
    await fs.mkdir(profile, { recursive: true })
    // Opened by its real path, as the recent repositories are kept.
    app = await launchApp({ openPath: await fs.realpath(fixture.dir), userDataDir: profile })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()
    const copied = await clipboard(page)

    // Each of the three has a link, from its menu.
    await page.locator(`[data-testid="graph-row"][data-sha="${tip}"]`).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy link to the commit' }).click()
    expect(await copied()).toBe(`${LINK}&commit=${tip}`)
    await page.keyboard.press('Escape')
    await page.locator('[data-branch="feature/login"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy link to the branch' }).click()
    expect(await copied()).toBe(`${LINK}&branch=feature%2Flogin`)
    await page.keyboard.press('Escape')
    await ensureSectionOpen(page, 'tags')
    await page.locator('[data-tag="v1.0.0"]').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy link to the tag' }).click()
    expect(await copied()).toBe(`${LINK}&tag=v1.0.0`)
    await page.keyboard.press('Escape')
    await app.close()
    app = null

    // Opened afterwards from a link to its earlier commit, the repository is found among those opened before.
    app = await open({ userDataDir: profile, link: `${LINK}&commit=${base}` })
    await app.page.locator('[data-tab-id^="repo:"][aria-selected="true"]').waitFor()
    expect(await app.page.getByTestId('commit-title').innerText()).toContain(base.slice(0, 7))
    await app.close()
    app = null

    // A link to a branch shows its tip.
    app = await open({ userDataDir: profile, link: `${LINK}&branch=feature%2Flogin` })
    await app.page.locator('[data-tab-id^="repo:"][aria-selected="true"]').waitFor()
    await expect.poll(() => app!.page.getByTestId('commit-title').innerText()).toContain(tip.slice(0, 7))
    await app.close()
    app = null

    // So does a link with the same address written the other way: the tag is at the tip too.
    app = await open({ userDataDir: profile, link: `opengit://repo?url=${encodeURIComponent('git@github.com:octocat/demo.git')}&tag=v1.0.0` })
    await app.page.locator('[data-tab-id^="repo:"][aria-selected="true"]').waitFor()
    await expect.poll(() => app!.page.getByTestId('commit-title').innerText()).toContain(tip.slice(0, 7))
  })

  test('offers to clone a repository that was never opened, with the address filled in', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# elsewhere\n')
    })
    const profile = fixture.path('profile')
    await fs.mkdir(profile, { recursive: true })
    const { page } = await open({ userDataDir: profile, link: `${LINK}&commit=1a2b3c4` })
    const dialog = page.getByRole('dialog')
    await dialog.getByText('Clone a repository').waitFor()
    expect(await dialog.getByLabel('URL', { exact: true }).inputValue()).toBe(ADDRESS)
    // Left alone, nothing is opened.
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await dialog.waitFor({ state: 'detached' })
    expect(await page.locator('[data-tab-id^="repo:"]').count()).toBe(0)
  })

  test('asks which copy to show a link in, when more than one was opened before', async () => {
    const first = await repository()
    // A second copy of the same repository, reached by the other spelling of its address.
    const second = await repository()
    second.fixture.git(['remote', 'set-url', 'origin', 'git@github.com:octocat/demo.git'])
    const profile = first.fixture.path('profile')
    await fs.mkdir(profile, { recursive: true })
    for (const { fixture } of [first, second]) {
      app = await launchApp({ openPath: await fs.realpath(fixture.dir), userDataDir: profile })
      await app.page.getByTestId('repo-view').waitFor()
      await app.page.getByTestId('graph-row').first().waitFor()
      await app.close()
      app = null
    }
    const { page } = await open({ userDataDir: profile, link: `${LINK}&commit=${first.base}` })
    const choose = page.getByRole('dialog')
    await choose.getByText('Which copy of the repository?').waitFor()
    await choose.getByRole('button', { name: 'Open' }).click()
    await page.getByTestId('commit-title').waitFor()
    expect(await page.getByTestId('commit-title').innerText()).toContain(first.base.slice(0, 7))
  })
})
