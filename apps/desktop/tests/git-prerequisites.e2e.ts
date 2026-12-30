import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { GIT_DOWNLOAD_URL, gitInstallGuidance } from '../src/shared/gitStatus'
import { cleanupFixtures, createFixture } from './fixture'
import { launchApp, openBotsWindow } from './harness'

afterAll(cleanupFixtures)

const REAL_GIT = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })
  .trim()
  .split(/\r?\n/)[0]!

test('missing Git shows non-dismissible banner, guards actions, keeps non-Git views usable, and recovers live via Preferences', async () => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-missing-git-'))
  const newRepoDir = path.join(scratch, 'new-repo')
  await fs.mkdir(newRepoDir)
  const app = await launchApp({
    env: { OPENGIT_TEST_NO_SYSTEM_GIT: '1' },
    mockClipboard: true,
    picks: [REAL_GIT, newRepoDir],
  })
  try {
    const { page, userDataDir } = app
    await page.getByTestId('welcome-view').waitFor()

    const banner = page.getByTestId('git-prerequisite-banner')
    await banner.waitFor()
    expect(await banner.getAttribute('data-git-status')).toBe('missing')
    // Non-dismissible: no close/dismiss button inside the banner.
    expect(await banner.getByRole('button', { name: /dismiss|close/i }).count()).toBe(0)

    // Download link opens the official Git downloads URL.
    await page.getByTestId('git-banner-download').click()
    await expect
      .poll(async () => fs.readFile(path.join(userDataDir, 'opened-links.txt'), 'utf8').catch(() => ''))
      .toContain(GIT_DOWNLOAD_URL)

    // Copy button writes the platform install command to the clipboard.
    const expectedCommand = gitInstallGuidance(process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux').command
    await page.getByTestId('git-banner-copy-cmd').click()
    const clipboard = await page.evaluate(() => window.opengit.invoke<string>('app.readClipboardText', []))
    expect(clipboard).toEqual({ ok: true, value: expectedCommand })

    // Guarded actions show clear guidance instead of spawn git ENOENT or false "Not a Git repository".
    await page.getByRole('button', { name: /Create a repository/i }).click()
    const alert = page.locator('.og-toasts [role="alert"]').first()
    await alert.waitFor()
    const alertText = (await alert.textContent()) ?? ''
    expect(alertText).toContain('Git is not installed')
    expect(alertText).not.toMatch(/spawn git ENOENT/i)
    expect(alertText).not.toMatch(/Not a Git repository/i)

    // Open a repository is guarded as well.
    await page.getByRole('button', { name: /Open a repository/i }).click()
    await expect
      .poll(async () => (await page.locator('.og-toasts').textContent()) ?? '')
      .toContain('cannot open a repository')
    const toastsText = (await page.locator('.og-toasts').textContent()) ?? ''
    expect(toastsText).not.toMatch(/spawn git ENOENT/i)
    expect(toastsText).not.toMatch(/Not a Git repository/i)

    // Non-Git views remain usable: About, Activity log, Bots.
    await page.getByTestId('status-version').click()
    const aboutTable = page.getByTestId('about-application-table')
    await aboutTable.waitFor()
    expect(await aboutTable.textContent()).toContain('Not found')
    await page.keyboard.press('Escape')

    await page.getByRole('button', { name: 'Activity log' }).click()
    await page.getByTestId('activity-view').waitFor()
    await page.getByRole('tab', { name: /Activity log/i }).getByRole('button', { name: /Close/i }).click()

    const botsPage = await openBotsWindow(app, { trigger: 'welcome' })
    await botsPage.getByTestId('bots-pane').waitFor()

    // Choose Git executable… opens Preferences › Git with live missing status.
    await page.getByTestId('git-banner-choose').click()
    await page.getByTestId('preferences-git').waitFor()
    expect(await page.getByTestId('preferences-git-status').textContent()).toContain('Git not found')

    // Picking a valid Git executable clears the banner live without restarting.
    await page.getByRole('button', { name: 'Browse for a file' }).click()
    await expect.poll(() => banner.count()).toBe(0)
    expect(await page.getByTestId('preferences-git-status').textContent()).toMatch(/git version \d+\.\d+/)

    // About updates live too.
    await page.getByTestId('status-version').click()
    await page.getByTestId('about-application-table').waitFor()
    expect(await page.getByTestId('about-application-table').textContent()).toMatch(/git version \d+\.\d+/)
    await page.keyboard.press('Escape')

    // Return to Welcome screen and verify Create a repository now succeeds.
    await page.getByRole('tab', { name: /Preferences/i }).getByRole('button', { name: /Close/i }).click()
    await page.getByRole('button', { name: /Create a repository/i }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Create repository', exact: true }).click()
    const realRepoDir = await fs.realpath(newRepoDir)
    await page.locator(`[data-tab-id="repo:${realRepoDir}"]`).waitFor()
    await page.getByTestId('repo-view').waitFor()
  } finally {
    await app.close()
    await fs.rm(scratch, { recursive: true, force: true })
  }
})

test('invalid custom gitPath skips tab restore without error flood and recovers via Re-check', async () => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-invalid-git-'))
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-invalid-git-profile-'))
  const repoA = await createFixture()
  const repoB = await createFixture()
  const wrapperPath = path.join(scratch, process.platform === 'win32' ? 'custom-git.cmd' : 'custom-git')

  await fs.writeFile(
    path.join(userDataDir, 'settings.json'),
    JSON.stringify({ gitPath: wrapperPath, reopenLastTabs: true }, null, 2),
  )
  await fs.writeFile(
    path.join(userDataDir, 'open-tabs.json'),
    JSON.stringify({ repoPaths: [repoA.dir, repoB.dir], activeTab: { kind: 'repo', repoPath: repoA.dir } }, null, 2),
  )

  const app = await launchApp({ userDataDir })
  try {
    const { page } = app
    const banner = page.getByTestId('git-prerequisite-banner')
    await banner.waitFor()
    expect(await banner.getAttribute('data-git-status')).toBe('invalid-custom-path')

    // Startup tab restore must not emit a flood of "Not a Git repository" toasts.
    const toastText = (await page.locator('.og-toasts').textContent()) ?? ''
    expect(toastText).not.toContain('Not a Git repository')

    // Install a valid executable at wrapperPath and click Re-check.
    if (process.platform === 'win32') {
      await fs.writeFile(wrapperPath, `@echo off\r\n"${REAL_GIT}" %*\r\n`)
    } else {
      await fs.writeFile(wrapperPath, `#!/bin/sh\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 })
    }
    await page.getByTestId('git-banner-recheck').click()
    await expect.poll(() => banner.count()).toBe(0)
  } finally {
    await app.close()
    await fs.rm(scratch, { recursive: true, force: true })
    await fs.rm(userDataDir, { recursive: true, force: true })
  }
})

test('unsupported Git version (< 2.31.0) shows warning banner and clears when custom path is cleared', async () => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-old-git-'))
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-old-git-profile-'))
  const oldGit = path.join(scratch, process.platform === 'win32' ? 'old-git.cmd' : 'old-git')

  if (process.platform === 'win32') {
    await fs.writeFile(oldGit, '@echo off\r\necho git version 2.25.1\r\n')
  } else {
    await fs.writeFile(oldGit, '#!/bin/sh\necho "git version 2.25.1"\n', { mode: 0o755 })
  }
  await fs.writeFile(path.join(userDataDir, 'settings.json'), JSON.stringify({ gitPath: oldGit }, null, 2))

  const app = await launchApp({ userDataDir })
  try {
    const { page } = app
    const banner = page.getByTestId('git-prerequisite-banner')
    await banner.waitFor()
    expect(await banner.getAttribute('data-git-status')).toBe('unsupported-version')
    const bannerText = (await banner.textContent()) ?? ''
    expect(bannerText).toContain('2.25.1')
    expect(bannerText).toContain('2.31.0')

    await page.getByTestId('git-banner-choose').click()
    await page.getByTestId('preferences-git').waitFor()
    await page.getByTestId('preferences-git-clear').click()
    await expect.poll(() => banner.count()).toBe(0)
  } finally {
    await app.close()
    await fs.rm(scratch, { recursive: true, force: true })
    await fs.rm(userDataDir, { recursive: true, force: true })
  }
})
