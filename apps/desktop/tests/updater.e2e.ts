import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import type { UpdateState } from '../src/shared/types'
import { launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null

afterEach(async () => {
  await app?.close()
  app = null
})

describe('auto-updater shell and preferences', () => {
  test('reports disabled in dev E2E, exposes UI entry points, and persists app-wide updater.json across profiles', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-e2e-updater-'))
    try {
      app = await launchApp({ userDataDir })
      const { page, electron } = app
      await page.getByTestId('welcome-view').waitFor()

      const initialState = await page.evaluate(() => window.opengit.invoke<UpdateState>('app.getUpdateState', []))
      expect(initialState).toEqual({
        ok: true,
        value: { status: 'disabled', autoUpdate: true, receiveReleaseCandidates: false, disabledReason: 'dev' },
      })

      // Top-bar Update button is hidden while disabled/idle.
      expect(await page.getByTestId('update-button').count()).toBe(0)

      // Native app menu includes Check for Updates…
      const macMenuLabels = await electron.evaluate(({ Menu }) => {
        const appMenu = Menu.getApplicationMenu()!.items[0].submenu!.items.map((item) => item.label)
        const helpMenu = Menu.getApplicationMenu()!.items.find((item) => item.role === 'help')?.submenu?.items.map((item) => item.label) ?? []
        return { appMenu, helpMenu }
      })
      expect([...macMenuLabels.appMenu, ...macMenuLabels.helpMenu]).toContain('Check for Updates…')

      // TabBar hamburger menu includes Check for updates…
      await page.getByRole('button', { name: 'Application menu' }).click()
      await page.getByRole('menuitem', { name: 'Check for updates…' }).waitFor()
      await page.keyboard.press('Escape')

      // Command Palette includes Check for updates even with no repository open.
      await page.keyboard.press('ControlOrMeta+p')
      const search = page.locator('.og-fuzzy__input')
      await search.waitFor()
      await search.fill('Check for updates')
      await page.getByRole('option', { name: /Check for updates/i }).waitFor()
      await page.keyboard.press('Escape')

      // Preferences → General → Updates shows the disabled toggle and manual check button.
      await page.getByRole('button', { name: 'Preferences' }).click()
      await page.getByTestId('preferences-general').waitFor()

      const autoToggle = page.getByRole('switch', { name: 'Download updates automatically' })
      await autoToggle.waitFor()
      expect(await autoToggle.isDisabled()).toBe(true)
      await page.getByText('Automatic updates are disabled in development builds.').waitFor()

      const rcToggle = page.getByRole('switch', { name: 'Receive release candidates' })
      await rcToggle.waitFor()
      expect(await rcToggle.isDisabled()).toBe(true)
      await page.getByText('Release candidate updates are disabled in development builds.').waitFor()

      await page.getByRole('button', { name: 'Check for updates now' }).click()
      await page.locator('.og-toast', { hasText: 'Updates are disabled in development builds' }).waitFor()

      // App-wide updater.json persists and is shared across profiles.
      const createdProfile = await page.evaluate(() =>
        window.opengit.invoke('app.createProfile', [{ name: 'Work', authorName: 'Ada', email: 'ada@example.com', syncGitconfig: false }]),
      )
      expect(createdProfile).toMatchObject({ ok: true })

      const updated = await page.evaluate(() => window.opengit.invoke<UpdateState>('app.setAutoUpdate', [false]))
      expect(updated).toEqual({
        ok: true,
        value: { status: 'disabled', autoUpdate: false, receiveReleaseCandidates: false, disabledReason: 'dev' },
      })

      const rcUpdated = await page.evaluate(() => window.opengit.invoke<UpdateState>('app.setReceiveReleaseCandidates', [true]))
      expect(rcUpdated).toEqual({
        ok: true,
        value: { status: 'disabled', autoUpdate: false, receiveReleaseCandidates: true, disabledReason: 'dev' },
      })

      const persisted = JSON.parse(await fs.readFile(path.join(userDataDir, 'updater.json'), 'utf8'))
      expect(persisted).toEqual({ autoUpdate: false, receiveReleaseCandidates: true })

      await app.close()
      app = await launchApp({ userDataDir, profile: 'work' })
      await app.page.getByTestId('welcome-view').waitFor()
      const workState = await app.page.evaluate(() => window.opengit.invoke<UpdateState>('app.getUpdateState', []))
      expect(workState).toEqual({
        ok: true,
        value: { status: 'disabled', autoUpdate: false, receiveReleaseCandidates: true, disabledReason: 'dev' },
      })
    } finally {
      await app?.close()
      app = null
      await fs.rm(userDataDir, { recursive: true, force: true })
    }
  })

  test('shows a subtle release link by default when an update is available and switches to update button when one-click updates is enabled', async () => {
    app = await launchApp()
    const { page, electron, userDataDir } = app
    await page.getByTestId('welcome-view').waitFor()

    const broadcastUpdateState = async (payload: UpdateState) => {
      await electron.evaluate(({ BrowserWindow }, next) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send('opengit:event', 'update:state', next)
        }
      }, payload)
    }

    // Verify "One-click updates" defaults to off in Preferences > Preview features.
    await page.getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByRole('button', { name: 'Preview features' }).click()
    await page.getByTestId('preferences-preview-features').waitFor()
    const oneClickToggle = page.getByRole('switch', { name: 'One-click updates' })
    expect(await oneClickToggle.getAttribute('aria-checked')).toBe('false')

    // Simulate a background update check finding v0.9.0.
    const availableState: UpdateState = {
      status: 'available',
      autoUpdate: true,
      receiveReleaseCandidates: false,
      version: '0.9.0',
      releaseUrl: 'https://github.com/danyo1399/opengit/releases/tag/v0.9.0',
      userInitiated: false,
    }
    await broadcastUpdateState(availableState)

    // Subtle release link appears in the top bar without showing the update button or any dialog.
    const releaseLink = page.getByTestId('update-release-link')
    await releaseLink.waitFor()
    expect(await releaseLink.innerText()).toContain('v0.9.0 available')
    expect(await page.getByTestId('update-button').count()).toBe(0)
    expect(await page.getByRole('dialog').count()).toBe(0)

    // Clicking the subtle top-bar link opens the latest release URL directly without opening a dialog.
    await releaseLink.click()
    const openedLinksPath = path.join(userDataDir, 'opened-links.txt')
    await expect.poll(() => fs.readFile(openedLinksPath, 'utf8').catch(() => '')).toContain(
      'https://github.com/danyo1399/opengit/releases/tag/v0.9.0',
    )
    expect(await page.getByRole('dialog').count()).toBe(0)

    // Preferences > General > Updates shows the release link and disables automatic downloads with the preview-feature hint.
    await page.getByRole('button', { name: 'General', exact: true }).click()
    await page.getByTestId('preferences-general').waitFor()
    const prefReleaseLink = page.getByTestId('preferences-release-link')
    await prefReleaseLink.waitFor()
    expect(await prefReleaseLink.innerText()).toContain('Latest release (v0.9.0)')
    expect(await page.getByRole('button', { name: 'Update now' }).count()).toBe(0)
    await page.getByText('Enable "One-click updates" in Preview features', { exact: false }).waitFor()

    // Enable "One-click updates" in Preview features and verify the one-click update button replaces the link.
    await page.getByRole('button', { name: 'Preview features' }).click()
    await page.getByTestId('preferences-preview-features').waitFor()
    await oneClickToggle.click()
    await expect.poll(() => oneClickToggle.getAttribute('aria-checked')).toBe('true')

    await broadcastUpdateState({
      status: 'downloaded',
      autoUpdate: true,
      receiveReleaseCandidates: false,
      version: '0.9.0',
      percent: 100,
      userInitiated: false,
    })

    await page.getByTestId('update-button').waitFor()
    expect(await page.getByTestId('update-release-link').count()).toBe(0)

    await page.getByRole('button', { name: 'General', exact: true }).click()
    await page.getByTestId('preferences-general').waitFor()
    await page.getByRole('button', { name: 'Restart now' }).waitFor()
    expect(await page.getByTestId('preferences-release-link').count()).toBe(0)

    // Disabling "One-click updates" again restores the subtle release link when an update is available.
    await page.getByRole('button', { name: 'Preview features' }).click()
    await page.getByTestId('preferences-preview-features').waitFor()
    await oneClickToggle.click()
    await expect.poll(() => oneClickToggle.getAttribute('aria-checked')).toBe('false')

    await broadcastUpdateState(availableState)
    await page.getByTestId('update-release-link').waitFor()
    expect(await page.getByTestId('update-button').count()).toBe(0)
  })
})
