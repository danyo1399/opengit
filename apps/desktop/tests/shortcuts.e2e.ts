import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { createFixture, cleanupFixtures } from './fixture'
import { launchApp, openChanges, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
  await cleanupFixtures()
})

describe('keyboard shortcuts', () => {
  test('work, and the reference lists them', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await f.write('a.txt', 'one\ntwo\n')
    })
    app = await launchApp({ openPath: fixture.dir })
    const { page, screenshot } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // The reference filters as one types.
    await page.keyboard.press('ControlOrMeta+/')
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('heading', { name: 'Keyboard Shortcuts' }).waitFor()
    for (const group of ['Repo Actions', 'Navigation', 'Command Palette', 'UI']) {
      await dialog.getByRole('heading', { name: group, exact: true }).waitFor()
    }
    await screenshot('shortcuts-reference')
    await page.getByTestId('shortcuts-filter').fill('terminal tab')
    await expect.poll(() => dialog.locator('dl > div').count()).toBe(5)
    await page.keyboard.press('Escape')
    await expect.poll(() => dialog.count()).toBe(0)

    // Cmd+K shows the commit details panel, of the working tree's changes when no commit is selected, and hides it again.
    await page.locator('body').click({ position: { x: 1, y: 1 } })
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByTestId('commit-panel').waitFor()
    await page.keyboard.press('ControlOrMeta+k')
    await expect.poll(() => page.getByTestId('commit-panel').count()).toBe(0)

    // Cmd+J folds the left panel away and opens it again.
    await page.keyboard.press('ControlOrMeta+j')
    await page.getByTestId('left-rail').waitFor()
    await page.keyboard.press('ControlOrMeta+j')
    await expect.poll(() => page.getByTestId('left-rail').count()).toBe(0)

    // Cmd+Shift+M puts the cursor in the commit message; Cmd+Shift+S and U stage and unstage everything.
    await page.keyboard.press('ControlOrMeta+Shift+m')
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('commit-summary')
    await page.keyboard.press('ControlOrMeta+Shift+s')
    await page.locator('[data-testid="staged-files"] [data-file="a.txt"]').waitFor()
    await page.keyboard.press('ControlOrMeta+Shift+u')
    await page.locator('[data-testid="unstaged-files"] [data-file="a.txt"]').waitFor()

    // Cmd+Shift+Return in the message stages everything and commits it.
    await page.getByTestId('commit-summary').fill('Second')
    await page.getByTestId('commit-summary').press('ControlOrMeta+Shift+Enter')
    await page.getByTestId('graph-row').filter({ hasText: 'Second' }).waitFor()

    // Cmd+Shift+H finds a file to see its history; Cmd+W closes that view and leaves the tab.
    await page.keyboard.press('ControlOrMeta+Shift+h')
    const search = page.locator('.og-fuzzy__input')
    await expect.poll(() => search.getAttribute('placeholder')).toBe('Find a file to view its history or blame…')
    await search.pressSequentially('a.txt')
    await page.locator('.og-fuzzy__item', { hasText: 'a.txt' }).first().waitFor()
    await page.keyboard.press('Enter')
    await page.getByTestId('file-history').waitFor()
    await page.keyboard.press('ControlOrMeta+w')
    await expect.poll(() => page.getByTestId('file-history').count()).toBe(0)
    await page.getByTestId('repo-view').waitFor()

    // Cmd+Shift+A lists the open tabs.
    await page.keyboard.press('ControlOrMeta+Shift+a')
    await expect.poll(() => search.getAttribute('placeholder')).toBe('Switch to an open tab…')
    await page.locator('.og-fuzzy__item', { hasText: 'repo' }).first().waitFor()
  })

  test('Cmd+D opens the file on show in the diff tool chosen in the preferences', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('a.txt', 'one\n')
      f.commit('First', '2026-11-01T10:00:00Z')
      await f.write('a.txt', 'one\ntwo\n')
    })
    // A tool of git's config that writes down the two sides git hands it.
    const log = path.join(path.dirname(fixture.dir), 'diff-tool.log')
    fixture.git(['config', 'difftool.record.cmd', `{ cat "$LOCAL"; echo "|"; cat "$REMOTE"; } > "${log}"`])
    app = await launchApp({ openPath: fixture.dir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // The preferences list it with the tools git knows, and it is chosen there.
    await page.keyboard.press('ControlOrMeta+,')
    await page.getByTestId('preferences').waitFor()
    await page.locator('.og-pref__nav').getByRole('button', { name: 'Terminal and editor', exact: true }).click()
    const select = page.getByRole('combobox', { name: 'Diff tool' })
    await expect.poll(() => select.locator('option').allInnerTexts()).toContain('record')
    await select.selectOption('record')
    await page.locator('[data-tab-id^="repo:"]').first().click()

    await page.getByTestId('repo-view').waitFor()
    await openChanges(page)
    await page.locator('[data-testid="unstaged-files"] [data-file="a.txt"]').click()
    await page.getByTestId('diff-view').waitFor()
    await page.keyboard.press('ControlOrMeta+d')
    await expect.poll(() => fs.readFile(log, 'utf8').catch(() => ''), { timeout: 10_000 }).toBe('one\n|\none\ntwo\n')
  })
})
