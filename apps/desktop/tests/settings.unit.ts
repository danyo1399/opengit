import { describe, expect, it } from 'vitest'
import {
  addLiveServerRoot,
  AUTO_FETCH_INTERVALS,
  DEFAULT_AI_WINDOWS_SHELL_TOOL,
  DEFAULT_SETTINGS,
  effectivePiShellTool,
  findLiveServerRoots,
  LIVE_SERVER_PREFERRED_PORT,
  liveServerInstanceKey,
  liveServerRootsFor,
  mergeSettings,
  normalizeAiSettings,
  normalizeLiveServerRoot,
  normalizeLiveServerRoots,
  removeLiveServerRoot,
  validAutoFetchInterval,
  validWindowsShellTool,
} from '@shared/settings'

describe('auto-fetch interval validation', () => {
  it('keeps intervals that are offered in Preferences', () => {
    for (const interval of AUTO_FETCH_INTERVALS) {
      expect(validAutoFetchInterval(interval)).toBe(interval)
    }
  })

  it('resets anything else to the default', () => {
    // The retired 5-minute choice, plus out-of-band values.
    expect(validAutoFetchInterval(5)).toBe(DEFAULT_SETTINGS.autoFetchInterval)
    expect(validAutoFetchInterval(0)).toBe(DEFAULT_SETTINGS.autoFetchInterval)
    expect(validAutoFetchInterval(-1)).toBe(DEFAULT_SETTINGS.autoFetchInterval)
    expect(validAutoFetchInterval('3')).toBe(DEFAULT_SETTINGS.autoFetchInterval)
    expect(validAutoFetchInterval(undefined)).toBe(DEFAULT_SETTINGS.autoFetchInterval)
    expect(validAutoFetchInterval(null)).toBe(DEFAULT_SETTINGS.autoFetchInterval)
  })

  it('defaults to 3 minutes', () => {
    expect(DEFAULT_SETTINGS.autoFetchInterval).toBe(3)
  })

  it('mergeSettings resets an invalid patched interval to the default', () => {
    const merged = mergeSettings(DEFAULT_SETTINGS, { autoFetchInterval: 5 })
    expect(merged.autoFetchInterval).toBe(DEFAULT_SETTINGS.autoFetchInterval)
  })

  it('mergeSettings keeps a valid patched interval', () => {
    const merged = mergeSettings(DEFAULT_SETTINGS, { autoFetchInterval: 30 })
    expect(merged.autoFetchInterval).toBe(30)
  })
})

describe('Live Server preferred-port setting', () => {
  it('defaults to ephemeral ports (false) and shares port 5500 as the preferred starting port', () => {
    expect(DEFAULT_SETTINGS.liveServerUsePreferredPort).toBe(false)
    expect(LIVE_SERVER_PREFERRED_PORT).toBe(5500)
  })

  it('mergeSettings toggles the flag and preserves the current value when omitted or invalid', () => {
    const enabled = mergeSettings(DEFAULT_SETTINGS, { liveServerUsePreferredPort: true })
    expect(enabled.liveServerUsePreferredPort).toBe(true)

    const preserved = mergeSettings(enabled, { wordDiff: false })
    expect(preserved.liveServerUsePreferredPort).toBe(true)

    const invalid = mergeSettings(enabled, { liveServerUsePreferredPort: 'yes' as unknown as boolean })
    expect(invalid.liveServerUsePreferredPort).toBe(true)

    const disabled = mergeSettings(enabled, { liveServerUsePreferredPort: false })
    expect(disabled.liveServerUsePreferredPort).toBe(false)
  })
})

describe('Live Server known roots settings', () => {
  it('defaults to an empty map and normalizes repo-relative root paths', () => {
    expect(DEFAULT_SETTINGS.liveServerRoots).toEqual({})

    expect(normalizeLiveServerRoot('')).toBe('')
    expect(normalizeLiveServerRoot('.')).toBe('')
    expect(normalizeLiveServerRoot('./')).toBe('')
    expect(normalizeLiveServerRoot('/')).toBe('')
    expect(normalizeLiveServerRoot('dist/')).toBe('dist')
    expect(normalizeLiveServerRoot('./packages\\web\\dist/')).toBe('packages/web/dist')

    expect(normalizeLiveServerRoot('../outside')).toBeNull()
    expect(normalizeLiveServerRoot('dist/../other')).toBeNull()
    expect(normalizeLiveServerRoot('.git')).toBeNull()
    expect(normalizeLiveServerRoot('sub/.git/hooks')).toBeNull()
    expect(normalizeLiveServerRoot('a//b')).toBeNull()
    expect(normalizeLiveServerRoot('bad\0path')).toBeNull()
    expect(normalizeLiveServerRoot(123)).toBeNull()
  })

  it('normalizes, deduplicates, adds, removes, and merges liveServerRoots', () => {
    const normalized = normalizeLiveServerRoots({
      '/repos/app/.git/': ['dist/', './dist', 'docs', '../bad', '.git', ''],
      '/repos/empty/.git': ['../only-bad'],
      '': ['dist'],
    })
    expect(normalized).toEqual({
      '/repos/app/.git': ['dist', 'docs', ''],
    })

    const added1 = addLiveServerRoot(DEFAULT_SETTINGS, '/repos/app/.git', 'dist/')
    expect(added1).toEqual({ '/repos/app/.git': ['dist'] })

    const addedDup = addLiveServerRoot({ liveServerRoots: added1 }, '/repos/app/.git/', './dist')
    expect(addedDup).toEqual({ '/repos/app/.git': ['dist'] })

    const added2 = addLiveServerRoot({ liveServerRoots: addedDup }, '/repos/app/.git', 'docs')
    expect(liveServerRootsFor({ liveServerRoots: added2 }, '/repos/app/.git')).toEqual(['dist', 'docs'])

    const removed1 = removeLiveServerRoot({ liveServerRoots: added2 }, '/repos/app/.git', 'dist')
    expect(removed1).toEqual({ '/repos/app/.git': ['docs'] })

    const removedAll = removeLiveServerRoot({ liveServerRoots: removed1 }, '/repos/app/.git', 'docs')
    expect(removedAll).toEqual({})

    const merged = mergeSettings(DEFAULT_SETTINGS, {
      liveServerRoots: { '/repos/app/.git/': ['build/', 'build', '../nope'] },
    })
    expect(merged.liveServerRoots).toEqual({ '/repos/app/.git': ['build'] })

    const preserved = mergeSettings(merged, { wordDiff: false })
    expect(preserved.liveServerRoots).toEqual({ '/repos/app/.git': ['build'] })
  })

  it('resolves known roots via commonDir fallback chain so linked worktrees share roots', () => {
    const map = {
      '/repos/app/.git': ['dist', 'docs'],
      '/repos/legacy': ['public'],
    }

    // 1. Explicit commonDir (shared by linked worktree at a different path).
    expect(
      findLiveServerRoots(map, {
        repoPath: '/repos/app.worktrees/feature',
        commonDir: '/repos/app/.git',
      }),
    ).toEqual({ key: '/repos/app/.git', roots: ['dist', 'docs'] })

    // 2. Cached commonDirs mapping when commonDir is not yet provided directly.
    expect(
      findLiveServerRoots(map, {
        repoPath: '/repos/app.worktrees/feature',
        commonDirs: { '/repos/app.worktrees/feature': '/repos/app/.git' },
      }),
    ).toEqual({ key: '/repos/app/.git', roots: ['dist', 'docs'] })

    // 3. Fallback to ${repoPath}/.git.
    expect(findLiveServerRoots(map, { repoPath: '/repos/app' })).toEqual({
      key: '/repos/app/.git',
      roots: ['dist', 'docs'],
    })

    // 4. Fallback to plain repoPath.
    expect(findLiveServerRoots(map, { repoPath: '/repos/legacy' })).toEqual({
      key: '/repos/legacy',
      roots: ['public'],
    })

    expect(findLiveServerRoots(map, { repoPath: '/repos/unknown' })).toBeNull()
  })

  it('builds distinct composite keys per (repoPath, root)', () => {
    expect(liveServerInstanceKey('/repos/app/', '')).toBe(liveServerInstanceKey('/repos/app', '.'))
    expect(liveServerInstanceKey('/repos/app', 'dist/')).toBe(liveServerInstanceKey('/repos/app', './dist'))
    expect(liveServerInstanceKey('/repos/app', '')).not.toBe(liveServerInstanceKey('/repos/app', 'dist'))
    expect(liveServerInstanceKey('/repos/app', 'dist')).not.toBe(liveServerInstanceKey('/repos/app', 'docs'))
  })
})

describe('Windows Pi SDK shell tool setting', () => {
  it('validates allowed shell tool choices and resolves per platform', () => {
    expect(DEFAULT_AI_WINDOWS_SHELL_TOOL).toBe('powershell')
    expect(validWindowsShellTool('powershell')).toBe('powershell')
    expect(validWindowsShellTool('bash')).toBe('bash')
    expect(validWindowsShellTool('cmd')).toBeUndefined()
    expect(validWindowsShellTool('')).toBeUndefined()
    expect(validWindowsShellTool(undefined)).toBeUndefined()
    expect(validWindowsShellTool(null)).toBeUndefined()
    expect(validWindowsShellTool(42)).toBeUndefined()

    expect(effectivePiShellTool(undefined, 'win32')).toBe('powershell')
    expect(effectivePiShellTool({}, 'win32')).toBe('powershell')
    expect(effectivePiShellTool({ windowsShellTool: 'powershell' }, 'win32')).toBe('powershell')
    expect(effectivePiShellTool({ windowsShellTool: 'bash' }, 'win32')).toBe('bash')
    expect(effectivePiShellTool({ windowsShellTool: 'invalid' as never }, 'win32')).toBe('powershell')

    // Non-Windows always resolves to bash regardless of stored preference.
    expect(effectivePiShellTool(undefined, 'darwin')).toBe('bash')
    expect(effectivePiShellTool({ windowsShellTool: 'powershell' }, 'darwin')).toBe('bash')
    expect(effectivePiShellTool({ windowsShellTool: 'powershell' }, 'linux')).toBe('bash')
    expect(effectivePiShellTool({ windowsShellTool: 'bash' }, 'linux')).toBe('bash')
  })

  it('normalizes and merges windowsShellTool while preserving valid cross-OS values', () => {
    const omitted = normalizeAiSettings({ providers: [], defaultModel: null, chatModel: null })
    expect(omitted.windowsShellTool).toBeUndefined()

    const preservedPs = normalizeAiSettings({
      providers: [],
      defaultModel: null,
      chatModel: null,
      windowsShellTool: 'powershell',
    })
    expect(preservedPs.windowsShellTool).toBe('powershell')
    expect(effectivePiShellTool(preservedPs, 'darwin')).toBe('bash')
    expect(effectivePiShellTool(preservedPs, 'win32')).toBe('powershell')

    const invalidNorm = normalizeAiSettings({
      providers: [],
      defaultModel: null,
      chatModel: null,
      windowsShellTool: 'pwsh',
    })
    expect(invalidNorm.windowsShellTool).toBeUndefined()

    const setBash = mergeSettings(DEFAULT_SETTINGS, { ai: { windowsShellTool: 'bash' } })
    expect(setBash.ai.windowsShellTool).toBe('bash')

    // Unrelated patches preserve the stored preference.
    const unrelated = mergeSettings(setBash, { wordDiff: false, ai: { reasoningEffort: 'high' } })
    expect(unrelated.ai.windowsShellTool).toBe('bash')

    const setPs = mergeSettings(unrelated, { ai: { windowsShellTool: 'powershell' } })
    expect(setPs.ai.windowsShellTool).toBe('powershell')

    const stripped = mergeSettings(setPs, { ai: { windowsShellTool: 'invalid' as never } })
    expect(stripped.ai.windowsShellTool).toBeUndefined()
  })
})