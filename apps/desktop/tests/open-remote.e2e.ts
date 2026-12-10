import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

describe('opening a remote in the browser', () => {
  test('opens a GitHub remote from its context menu and row button, and hides the action for local remotes', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# demo\n')
      f.commit('Initial commit')
      f.git(['remote', 'add', 'origin', 'git@github.com:octocat/demo.git'])
      f.git(['remote', 'add', 'local', '/tmp/local-bare.git'])
    })

    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()

    const origin = page.locator('.og-remote__header', { hasText: 'origin' })
    await origin.waitFor()

    // Right-click origin and open in browser.
    await origin.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open in browser' }).click()

    const openedLinksPath = path.join(app.userDataDir, 'opened-links.txt')
    await waitFor(
      () => fs.readFile(openedLinksPath, 'utf8').catch(() => ''),
      (content) => content === 'https://github.com/octocat/demo\n',
      'origin repository URL to open externally from context menu',
    )

    // Hover origin and click the quick-open icon button.
    await origin.hover()
    await page.getByRole('button', { name: 'Open origin in browser', exact: true }).click()
    await waitFor(
      () => fs.readFile(openedLinksPath, 'utf8').catch(() => ''),
      (content) => content === 'https://github.com/octocat/demo\nhttps://github.com/octocat/demo\n',
      'origin repository URL to open externally from hover button',
    )

    // A local-path remote has no web URL, so Open in browser is omitted.
    const local = page.locator('.og-remote__header', { hasText: 'local' })
    await local.waitFor()
    await local.click({ button: 'right' })
    await page.getByRole('menuitem', { name: /Remove local/ }).waitFor()
    expect(await page.getByRole('menuitem', { name: 'Open in browser' }).count()).toBe(0)
  })
})
