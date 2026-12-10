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
})
