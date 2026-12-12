import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getVersion: () => '0.1.0',
    getPath: () => '',
  },
  Menu: {
    buildFromTemplate: (template: unknown) => template,
    setApplicationMenu: vi.fn(),
  },
}))

import { formatLine } from '../src/main/logFile'
import { menuTemplate } from '../src/main/menu'
import {
  compareSemver,
  createGitHubReleaseProviderClass,
  createUpdaterController,
  createUpdaterLogger,
  detectUpdateCapability,
  detectUpdateDisabledReason,
  flattenReleaseNotes,
  isEligibleUpdateVersion,
  isNewerVersion,
  isPrerelease,
  isReleaseCandidate,
  parseAtomReleases,
  parseSemver,
  readUpdaterConfig,
  RELEASES_URL,
  resolveGitHubUpdateFiles,
  selectLatestAtomRelease,
  UPDATER_CONFIG_FILE,
  validateReleaseUrl,
  WINDOWS_UNINSTALLER_FILENAME,
  writeUpdaterConfig,
  type AutoUpdaterLike,
  type ProviderBaseLike,
  type ProviderRuntimeOptionsLike,
} from '../src/main/updater'
import type { PendingInstallContext, StartupReconcileResult, UpdateRollbackManager } from '../src/main/updateRollback'
import type { UpdateState } from '../src/shared/types'

class MockAutoUpdater extends EventEmitter implements AutoUpdaterLike {
  logger: AutoUpdaterLike['logger'] = null
  autoDownload = true
  autoInstallOnAppQuit = true
  allowPrerelease = false
  allowDowngrade = false

  checkImpl: () => Promise<{ updateInfo?: { version?: string; releaseNotes?: unknown } } | null> = async () => null
  downloadImpl: () => Promise<unknown> = async () => undefined
  setFeedURL = vi.fn()
  quitAndInstall = vi.fn()

  checkForUpdates() {
    return this.checkImpl()
  }

  downloadUpdate() {
    return this.downloadImpl()
  }
}

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'opengit-updater-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('semver comparison and prerelease gating', () => {
  it('parses v-prefixed tags, prereleases, and rejects non-semver strings', () => {
    expect(parseSemver('v1.2.3')?.normalized).toBe('1.2.3')
    expect(parseSemver('V0.2.0-beta.1+build.5')?.normalized).toBe('0.2.0-beta.1')
    expect(parseSemver('release-2026')).toBeNull()
    expect(parseSemver('1.2')).toBeNull()
    expect(parseSemver('1.2.3-')).toBeNull()
  })

  it('compares stable and prerelease versions according to SemVer 2.0.0', () => {
    expect(isPrerelease('0.2.0')).toBe(false)
    expect(isPrerelease('0.2.0-beta.1')).toBe(true)

    expect(isReleaseCandidate('0.2.0')).toBe(false)
    expect(isReleaseCandidate('0.2.0-rc.1')).toBe(true)
    expect(isReleaseCandidate('v0.2.0-RC.2')).toBe(true)
    expect(isReleaseCandidate('0.2.0-beta.1')).toBe(false)
    expect(isReleaseCandidate('0.2.0-alpha.1')).toBe(false)

    expect(isEligibleUpdateVersion('0.2.0', false)).toBe(true)
    expect(isEligibleUpdateVersion('0.2.0-rc.1', false)).toBe(false)
    expect(isEligibleUpdateVersion('0.2.0-rc.1', true)).toBe(true)
    expect(isEligibleUpdateVersion('0.2.0-beta.1', true)).toBe(false)
    expect(isEligibleUpdateVersion('0.2.0-alpha.1', true)).toBe(false)
    expect(isEligibleUpdateVersion('not-semver', true)).toBe(false)

    expect(compareSemver('v0.2.0', '0.1.9')).toBe(1)
    expect(compareSemver('0.2.0-beta.2', '0.2.0-beta.1')).toBe(1)
    expect(compareSemver('0.2.0-rc.1', '0.2.0-beta.9')).toBe(1)
    expect(compareSemver('0.2.0', '0.2.0-rc.1')).toBe(1)
    expect(compareSemver('0.2.0-alpha.1', '0.2.0-alpha')).toBe(1)

    expect(isNewerVersion('v0.2.0', '0.1.6')).toBe(true)
    expect(isNewerVersion('0.2.0-beta.1', '0.2.0')).toBe(false)
    expect(isNewerVersion('0.2.0', '0.2.0-beta.1')).toBe(true)
    expect(isNewerVersion('nightly-build', '0.1.6')).toBe(false)
  })
})

describe('flattenReleaseNotes', () => {
  it('flattens HTML, Markdown, arrays, and caps long output', () => {
    expect(flattenReleaseNotes(null)).toBeUndefined()
    expect(flattenReleaseNotes('   ')).toBeUndefined()

    const html = '<h2>What&apos;s New</h2><p>Fixed <strong>auto-update</strong> &amp; UI.</p><ul><li>Item 1</li><li>Item 2</li></ul>'
    expect(flattenReleaseNotes(html)).toBe("What's New\nFixed auto-update & UI.\n\n• Item 1\n• Item 2")

    const md = '### Highlights\n- Added [update button](https://github.com/danyo1399/opengit)\n- **Faster** graph with `git`'
    expect(flattenReleaseNotes(md)).toBe('Highlights\n• Added update button\n• Faster graph with git')

    const arr = [
      { version: '0.2.0', note: '<p>Main release</p>' },
      { version: '0.1.9', note: '' },
      { version: 'v0.1.8', note: '<p>Previous fix</p>' },
    ]
    expect(flattenReleaseNotes(arr)).toBe('v0.2.0\nMain release\n\nv0.1.8\nPrevious fix')

    const long = 'a'.repeat(50)
    expect(flattenReleaseNotes(long, 20)).toBe(`${'a'.repeat(19)}…`)
  })
})

describe('createUpdaterLogger', () => {
  it('coerces strings, Errors, objects, and undefined so formatLine never throws', () => {
    const captured: { level: string; message: string; context?: unknown }[] = []
    const logger = createUpdaterLogger({
      debug: (message, context) => captured.push({ level: 'debug', message, context }),
      info: (message, context) => captured.push({ level: 'info', message, context }),
      warn: (message, context) => captured.push({ level: 'warn', message, context }),
      error: (message, context) => captured.push({ level: 'error', message, context }),
    })

    logger.info('Checking for update')
    logger.error(new Error('Network failed'))
    logger.warn({ code: 'ETIMEDOUT', token: 'ghp_123456789012345678901234' })
    logger.debug(undefined)

    expect(captured.map((item) => typeof item.message)).toEqual(['string', 'string', 'string', 'string'])
    expect(captured[1]).toMatchObject({ level: 'error', message: 'Network failed' })
    expect(captured[3]).toMatchObject({ level: 'debug', message: '' })

    for (const entry of captured) {
      expect(() => formatLine(new Date(), 'info', 'updater', entry.message, entry.context)).not.toThrow()
    }
  })
})

describe('updater.json persistence', () => {
  it('defaults to { autoUpdate: true, receiveReleaseCandidates: false } on missing/corrupt files and preserves sibling fields', async () => {
    const dir = makeTempDir()
    expect(readUpdaterConfig(dir)).toEqual({ autoUpdate: true, receiveReleaseCandidates: false })

    writeFileSync(join(dir, UPDATER_CONFIG_FILE), '{broken json', 'utf8')
    expect(readUpdaterConfig(dir)).toEqual({ autoUpdate: true, receiveReleaseCandidates: false })

    writeFileSync(join(dir, UPDATER_CONFIG_FILE), JSON.stringify({ autoUpdate: 'yes', receiveReleaseCandidates: 1 }), 'utf8')
    expect(readUpdaterConfig(dir)).toEqual({ autoUpdate: true, receiveReleaseCandidates: false })

    await writeUpdaterConfig(dir, { autoUpdate: false })
    expect(readUpdaterConfig(dir)).toEqual({ autoUpdate: false, receiveReleaseCandidates: false })

    await writeUpdaterConfig(dir, { receiveReleaseCandidates: true })
    expect(readUpdaterConfig(dir)).toEqual({ autoUpdate: false, receiveReleaseCandidates: true })
    expect(JSON.parse(readFileSync(join(dir, UPDATER_CONFIG_FILE), 'utf8'))).toEqual({
      autoUpdate: false,
      receiveReleaseCandidates: true,
    })

    // Concurrent partial writes serialize and preserve both fields.
    await Promise.all([writeUpdaterConfig(dir, { autoUpdate: true }), writeUpdaterConfig(dir, { receiveReleaseCandidates: false })])
    expect(readUpdaterConfig(dir)).toEqual({ autoUpdate: true, receiveReleaseCandidates: false })
  })
})

describe('detectUpdateCapability', () => {
  it('handles dev/test env guards across platforms', () => {
    const base = {
      isPackaged: true,
      platform: 'darwin' as const,
      env: {},
      resourcesPath: '/Applications/opengit.app/Contents/Resources',
      execPath: '/Applications/opengit.app/Contents/MacOS/opengit',
      fileExists: () => true,
    }
    expect(detectUpdateCapability({ ...base, isPackaged: false })).toBe('disabled')
    expect(detectUpdateCapability({ ...base, env: { OPENGIT_DISABLE_UPDATES: '1' } })).toBe('disabled')
    expect(detectUpdateCapability({ ...base, env: { OPENGIT_HIDDEN_WINDOW: '1' } })).toBe('disabled')
    expect(detectUpdateCapability({ ...base, env: { OPENGIT_MOCK_KEYCHAIN: '1' } })).toBe('disabled')
    expect(detectUpdateCapability({ ...base, env: { OPENGIT_GALLERY: 'graph' } })).toBe('disabled')

    expect(detectUpdateDisabledReason({ isPackaged: false, env: {} })).toBe('dev')
    expect(detectUpdateDisabledReason({ isPackaged: true, env: { OPENGIT_DISABLE_UPDATES: '1' } })).toBe('env')
    expect(detectUpdateDisabledReason({ isPackaged: true, env: { OPENGIT_MOCK_KEYCHAIN: '1' } })).toBe('env')
    expect(detectUpdateDisabledReason({ isPackaged: true, env: {} })).toBeUndefined()
  })

  it('pins the Windows NSIS uninstaller filename to build.productName', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
      build: { productName: string }
    }
    expect(WINDOWS_UNINSTALLER_FILENAME).toBe(`Uninstall ${pkg.build.productName}.exe`)
  })

  it('detects macOS app-update.yml, Windows NSIS vs zip, and Linux AppImage vs deb vs Flatpak', () => {
    expect(
      detectUpdateCapability({
        isPackaged: true,
        platform: 'darwin',
        env: {},
        resourcesPath: '/App/Resources',
        execPath: '/App/MacOS/opengit',
        fileExists: (p) => p === '/App/Resources/app-update.yml',
      }),
    ).toBe('full')

    expect(
      detectUpdateCapability({
        isPackaged: true,
        platform: 'darwin',
        env: {},
        resourcesPath: '/App/Resources',
        execPath: '/App/MacOS/opengit',
        fileExists: () => false,
      }),
    ).toBe('manual')

    expect(
      detectUpdateCapability({
        isPackaged: true,
        platform: 'win32',
        env: {},
        resourcesPath: 'C:\\Program Files\\opengit\\resources',
        execPath: 'C:\\Program Files\\opengit\\opengit.exe',
        fileExists: (p) =>
          p === 'C:\\Program Files\\opengit\\resources\\app-update.yml' ||
          p === 'C:\\Program Files\\opengit\\Uninstall opengit.exe',
      }),
    ).toBe('full')

    expect(
      detectUpdateCapability({
        isPackaged: true,
        platform: 'win32',
        env: {},
        resourcesPath: 'C:\\Portable\\opengit\\resources',
        execPath: 'C:\\Portable\\opengit\\opengit.exe',
        fileExists: (p) => p === 'C:\\Portable\\opengit\\resources\\app-update.yml',
      }),
    ).toBe('manual')

    expect(
      detectUpdateCapability({
        isPackaged: true,
        platform: 'linux',
        env: { APPIMAGE: '/home/user/opengit.AppImage' },
        resourcesPath: '/tmp/.mount_opengit/resources',
        execPath: '/tmp/.mount_opengit/opengit',
        fileExists: (p) => p === '/tmp/.mount_opengit/resources/app-update.yml',
      }),
    ).toBe('full')

    expect(
      detectUpdateCapability({
        isPackaged: true,
        platform: 'linux',
        env: { APPIMAGE: '/app/opengit.AppImage', FLATPAK_ID: 'ai.opengit.desktop' },
        resourcesPath: '/app/resources',
        execPath: '/app/opengit',
        fileExists: () => true,
      }),
    ).toBe('manual')

    expect(
      detectUpdateCapability({
        isPackaged: true,
        platform: 'linux',
        env: {},
        resourcesPath: '/opt/opengit/resources',
        execPath: '/opt/opengit/opengit',
        fileExists: (p) => p === '/opt/opengit/resources/app-update.yml',
      }),
    ).toBe('manual')
  })
})

describe('validateReleaseUrl', () => {
  it('accepts repository URLs on github.com and falls back on anything else', () => {
    expect(validateReleaseUrl('https://github.com/danyo1399/opengit/releases/tag/v0.2.0')).toBe(
      'https://github.com/danyo1399/opengit/releases/tag/v0.2.0',
    )
    expect(validateReleaseUrl('https://evil.example/danyo1399/opengit/releases')).toBe(RELEASES_URL)
    expect(validateReleaseUrl('http://github.com/danyo1399/opengit/releases')).toBe(RELEASES_URL)
    expect(validateReleaseUrl('https://github.com/other/repo/releases')).toBe(RELEASES_URL)
    expect(validateReleaseUrl('javascript:alert(1)')).toBe(RELEASES_URL)
    expect(validateReleaseUrl(undefined)).toBe(RELEASES_URL)
  })
})

describe('createUpdaterController full mode', () => {
  it('auto-downloads in background when autoUpdate is true and flips menu state on downloaded', async () => {
    const dir = makeTempDir()
    const updater = new MockAutoUpdater()
    const events: UpdateState[] = []
    const menuSyncs: boolean[] = []
    const errors: unknown[] = []

    let resolveDownload!: () => void
    updater.checkImpl = async () => {
      updater.emit('update-available', { version: '0.2.0', releaseNotes: '<p>Release 0.2.0</p>' })
      return { updateInfo: { version: '0.2.0', releaseNotes: '<p>Release 0.2.0</p>' } }
    }
    updater.downloadImpl = () =>
      new Promise<void>((resolve) => {
        resolveDownload = () => {
          updater.emit('download-progress', { percent: 42 })
          updater.emit('update-downloaded', { version: '0.2.0', releaseNotes: '<p>Release 0.2.0</p>' })
          resolve()
        }
      })

    const controller = createUpdaterController({
      mode: 'full',
      oneClickUpdates: true,
      currentVersion: '0.1.6',
      configDir: dir,
      broadcast: (state) => events.push(state),
      onDownloadedChanged: (ready) => menuSyncs.push(ready),
      openExternal: vi.fn(async () => undefined),
      recordError: (err) => errors.push(err),
      loadAutoUpdater: () => updater,
    })

    const checkResult = await controller.checkForUpdates(false)
    expect(updater.autoDownload).toBe(false)
    expect(updater.autoInstallOnAppQuit).toBe(false)
    expect(updater.allowPrerelease).toBe(false)
    expect(updater.allowDowngrade).toBe(false)
    expect(checkResult).toMatchObject({ status: 'downloading', version: '0.2.0', userInitiated: false })

    resolveDownload()
    await vi.waitFor(() => expect(controller.getState().status).toBe('downloaded'))

    expect(controller.getState()).toMatchObject({
      status: 'downloaded',
      version: '0.2.0',
      releaseNotes: 'Release 0.2.0',
      percent: 100,
      userInitiated: false,
    })
    expect(menuSyncs).toEqual([true])
    expect(errors).toHaveLength(0)

    await controller.installUpdate()
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, true)
  })

  it('preserves userInitiated when auto-download starts after a manual check and coalesces concurrent checks', async () => {
    const dir = makeTempDir()
    const updater = new MockAutoUpdater()
    const events: UpdateState[] = []

    let releaseCheck!: () => void
    let checkCount = 0
    updater.checkImpl = () =>
      new Promise((resolve) => {
        checkCount++
        releaseCheck = () => {
          updater.emit('update-available', { version: '0.3.0', releaseNotes: 'Notes' })
          resolve({ updateInfo: { version: '0.3.0', releaseNotes: 'Notes' } })
        }
      })
    updater.downloadImpl = async () => {
      updater.emit('update-downloaded', { version: '0.3.0', releaseNotes: 'Notes' })
    }

    const controller = createUpdaterController({
      mode: 'full',
      oneClickUpdates: true,
      currentVersion: '0.1.6',
      configDir: dir,
      broadcast: (state) => events.push(state),
      openExternal: vi.fn(async () => undefined),
      loadAutoUpdater: () => updater,
    })

    const bgCheck = controller.checkForUpdates(false)
    const manualCheck = controller.checkForUpdates(true)
    expect(checkCount).toBe(1)

    releaseCheck()
    const [r1, r2] = await Promise.all([bgCheck, manualCheck])
    expect(r1.status).toBe('downloading')
    expect(r2.userInitiated).toBe(true)
    await vi.waitFor(() => expect(controller.getState().status).toBe('downloaded'))
    expect(controller.getState().userInitiated).toBe(true)
  })

  it('handles autoUpdate: false, starts download when toggled on while available, and keeps mid-download running when toggled off', async () => {
    const dir = makeTempDir()
    await writeUpdaterConfig(dir, { autoUpdate: false })
    const updater = new MockAutoUpdater()
    const events: UpdateState[] = []

    updater.checkImpl = async () => {
      updater.emit('update-available', { version: '0.4.0' })
      return { updateInfo: { version: '0.4.0' } }
    }
    let finishDownload!: () => void
    updater.downloadImpl = () =>
      new Promise<void>((resolve) => {
        finishDownload = () => {
          updater.emit('update-downloaded', { version: '0.4.0' })
          resolve()
        }
      })

    const controller = createUpdaterController({
      mode: 'full',
      oneClickUpdates: true,
      currentVersion: '0.1.6',
      configDir: dir,
      broadcast: (state) => events.push(state),
      openExternal: vi.fn(async () => undefined),
      loadAutoUpdater: () => updater,
    })

    const checked = await controller.checkForUpdates(true)
    expect(checked).toMatchObject({ status: 'available', autoUpdate: false, version: '0.4.0', userInitiated: true })

    // Toggling autoUpdate on while available starts background download immediately.
    const toggledOn = await controller.setAutoUpdate(true)
    expect(toggledOn).toMatchObject({ status: 'downloading', autoUpdate: true, version: '0.4.0' })

    // Toggling off mid-download lets the download complete cleanly.
    const toggledOff = await controller.setAutoUpdate(false)
    expect(toggledOff).toMatchObject({ status: 'downloading', autoUpdate: false })

    finishDownload()
    await vi.waitFor(() => expect(controller.getState().status).toBe('downloaded'))
    expect(controller.getState().autoUpdate).toBe(false)
  })

  it('silently resets background failures to idle and records user-initiated errors', async () => {
    const dir = makeTempDir()
    const updater = new MockAutoUpdater()
    const errors: { label: string; error: unknown }[] = []

    updater.checkImpl = async () => {
      throw new Error('ECONNREFUSED')
    }

    const controller = createUpdaterController({
      mode: 'full',
      oneClickUpdates: true,
      currentVersion: '0.1.6',
      configDir: dir,
      broadcast: () => undefined,
      recordError: (entry) => errors.push(entry),
      openExternal: vi.fn(async () => undefined),
      loadAutoUpdater: () => updater,
    })

    const bg = await controller.checkForUpdates(false)
    expect(bg.status).toBe('idle')
    expect(errors).toHaveLength(0)

    const manual = await controller.checkForUpdates(true)
    expect(manual).toMatchObject({ status: 'error', error: 'ECONNREFUSED', userInitiated: true })
    expect(errors).toHaveLength(1)
    expect(errors[0].label).toBe('Check for updates')
  })
})

describe('createUpdaterController manual (detect-only) mode', () => {
  it('handles 404 as up-to-date, 304 ETag caching, 403/429 rate limits, prerelease feeds, and releaseUrl openExternal', async () => {
    const dir = makeTempDir()
    const opened: string[] = []
    let modeResponse: '404' | '200' | '304' | '429' = '404'
    let lastIfNoneMatch: string | null = null

    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      lastIfNoneMatch = headers['If-None-Match'] ?? null
      if (modeResponse === '404') {
        return new Response('Not Found', { status: 404 })
      }
      if (modeResponse === '429') {
        return new Response('rate limit', { status: 429 })
      }
      if (modeResponse === '304') {
        return new Response(null, { status: 304 })
      }
      return new Response(
        JSON.stringify({
          tag_name: 'v0.2.0',
          draft: false,
          prerelease: false,
          body: '## Changes\n- Better updates',
          html_url: 'https://github.com/danyo1399/opengit/releases/tag/v0.2.0',
        }),
        { status: 200, headers: { 'content-type': 'application/json', etag: '"etag-1"' } },
      )
    }) as unknown as typeof fetch

    const controller = createUpdaterController({
      mode: 'manual',
      currentVersion: '0.1.6',
      configDir: dir,
      broadcast: () => undefined,
      openExternal: async (url) => {
        opened.push(url)
      },
      fetchFn,
    })

    expect((await controller.checkForUpdates(true)).status).toBe('up-to-date')

    modeResponse = '200'
    const found = await controller.checkForUpdates(true)
    expect(found).toMatchObject({
      status: 'available',
      manualOnly: true,
      version: '0.2.0',
      releaseNotes: 'Changes\n• Better updates',
      releaseUrl: 'https://github.com/danyo1399/opengit/releases/tag/v0.2.0',
    })

    modeResponse = '304'
    const cached = await controller.checkForUpdates(false)
    expect(lastIfNoneMatch).toBe('"etag-1"')
    expect(cached).toMatchObject({ status: 'available', version: '0.2.0' })

    await controller.installUpdate()
    expect(opened).toEqual(['https://github.com/danyo1399/opengit/releases/tag/v0.2.0'])

    modeResponse = '429'
    const rateLimited = await controller.checkForUpdates(true)
    expect(rateLimited).toMatchObject({
      status: 'error',
      error: 'GitHub API rate limit exceeded. Please try again later.',
      userInitiated: true,
    })
  })

  it('queries /releases for RC-opted-in clients, skips drafts/non-RC prereleases, handles hotfixes, and clears pending RC on opt-out', async () => {
    const dir = makeTempDir()
    await writeUpdaterConfig(dir, { receiveReleaseCandidates: true })
    const requestedUrls: string[] = []
    let mode: 'rc' | 'stable-after-rc' | 'downgrade-check' = 'rc'
    const fetchFn = vi.fn(async (url: string | URL | Request) => {
      const urlStr = String(url)
      requestedUrls.push(urlStr)
      if (urlStr.endsWith('/releases/latest')) {
        if (mode === 'downgrade-check') {
          return new Response(
            JSON.stringify({
              tag_name: 'v0.1.8',
              draft: false,
              prerelease: false,
              body: 'Stable 0.1.8',
              html_url: 'https://github.com/danyo1399/opengit/releases/tag/v0.1.8',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({
            tag_name: 'v0.2.0',
            draft: false,
            prerelease: false,
            body: 'Stable 0.2.0',
            html_url: 'https://github.com/danyo1399/opengit/releases/tag/v0.2.0',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (mode === 'stable-after-rc') {
        return new Response(
          JSON.stringify([
            { tag_name: 'v0.2.0-rc.2', draft: false, prerelease: true, body: 'RC 2', html_url: 'https://github.com/danyo1399/opengit/releases/tag/v0.2.0-rc.2' },
            { tag_name: 'v0.2.0', draft: false, prerelease: false, body: 'Stable 0.2.0', html_url: 'https://github.com/danyo1399/opengit/releases/tag/v0.2.0' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      // Interleaved hotfix v0.1.9 published after v0.2.0-rc.2, plus alpha/beta/draft entries that must be skipped.
      return new Response(
        JSON.stringify([
          { tag_name: 'v0.1.9', draft: false, prerelease: false, body: 'Hotfix 0.1.9', html_url: 'https://github.com/danyo1399/opengit/releases/tag/v0.1.9' },
          { tag_name: 'v0.3.0-draft', draft: true, body: 'Draft', html_url: 'https://github.com/danyo1399/opengit/releases/tag/v0.3.0-draft' },
          { tag_name: 'v0.3.0-alpha.1', draft: false, prerelease: true, body: 'Alpha 1', html_url: 'https://github.com/danyo1399/opengit/releases/tag/v0.3.0-alpha.1' },
          { tag_name: 'v0.3.0-beta.1', draft: false, prerelease: true, body: 'Beta 1', html_url: 'https://github.com/danyo1399/opengit/releases/tag/v0.3.0-beta.1' },
          { tag_name: 'not-semver', draft: false, body: 'Ignore' },
          { tag_name: 'v0.2.0-rc.1', draft: false, prerelease: true, body: 'RC 1', html_url: 'https://github.com/danyo1399/opengit/releases/tag/v0.2.0-rc.1' },
          { tag_name: 'v0.2.0-rc.2', draft: false, prerelease: true, body: 'RC 2', html_url: 'https://github.com/danyo1399/opengit/releases/tag/v0.2.0-rc.2' },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    const controller = createUpdaterController({
      mode: 'manual',
      currentVersion: '0.2.0-rc.1',
      configDir: dir,
      broadcast: () => undefined,
      openExternal: async () => undefined,
      fetchFn,
    })

    const result = await controller.checkForUpdates(true)
    expect(requestedUrls.at(-1)).toContain('/releases?per_page=20')
    expect(result).toMatchObject({
      status: 'available',
      receiveReleaseCandidates: true,
      version: '0.2.0-rc.2',
      releaseNotes: 'RC 2',
    })

    // Opting out clears the pending RC update back to idle.
    const optedOut = await controller.setReceiveReleaseCandidates(false)
    expect(optedOut).toMatchObject({ status: 'idle', manualOnly: true, receiveReleaseCandidates: false })

    // Opted out while running 0.2.0-rc.1 must NOT downgrade to 0.1.8.
    mode = 'downgrade-check'
    const noDowngrade = await controller.checkForUpdates(true)
    expect(requestedUrls.at(-1)).toContain('/releases/latest')
    expect(noDowngrade).toMatchObject({ status: 'up-to-date', receiveReleaseCandidates: false })

    // Once 0.2.0 stable ships, opted-out RC user updates cleanly to 0.2.0.
    mode = 'stable-after-rc'
    const stableUpdate = await controller.checkForUpdates(true)
    expect(stableUpdate).toMatchObject({ status: 'available', version: '0.2.0', receiveReleaseCandidates: false })

    // Opting out preserves a pending stable update.
    await controller.setReceiveReleaseCandidates(true)
    await vi.waitFor(() => expect(controller.getState().status).not.toBe('checking'))
    const stillStable = await controller.setReceiveReleaseCandidates(false)
    expect(stillStable).toMatchObject({ status: 'available', version: '0.2.0', receiveReleaseCandidates: false })
  })
})

describe('menuTemplate update label', () => {
  it('switches between Check for Updates… and Restart to Update… on macOS and Windows/Linux', () => {
    const macIdle = menuTemplate(true, { updateReady: false })
    const macAppMenu = macIdle[0].submenu as { label?: string }[]
    expect(macAppMenu[0].label).toBe('About opengit')
    expect(macAppMenu[1].label).toBe('Check for Updates…')

    const macReady = menuTemplate(true, { updateReady: true })
    const macReadySub = macReady[0].submenu as { label?: string }[]
    expect(macReadySub[1].label).toBe('Restart to Update…')

    const linuxIdle = menuTemplate(false, { updateReady: false })
    const linuxHelp = linuxIdle.find((item) => item.role === 'help')?.submenu as { label?: string }[]
    expect(linuxHelp.some((item) => item.label === 'Check for Updates…')).toBe(true)

    const linuxReady = menuTemplate(false, { updateReady: true })
    const linuxReadyHelp = linuxReady.find((item) => item.role === 'help')?.submenu as { label?: string }[]
    expect(linuxReadyHelp.some((item) => item.label === 'Restart to Update…')).toBe(true)
  })
})

describe('disabledReason propagation', () => {
  it('propagates disabledReason ("dev" vs "env") across getState, setAutoUpdate, setReceiveReleaseCandidates, and checkForUpdates', async () => {
    const dir = makeTempDir()
    const events: UpdateState[] = []
    const controller = createUpdaterController({
      mode: 'disabled',
      disabledReason: 'env',
      currentVersion: '0.1.6',
      configDir: dir,
      broadcast: (state) => events.push(state),
      openExternal: async () => undefined,
    })

    expect(controller.getState()).toEqual({
      status: 'disabled',
      autoUpdate: true,
      receiveReleaseCandidates: false,
      disabledReason: 'env',
    })
    expect(await controller.setAutoUpdate(false)).toEqual({
      status: 'disabled',
      autoUpdate: false,
      receiveReleaseCandidates: false,
      disabledReason: 'env',
    })
    expect(await controller.setReceiveReleaseCandidates(true)).toEqual({
      status: 'disabled',
      autoUpdate: false,
      receiveReleaseCandidates: true,
      disabledReason: 'env',
    })
    expect(await controller.checkForUpdates(true)).toEqual({
      status: 'disabled',
      autoUpdate: false,
      receiveReleaseCandidates: true,
      disabledReason: 'env',
      userInitiated: true,
    })
    expect(events).toEqual([
      {
        status: 'disabled',
        autoUpdate: false,
        receiveReleaseCandidates: true,
        disabledReason: 'env',
        userInitiated: true,
      },
    ])
  })
})

describe('verify-update-yml.mjs', () => {
  const scriptPath = join(import.meta.dirname, '..', '..', '..', 'scripts', 'verify-update-yml.mjs')
  const runVerifier = (...args: string[]) => execFileSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8', stdio: 'pipe' })

  it('validates referenced artifacts and rejects spaces, missing files, and forbidden extensions', () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, 'opengit-setup-0.2.0.exe'), 'exe')
    writeFileSync(join(dir, 'opengit-0.2.0-arm64.dmg'), 'dmg')
    const winYml = join(dir, 'latest.yml')
    writeFileSync(winYml, 'version: 0.2.0\nfiles:\n  - url: opengit-setup-0.2.0.exe\npath: opengit-setup-0.2.0.exe\n')

    expect(() => runVerifier(winYml, dir, '--require', 'opengit-setup-0.2.0.exe', '--exact', '--forbid', '.zip')).not.toThrow()

    const badSpaceYml = join(dir, 'space.yml')
    writeFileSync(badSpaceYml, 'path: opengit Setup 0.2.0.exe\n')
    expect(() => runVerifier(badSpaceYml, dir, '--require', '.exe')).toThrow()

    const badForbidYml = join(dir, 'forbid.yml')
    writeFileSync(badForbidYml, 'path: opengit-0.2.0-arm64.dmg\n')
    expect(() => runVerifier(badForbidYml, dir, '--require', '.zip', '--forbid', '.dmg')).toThrow()

    const missingFileYml = join(dir, 'missing.yml')
    writeFileSync(missingFileYml, 'path: opengit-0.2.0.AppImage\n')
    expect(() => runVerifier(missingFileYml, dir, '--require', '.AppImage')).toThrow()
  })
})

function makeMockRollback(overrides: Partial<UpdateRollbackManager> = {}): UpdateRollbackManager & {
  prepareInstall: ReturnType<typeof vi.fn>
  noteUpdatedInstallPath: ReturnType<typeof vi.fn>
  handleInstallFailure: ReturnType<typeof vi.fn>
  reconcileOnStartup: ReturnType<typeof vi.fn>
  confirmHealthyStartup: ReturnType<typeof vi.fn>
  triggerStartupRollback: ReturnType<typeof vi.fn>
} {
  const ctx: PendingInstallContext = {
    manifest: {
      version: 1,
      status: 'pending',
      kind: 'mac-app',
      previousVersion: '0.1.6',
      targetVersion: '0.2.0',
      installPath: '/Applications/opengit.app',
      launchPath: '/Applications/opengit.app',
      backupPath: '/tmp/backup/opengit.app',
      startedAt: 1,
      watchdogPid: 99999,
    },
    rollbackDir: '/tmp/rollback',
    cancelPath: '/tmp/rollback/cancel',
    updatedPathFile: '/tmp/rollback/updated-path.txt',
    installPath: '/Applications/opengit.app',
    backupPath: '/tmp/backup/opengit.app',
    launchPath: '/Applications/opengit.app',
    kind: 'mac-app',
    targetVersion: '0.2.0',
    previousVersion: '0.1.6',
  }
  return {
    prepareInstall: vi.fn(async () => ctx),
    noteUpdatedInstallPath: vi.fn(),
    handleInstallFailure: vi.fn(async () => ({ restored: true })),
    reconcileOnStartup: vi.fn((): StartupReconcileResult => ({ kind: 'none' })),
    confirmHealthyStartup: vi.fn(async () => undefined),
    triggerStartupRollback: vi.fn(() => true),
    ...overrides,
  } as UpdateRollbackManager & {
    prepareInstall: ReturnType<typeof vi.fn>
    noteUpdatedInstallPath: ReturnType<typeof vi.fn>
    handleInstallFailure: ReturnType<typeof vi.fn>
    reconcileOnStartup: ReturnType<typeof vi.fn>
    confirmHealthyStartup: ReturnType<typeof vi.fn>
    triggerStartupRollback: ReturnType<typeof vi.fn>
  }
}

async function prepareDownloadedController(options: {
  dir: string
  updater: MockAutoUpdater
  rollback: UpdateRollbackManager
  version?: string
  menuSyncs?: boolean[]
  errors?: { label: string; detail?: string; error: unknown }[]
  broadcast?: (state: UpdateState) => void
}) {
  const version = options.version ?? '0.2.0'
  options.updater.checkImpl = async () => {
    options.updater.emit('update-available', { version })
    return { updateInfo: { version } }
  }
  options.updater.downloadImpl = async () => {
    options.updater.emit('update-downloaded', { version })
  }
  const controller = createUpdaterController({
    mode: 'full',
    oneClickUpdates: true,
    currentVersion: '0.1.6',
    configDir: options.dir,
    broadcast: options.broadcast ?? (() => undefined),
    onDownloadedChanged: (ready) => options.menuSyncs?.push(ready),
    openExternal: vi.fn(async () => undefined),
    recordError: (err) => options.errors?.push(err),
    rollback: options.rollback,
    loadAutoUpdater: () => options.updater,
  })
  await controller.checkForUpdates(true)
  await vi.waitFor(() => expect(controller.getState().status).toBe('downloaded'))
  return controller
}

describe('createUpdaterController rollback integration', () => {
  it('prepares rollback backup before quitAndInstall, forwards appimage-filename-updated, and ignores duplicate install calls', async () => {
    const dir = makeTempDir()
    const updater = new MockAutoUpdater()
    const rollback = makeMockRollback()
    const events: UpdateState[] = []

    const controller = await prepareDownloadedController({
      dir,
      updater,
      rollback,
      broadcast: (state) => events.push(state),
    })

    await controller.installUpdate()
    await controller.installUpdate()

    expect(rollback.prepareInstall).toHaveBeenCalledTimes(1)
    expect(rollback.prepareInstall).toHaveBeenCalledWith({ previousVersion: '0.1.6', targetVersion: '0.2.0' })
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, true)
    expect(controller.getState().status).toBe('installing')
    expect(events.some((e) => e.status === 'installing' && e.version === '0.2.0')).toBe(true)

    updater.emit('appimage-filename-updated', '/home/user/opengit-0.2.0.AppImage')
    expect(rollback.noteUpdatedInstallPath).toHaveBeenCalledWith(expect.anything(), '/home/user/opengit-0.2.0.AppImage')
  })

  it('rolls back and emits rolled-back when quitAndInstall throws synchronously', async () => {
    const dir = makeTempDir()
    const updater = new MockAutoUpdater()
    updater.quitAndInstall = vi.fn(() => {
      throw new Error('mv exited with code 1')
    })
    const rollback = makeMockRollback()
    const menuSyncs: boolean[] = []
    const errors: { label: string; detail?: string; error: unknown }[] = []

    const controller = await prepareDownloadedController({
      dir,
      updater,
      rollback,
      menuSyncs,
      errors,
    })

    await controller.installUpdate()

    expect(rollback.handleInstallFailure).toHaveBeenCalledWith(expect.anything(), 'mv exited with code 1')
    expect(controller.getState()).toMatchObject({
      status: 'rolled-back',
      previousVersion: '0.1.6',
      failedVersion: '0.2.0',
      error: 'mv exited with code 1',
      userInitiated: true,
    })
    expect(menuSyncs).toEqual([true, false])
    expect(errors).toHaveLength(1)
    expect(errors[0].label).toBe('Install update')
  })

  it('rolls back when autoUpdater emits an asynchronous error during install', async () => {
    const dir = makeTempDir()
    const updater = new MockAutoUpdater()
    const rollback = makeMockRollback()
    const menuSyncs: boolean[] = []
    const errors: { label: string; detail?: string; error: unknown }[] = []

    const controller = await prepareDownloadedController({
      dir,
      updater,
      rollback,
      menuSyncs,
      errors,
    })

    await controller.installUpdate()
    expect(controller.getState().status).toBe('installing')

    updater.emit('error', new Error('Squirrel could not validate code signature'))
    await vi.waitFor(() => expect(controller.getState().status).toBe('rolled-back'))

    expect(rollback.handleInstallFailure).toHaveBeenCalledWith(expect.anything(), 'Squirrel could not validate code signature')
    expect(controller.getState()).toMatchObject({
      status: 'rolled-back',
      previousVersion: '0.1.6',
      failedVersion: '0.2.0',
      error: 'Squirrel could not validate code signature',
      userInitiated: true,
    })
    expect(menuSyncs).toEqual([true, false])
    expect(errors).toHaveLength(1)
  })

  it('aborts install cleanly before quitAndInstall if prepareInstall backup fails', async () => {
    const dir = makeTempDir()
    const updater = new MockAutoUpdater()
    const rollback = makeMockRollback({
      prepareInstall: vi.fn(async () => {
        throw new Error('ENOSPC: no space left on device')
      }),
    })
    const errors: { label: string; detail?: string; error: unknown }[] = []

    const controller = await prepareDownloadedController({
      dir,
      updater,
      rollback,
      errors,
    })

    await controller.installUpdate()

    expect(updater.quitAndInstall).not.toHaveBeenCalled()
    expect(controller.getState()).toMatchObject({
      status: 'error',
      version: '0.2.0',
      error: 'Could not back up current version before updating: ENOSPC: no space left on device',
      userInitiated: true,
    })
    expect(errors).toHaveLength(1)
  })

  it('surfaces rolled-back state once on startup and suppresses auto-download of failedVersion while allowing newer versions', async () => {
    const dir = makeTempDir()
    const updater = new MockAutoUpdater()
    let availableVersion = '0.2.0'
    let downloadCount = 0
    updater.checkImpl = async () => {
      updater.emit('update-available', { version: availableVersion, releaseNotes: 'Notes' })
      return { updateInfo: { version: availableVersion, releaseNotes: 'Notes' } }
    }
    updater.downloadImpl = async () => {
      downloadCount++
      updater.emit('update-downloaded', { version: availableVersion })
    }

    const errors: { label: string; detail?: string; error: unknown }[] = []
    const rollback = makeMockRollback({
      reconcileOnStartup: vi.fn((): StartupReconcileResult => ({
        kind: 'rolled-back',
        previousVersion: '0.1.6',
        failedVersion: '0.2.0',
        reason: 'Renderer crashed on boot',
        notify: true,
      })),
    })

    const controller = createUpdaterController({
      mode: 'full',
      oneClickUpdates: true,
      currentVersion: '0.1.6',
      configDir: dir,
      broadcast: () => undefined,
      openExternal: vi.fn(async () => undefined),
      recordError: (err) => errors.push(err),
      rollback,
      loadAutoUpdater: () => updater,
    })

    expect(controller.getState()).toMatchObject({
      status: 'rolled-back',
      previousVersion: '0.1.6',
      failedVersion: '0.2.0',
      error: 'Renderer crashed on boot',
      userInitiated: true,
    })
    expect(errors).toHaveLength(1)
    expect(errors[0].label).toBe('Auto-update rolled back')

    // Background check for the failed version stays idle and does not auto-download.
    const bgSame = await controller.checkForUpdates(false)
    expect(bgSame.status).toBe('idle')
    expect(downloadCount).toBe(0)

    // Explicit manual check shows 'available' without auto-downloading.
    const manualSame = await controller.checkForUpdates(true)
    expect(manualSame).toMatchObject({ status: 'available', version: '0.2.0', userInitiated: true })
    expect(downloadCount).toBe(0)

    // Subsequent launch with notified: true starts idle and still suppresses failedVersion.
    const suppressedRollback = makeMockRollback({
      reconcileOnStartup: vi.fn((): StartupReconcileResult => ({
        kind: 'suppressed',
        failedVersion: '0.2.0',
      })),
    })
    const secondLaunch = createUpdaterController({
      mode: 'full',
      oneClickUpdates: true,
      currentVersion: '0.1.6',
      configDir: dir,
      broadcast: () => undefined,
      openExternal: vi.fn(async () => undefined),
      rollback: suppressedRollback,
      loadAutoUpdater: () => updater,
    })
    expect(secondLaunch.getState().status).toBe('idle')
    expect((await secondLaunch.checkForUpdates(false)).status).toBe('idle')
    expect(downloadCount).toBe(0)

    // A newer version (0.2.1) still auto-downloads normally.
    availableVersion = '0.2.1'
    const newer = await secondLaunch.checkForUpdates(false)
    expect(newer).toMatchObject({ status: 'downloading', version: '0.2.1' })
    await vi.waitFor(() => expect(secondLaunch.getState().status).toBe('downloaded'))
    expect(downloadCount).toBe(1)
  })

  it('forwards confirmStartup and reportStartupFailure to the rollback manager', async () => {
    const dir = makeTempDir()
    const updater = new MockAutoUpdater()
    const rollback = makeMockRollback()

    const controller = createUpdaterController({
      mode: 'full',
      currentVersion: '0.2.0',
      configDir: dir,
      broadcast: () => undefined,
      openExternal: vi.fn(async () => undefined),
      rollback,
      loadAutoUpdater: () => updater,
    })

    await controller.confirmStartup()
    expect(rollback.confirmHealthyStartup).toHaveBeenCalledWith('0.2.0')

    await controller.reportStartupFailure('bootstrap failed')
    expect(rollback.triggerStartupRollback).toHaveBeenCalledWith('0.2.0', 'bootstrap failed')
  })
})

describe('Atom feed parsing and custom GitHubReleaseProvider', () => {
  class StubBaseProvider implements ProviderBaseLike {
    runtimeOptions: ProviderRuntimeOptionsLike
    static requests: { url: string; headers: Record<string, string> | null | undefined }[] = []
    static responder: (url: string, headers: Record<string, string> | null | undefined) => Promise<string | null> = async () => null

    constructor(runtimeOptions: ProviderRuntimeOptionsLike) {
      this.runtimeOptions = runtimeOptions
    }

    get isUseMultipleRangeRequest(): boolean {
      return this.runtimeOptions.isUseMultipleRangeRequest !== false
    }

    getDefaultChannelName(): string {
      return 'latest-mac'
    }

    getBlockMapFiles(baseUrl: URL, oldVersion: string, newVersion: string): URL[] {
      return [
        new URL(`${baseUrl.pathname.replaceAll(newVersion, oldVersion)}.blockmap`, baseUrl),
        new URL(`${baseUrl.pathname}.blockmap`, baseUrl),
      ]
    }

    async httpRequest(url: URL, headers?: Record<string, string> | null): Promise<string | null> {
      StubBaseProvider.requests.push({ url: url.toString(), headers })
      return StubBaseProvider.responder(url.toString(), headers)
    }
  }

  const CustomProvider = createGitHubReleaseProviderClass(StubBaseProvider, {
    parseYaml: (raw) => JSON.parse(raw) as unknown,
  })

  it('parses releases.atom entries and selects highest SemVer eligible release across interleaved hotfixes', () => {
    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/danyo1399/opengit/releases/tag/v0.1.9"/>
    <title>opengit 0.1.9</title>
    <content type="html">&lt;p&gt;Hotfix 0.1.9&lt;/p&gt;</content>
  </entry>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/danyo1399/opengit/releases/tag/v0.3.0-alpha.1"/>
    <title>opengit 0.3.0-alpha.1</title>
    <content type="html">&lt;p&gt;Alpha&lt;/p&gt;</content>
  </entry>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/danyo1399/opengit/releases/tag/v0.3.0-beta.2"/>
    <title>opengit 0.3.0-beta.2</title>
    <content type="html">No content.</content>
  </entry>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/danyo1399/opengit/releases/tag/v0.2.0-rc.1"/>
    <title>opengit 0.2.0-rc.1</title>
    <content type="html">&lt;p&gt;RC 1&lt;/p&gt;</content>
  </entry>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/danyo1399/opengit/releases/tag/docs-2026"/>
    <title>Docs</title>
    <content type="html">Ignore</content>
  </entry>
</feed>`

    const entries = parseAtomReleases(atomXml)
    expect(entries.map((e) => e.tag)).toEqual(['v0.1.9', 'v0.3.0-alpha.1', 'v0.3.0-beta.2', 'v0.2.0-rc.1', 'docs-2026'])
    expect(entries[2].content).toBe('')
    expect(selectLatestAtomRelease(entries, false)?.tag).toBe('v0.1.9')
    expect(selectLatestAtomRelease(entries, true)?.tag).toBe('v0.2.0-rc.1')
  })

  it('uses /releases/latest + latest-mac.yml when RC opt-in is off and matches Atom notes strictly by tag', async () => {
    StubBaseProvider.requests = []
    let atomIncludesLatest = true
    StubBaseProvider.responder = async (url) => {
      if (url.endsWith('/releases/latest')) {
        return JSON.stringify({ tag_name: 'v0.2.0' })
      }
      if (url.endsWith('/releases.atom')) {
        return atomIncludesLatest
          ? `<feed><entry><link href="https://github.com/danyo1399/opengit/releases/tag/v0.2.0"/><title>opengit 0.2.0</title><content>&lt;p&gt;Stable notes&lt;/p&gt;</content></entry></feed>`
          : `<feed><entry><link href="https://github.com/danyo1399/opengit/releases/tag/v0.2.1-rc.1"/><title>RC</title><content>Wrong notes</content></entry></feed>`
      }
      if (url.endsWith('/releases/download/v0.2.0/latest-mac.yml')) {
        return JSON.stringify({
          version: '0.2.0',
          files: [{ url: 'opengit-0.2.0-arm64-mac.zip', sha512: 'abc123' }],
        })
      }
      return null
    }

    const provider = new CustomProvider(
      { owner: 'danyo1399', repo: 'opengit', receiveReleaseCandidates: false },
      {},
      { isUseMultipleRangeRequest: true, platform: 'darwin', executor: {} },
    )
    expect(provider.isUseMultipleRangeRequest).toBe(false)

    const info = await provider.getLatestVersion()
    expect(info).toMatchObject({
      tag: 'v0.2.0',
      version: '0.2.0',
      releaseName: 'opengit 0.2.0',
      releaseNotes: '<p>Stable notes</p>',
    })
    expect(StubBaseProvider.requests.some((r) => r.url.includes('rc-mac.yml'))).toBe(false)

    const resolved = provider.resolveFiles(info)
    expect(resolved[0].url.toString()).toBe('https://github.com/danyo1399/opengit/releases/download/v0.2.0/opengit-0.2.0-arm64-mac.zip')
    expect((await provider.getBlockMapFiles(resolved[0].url, '0.1.8', '0.2.0')).map((u) => u.toString())).toEqual([
      'https://github.com/danyo1399/opengit/releases/download/v0.1.8/opengit-0.1.8-arm64-mac.zip.blockmap',
      'https://github.com/danyo1399/opengit/releases/download/v0.2.0/opengit-0.2.0-arm64-mac.zip.blockmap',
    ])

    // Must not attach another release's notes when tag is missing from Atom feed.
    atomIncludesLatest = false
    const withoutNotes = await provider.getLatestVersion()
    expect(withoutNotes.releaseNotes).toBeUndefined()
  })

  it('promotes RC -> stable and fetches latest*.yml directly without rc*.yml 404s when RC opt-in is on', async () => {
    StubBaseProvider.requests = []
    StubBaseProvider.responder = async (url) => {
      if (url.endsWith('/releases.atom')) {
        return `<feed>
          <entry><link href="https://github.com/danyo1399/opengit/releases/tag/v0.2.0-rc.2"/><title>RC 2</title><content>RC 2 notes</content></entry>
          <entry><link href="https://github.com/danyo1399/opengit/releases/tag/v0.2.0"/><title>Stable 0.2.0</title><content>Stable 0.2.0 notes</content></entry>
        </feed>`
      }
      if (url.endsWith('/releases/download/v0.2.0/latest-mac.yml')) {
        return JSON.stringify({
          version: '0.2.0',
          files: [{ url: 'opengit 0.2.0 arm64.zip', sha512: 'sha512val' }],
        })
      }
      return null
    }

    const provider = new CustomProvider(
      { owner: 'danyo1399', repo: 'opengit', receiveReleaseCandidates: true },
      {},
      { isUseMultipleRangeRequest: true, platform: 'darwin', executor: {} },
    )
    const info = await provider.getLatestVersion()
    expect(info).toMatchObject({
      tag: 'v0.2.0',
      version: '0.2.0',
      releaseName: 'Stable 0.2.0',
      releaseNotes: 'Stable 0.2.0 notes',
    })
    expect(StubBaseProvider.requests.every((r) => !r.url.includes('rc'))).toBe(true)
    expect(provider.resolveFiles(info)[0].url.toString()).toBe(
      'https://github.com/danyo1399/opengit/releases/download/v0.2.0/opengit-0.2.0-arm64.zip',
    )
  })

  it('rejects files missing checksums in resolveGitHubUpdateFiles', () => {
    expect(() =>
      resolveGitHubUpdateFiles(
        { tag: 'v0.2.0', version: '0.2.0', files: [{ url: 'app.zip' }] },
        new URL('https://github.com/'),
      ),
    ).toThrow(/checksum/)
  })

  it('subclasses real electron-updater Provider and parses real YAML manifests', async () => {
    const { createRequire } = await import('node:module')
    const req = createRequire(import.meta.url)
    const electronUpdaterPath = req.resolve('electron-updater')
    const { Provider } = req(electronUpdaterPath) as { Provider: typeof StubBaseProvider }
    const jsYaml = createRequire(electronUpdaterPath)('js-yaml') as { load: (raw: string) => unknown }

    const RealBackedProvider = createGitHubReleaseProviderClass(Provider, {
      parseYaml: (raw) => jsYaml.load(raw),
    })

    const requested: string[] = []
    const executor = {
      request: async (options: { hostname?: string; path?: string }) => {
        const url = `https://${options.hostname ?? ''}${options.path ?? ''}`
        requested.push(url)
        if (url.endsWith('/releases.atom')) {
          return `<feed><entry><link href="https://github.com/danyo1399/opengit/releases/tag/v0.2.0-rc.1"/><title>opengit 0.2.0-rc.1</title><content>&lt;p&gt;RC 1&lt;/p&gt;</content></entry></feed>`
        }
        if (url.endsWith('/releases/download/v0.2.0-rc.1/latest-mac.yml')) {
          return [
            'version: 0.2.0-rc.1',
            'files:',
            '  - url: opengit-0.2.0-rc.1-arm64-mac.zip',
            '    sha512: deadbeef==',
            '    size: 1234',
          ].join('\n')
        }
        return null
      },
    }

    const provider = new RealBackedProvider(
      { owner: 'danyo1399', repo: 'opengit', receiveReleaseCandidates: true },
      {},
      { isUseMultipleRangeRequest: true, platform: 'darwin', executor },
    )
    expect(provider.isUseMultipleRangeRequest).toBe(false)

    const info = await provider.getLatestVersion()
    expect(info).toMatchObject({
      tag: 'v0.2.0-rc.1',
      version: '0.2.0-rc.1',
      releaseName: 'opengit 0.2.0-rc.1',
      releaseNotes: '<p>RC 1</p>',
    })
    expect(requested.some((u) => u.endsWith('/releases/download/v0.2.0-rc.1/latest-mac.yml'))).toBe(true)
    const files = provider.resolveFiles(info)
    expect(files[0].url.toString()).toBe(
      'https://github.com/danyo1399/opengit/releases/download/v0.2.0-rc.1/opengit-0.2.0-rc.1-arm64-mac.zip',
    )
  })
})

describe('createUpdaterController release candidate opt-in transitions (full mode)', () => {
  it('defaults receiveReleaseCandidates to false even on an RC build and reconfigures/checks on toggle', async () => {
    const dir = makeTempDir()
    const updater = new MockAutoUpdater()
    const events: UpdateState[] = []
    let checkCalls = 0

    updater.checkImpl = async () => {
      checkCalls++
      if (checkCalls === 1) {
        return null
      }
      updater.emit('update-available', { version: '0.2.0-rc.2', releaseNotes: '<p>RC 2</p>' })
      return { updateInfo: { version: '0.2.0-rc.2', releaseNotes: '<p>RC 2</p>' } }
    }
    updater.downloadImpl = async () => {
      updater.emit('update-downloaded', { version: '0.2.0-rc.2', releaseNotes: '<p>RC 2</p>' })
    }

    const controller = createUpdaterController({
      mode: 'full',
      oneClickUpdates: true,
      currentVersion: '0.2.0-rc.1',
      configDir: dir,
      broadcast: (state) => events.push(state),
      openExternal: vi.fn(async () => undefined),
      loadAutoUpdater: () => updater,
    })

    // Defaults to false even when running an RC build.
    expect(controller.getState()).toMatchObject({
      status: 'idle',
      autoUpdate: true,
      receiveReleaseCandidates: false,
    })

    // Initial check errors then resets to error; toggling RC on from error triggers a check.
    updater.checkImpl = async () => {
      throw new Error('temporary network error')
    }
    const errored = await controller.checkForUpdates(true)
    expect(errored.status).toBe('error')

    updater.checkImpl = async () => {
      checkCalls++
      updater.emit('update-available', { version: '0.2.0-rc.2', releaseNotes: '<p>RC 2</p>' })
      return { updateInfo: { version: '0.2.0-rc.2', releaseNotes: '<p>RC 2</p>' } }
    }

    const toggledOn = await controller.setReceiveReleaseCandidates(true)
    expect(toggledOn).toMatchObject({ status: 'checking', autoUpdate: true, receiveReleaseCandidates: true })
    expect(updater.allowPrerelease).toBe(true)
    expect(updater.allowDowngrade).toBe(false)
    expect(updater.setFeedURL).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: 'custom', receiveReleaseCandidates: true }),
    )

    await vi.waitFor(() => expect(controller.getState().status).toBe('downloaded'))
    expect(controller.getState()).toMatchObject({
      status: 'downloaded',
      version: '0.2.0-rc.2',
      autoUpdate: true,
      receiveReleaseCandidates: true,
    })
    expect(readUpdaterConfig(dir)).toEqual({ autoUpdate: true, receiveReleaseCandidates: true })
    expect(events.some((e) => e.status === 'downloaded' && e.version === '0.2.0-rc.2')).toBe(true)
  })

  it('clears pending prerelease available/downloaded state on opt-out, preserves stable updates, and ignores in-flight RC completion', async () => {
    const dir = makeTempDir()
    await writeUpdaterConfig(dir, { autoUpdate: false, receiveReleaseCandidates: true })
    const updater = new MockAutoUpdater()
    const menuSyncs: boolean[] = []

    let pendingVersion = '0.2.0-rc.1'
    let finishDownload!: () => void
    updater.checkImpl = async () => {
      updater.emit('update-available', { version: pendingVersion })
      return { updateInfo: { version: pendingVersion } }
    }
    updater.downloadImpl = () =>
      new Promise<void>((resolve) => {
        finishDownload = () => {
          updater.emit('update-downloaded', { version: pendingVersion })
          resolve()
        }
      })

    const controller = createUpdaterController({
      mode: 'full',
      oneClickUpdates: true,
      currentVersion: '0.1.8',
      configDir: dir,
      broadcast: () => undefined,
      onDownloadedChanged: (ready) => menuSyncs.push(ready),
      openExternal: vi.fn(async () => undefined),
      loadAutoUpdater: () => updater,
    })

    // 1) Opting out while prerelease is 'available' clears to 'idle'.
    await controller.checkForUpdates(true)
    expect(controller.getState()).toMatchObject({ status: 'available', version: '0.2.0-rc.1' })
    const clearedAvailable = await controller.setReceiveReleaseCandidates(false)
    expect(clearedAvailable).toMatchObject({ status: 'idle', receiveReleaseCandidates: false })
    expect(updater.allowPrerelease).toBe(false)
    expect(updater.allowDowngrade).toBe(false)
    expect(updater.setFeedURL).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: 'custom', receiveReleaseCandidates: false }),
    )

    // 2) Opting out while prerelease is 'downloaded' clears to 'idle' and calls onDownloadedChanged(false).
    await controller.setReceiveReleaseCandidates(true)
    await vi.waitFor(() => expect(controller.getState().status).toBe('available'))
    const downloadingPromise = controller.downloadUpdate(true)
    finishDownload()
    await downloadingPromise
    expect(controller.getState()).toMatchObject({ status: 'downloaded', version: '0.2.0-rc.1' })
    expect(menuSyncs).toEqual([true])

    const clearedDownloaded = await controller.setReceiveReleaseCandidates(false)
    expect(clearedDownloaded).toMatchObject({ status: 'idle', receiveReleaseCandidates: false })
    expect(menuSyncs).toEqual([true, false])

    // 3) Opting out mid-flight while prerelease is 'downloading' prevents stale 'downloaded' promotion.
    await controller.setReceiveReleaseCandidates(true)
    await vi.waitFor(() => expect(controller.getState().status).toBe('available'))
    const inFlight = controller.downloadUpdate(true)
    expect(controller.getState().status).toBe('downloading')
    await controller.setReceiveReleaseCandidates(false)
    expect(controller.getState().status).toBe('idle')
    finishDownload()
    await inFlight
    expect(controller.getState().status).toBe('idle')
    expect(menuSyncs).toEqual([true, false])

    // 4) Opting out preserves a pending stable update.
    pendingVersion = '0.2.0'
    await controller.checkForUpdates(true)
    const stableDownload = controller.downloadUpdate(true)
    finishDownload()
    await stableDownload
    expect(controller.getState()).toMatchObject({ status: 'downloaded', version: '0.2.0' })

    await controller.setReceiveReleaseCandidates(true)
    await controller.setReceiveReleaseCandidates(false)
    expect(controller.getState()).toMatchObject({ status: 'downloaded', version: '0.2.0', receiveReleaseCandidates: false })
  })

  it('suppresses rolled-back RC version in background while allowing newer RC or stable', async () => {
    const dir = makeTempDir()
    await writeUpdaterConfig(dir, { receiveReleaseCandidates: true })
    const updater = new MockAutoUpdater()
    let availableVersion = '0.2.0-rc.1'
    let downloadCount = 0

    updater.checkImpl = async () => {
      updater.emit('update-available', { version: availableVersion })
      return { updateInfo: { version: availableVersion } }
    }
    updater.downloadImpl = async () => {
      downloadCount++
      updater.emit('update-downloaded', { version: availableVersion })
    }

    const rollback = makeMockRollback({
      reconcileOnStartup: vi.fn((): StartupReconcileResult => ({
        kind: 'suppressed',
        failedVersion: '0.2.0-rc.1',
      })),
    })

    const controller = createUpdaterController({
      mode: 'full',
      oneClickUpdates: true,
      currentVersion: '0.1.8',
      configDir: dir,
      broadcast: () => undefined,
      openExternal: vi.fn(async () => undefined),
      rollback,
      loadAutoUpdater: () => updater,
    })

    expect((await controller.checkForUpdates(false)).status).toBe('idle')
    expect(downloadCount).toBe(0)

    availableVersion = '0.2.0-rc.2'
    await controller.checkForUpdates(false)
    await vi.waitFor(() => expect(controller.getState().status).toBe('downloaded'))
    expect(controller.getState().version).toBe('0.2.0-rc.2')
    expect(downloadCount).toBe(1)
  })
})

describe('createUpdaterController oneClickUpdates experimental gating', () => {
  it('defaults to off in full mode: checks GitHub Releases without downloading, and opens releaseUrl on installUpdate', async () => {
    const dir = makeTempDir()
    const updater = new MockAutoUpdater()
    const loadAutoUpdater = vi.fn(() => updater)
    const opened: string[] = []
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v0.5.0',
          draft: false,
          prerelease: false,
          body: '## Highlights\n- Release link only',
          html_url: 'https://github.com/danyo1399/opengit/releases/tag/v0.5.0',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    ) as unknown as typeof fetch

    const controller = createUpdaterController({
      mode: 'full',
      currentVersion: '0.4.0',
      configDir: dir,
      broadcast: () => undefined,
      openExternal: async (url) => {
        opened.push(url)
      },
      loadAutoUpdater,
      fetchFn,
    })

    const checked = await controller.checkForUpdates(false)
    expect(loadAutoUpdater).not.toHaveBeenCalled()
    expect(checked).toMatchObject({
      status: 'available',
      autoUpdate: true,
      version: '0.5.0',
      releaseUrl: 'https://github.com/danyo1399/opengit/releases/tag/v0.5.0',
      userInitiated: false,
    })
    expect(checked.manualOnly).toBeUndefined()

    const dl = await controller.downloadUpdate(true)
    expect(dl.status).toBe('available')
    expect(loadAutoUpdater).not.toHaveBeenCalled()

    const autoToggled = await controller.setAutoUpdate(true)
    expect(autoToggled.status).toBe('available')

    await controller.installUpdate()
    expect(opened).toEqual(['https://github.com/danyo1399/opengit/releases/tag/v0.5.0'])
    expect(updater.quitAndInstall).not.toHaveBeenCalled()
  })

  it('transitions cleanly when toggling oneClickUpdates on and off', async () => {
    const dir = makeTempDir()
    const updater = new MockAutoUpdater()
    const menuSyncs: boolean[] = []
    const opened: string[] = []

    let finishDownload!: () => void
    updater.checkImpl = async () => {
      updater.emit('update-available', { version: '0.5.0', releaseNotes: '<p>Notes</p>' })
      return { updateInfo: { version: '0.5.0', releaseNotes: '<p>Notes</p>' } }
    }
    updater.downloadImpl = () =>
      new Promise<void>((resolve) => {
        finishDownload = () => {
          updater.emit('update-downloaded', { version: '0.5.0', releaseNotes: '<p>Notes</p>' })
          resolve()
        }
      })

    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v0.5.0',
          draft: false,
          prerelease: false,
          body: 'Notes',
          html_url: 'https://github.com/danyo1399/opengit/releases/tag/v0.5.0',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    ) as unknown as typeof fetch

    const controller = createUpdaterController({
      mode: 'full',
      currentVersion: '0.4.0',
      configDir: dir,
      broadcast: () => undefined,
      onDownloadedChanged: (ready) => menuSyncs.push(ready),
      openExternal: async (url) => {
        opened.push(url)
      },
      loadAutoUpdater: () => updater,
      fetchFn,
    })

    // 1) Check while off -> 'available' with releaseUrl.
    await controller.checkForUpdates(false)
    expect(controller.getState().status).toBe('available')

    // 2) Turn oneClickUpdates on -> re-checks with electron-updater and downloads.
    controller.setOneClickUpdates(true)
    await vi.waitFor(() => expect(controller.getState().status).toBe('downloading'))
    finishDownload()
    await vi.waitFor(() => expect(controller.getState().status).toBe('downloaded'))
    expect(menuSyncs).toEqual([true])

    // 3) Turn oneClickUpdates off while 'downloaded' -> reverts to 'available' with releaseUrl and updates menu.
    const reverted = controller.setOneClickUpdates(false)
    expect(reverted).toMatchObject({
      status: 'available',
      version: '0.5.0',
      releaseUrl: 'https://github.com/danyo1399/opengit/releases/tag/v0.5.0',
    })
    expect(menuSyncs).toEqual([true, false])
    await controller.installUpdate()
    expect(opened).toEqual(['https://github.com/danyo1399/opengit/releases/tag/v0.5.0'])
    expect(updater.quitAndInstall).not.toHaveBeenCalled()

    // 4) Turn off mid-download -> stays 'available' (never becomes 'downloaded') when download resolves.
    controller.setOneClickUpdates(true)
    await vi.waitFor(() => expect(controller.getState().status).toBe('downloading'))
    const midDownloadOff = controller.setOneClickUpdates(false)
    expect(midDownloadOff.status).toBe('available')
    finishDownload()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(controller.getState()).toMatchObject({
      status: 'available',
      version: '0.5.0',
      releaseUrl: 'https://github.com/danyo1399/opengit/releases/tag/v0.5.0',
    })
  })
})
