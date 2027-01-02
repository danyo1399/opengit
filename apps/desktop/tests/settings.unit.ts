import { describe, expect, it, vi } from 'vitest'
import {
  addLiveServerRoot,
  AI_PROMPT_CACHE_AFFINITY_MODES,
  AUTO_FETCH_INTERVALS,
  DEFAULT_AI_PROMPT_CACHE_AFFINITY,
  DEFAULT_AI_WINDOWS_SHELL_TOOL,
  DEFAULT_BOTS_SETTINGS,
  DEFAULT_NOTIFICATION_CATEGORY_SETTINGS,
  DEFAULT_SETTINGS,
  DEFAULT_USER_CONTEXT_SETTINGS,
  DEFAULT_USER_CONTEXT_TIMEZONE,
  effectivePiShellTool,
  effectivePromptCacheAffinity,
  findLiveServerRoots,
  isChatModelDisabled,
  isModelDisabled,
  isPromptCacheAffinityApi,
  listIanaTimezones,
  LIVE_SERVER_PREFERRED_PORT,
  liveServerInstanceKey,
  liveServerRootsFor,
  mergeSettings,
  normalizeAiSettings,
  normalizeBotsSettings,
  normalizeIanaTimezone,
  normalizeLiveServerRoot,
  normalizeLiveServerRoots,
  normalizeNotificationCategorySettings,
  normalizeUserContextAboutMe,
  normalizeUserContextName,
  normalizeUserContextSettings,
  reconcileBuiltinCatalogSettings,
  removeLiveServerRoot,
  resolveSystemTimezone,
  USER_CONTEXT_ABOUT_MAX_CHARS,
  USER_CONTEXT_NAME_MAX_CHARS,
  validAutoFetchInterval,
  validPromptCacheAffinity,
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

describe('profile-level bots idle compaction settings', () => {
  it('defaults to 60 minutes, 100k tokens, and proactiveIdleCompact enabled', () => {
    expect(DEFAULT_BOTS_SETTINGS).toEqual({
      resumeCompactIdleMs: 60 * 60 * 1_000,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: true,
      recordAiExchanges: true,
      recordAiMetrics: true,
      messageMaxHops: 5,
      messageCollapseMaxLines: 30,
    })
    expect(DEFAULT_SETTINGS.bots).toEqual(DEFAULT_BOTS_SETTINGS)
  })

  it('normalizes valid values, zero, floats, and invalid inputs safely', () => {
    expect(normalizeBotsSettings(undefined)).toEqual(DEFAULT_BOTS_SETTINGS)
    expect(normalizeBotsSettings(null)).toEqual(DEFAULT_BOTS_SETTINGS)
    expect(normalizeBotsSettings('bad')).toEqual(DEFAULT_BOTS_SETTINGS)
    expect(normalizeBotsSettings([])).toEqual(DEFAULT_BOTS_SETTINGS)

    expect(
      normalizeBotsSettings({
        resumeCompactIdleMs: 0,
        resumeCompactMinTokens: 0,
        proactiveIdleCompact: false,
        messageMaxHops: 0,
        messageCollapseMaxLines: 0,
      }),
    ).toEqual({
      resumeCompactIdleMs: 0,
      resumeCompactMinTokens: 0,
      proactiveIdleCompact: false,
      recordAiExchanges: true,
      recordAiMetrics: true,
      messageMaxHops: 0,
      messageCollapseMaxLines: 0,
    })

    expect(
      normalizeBotsSettings({
        resumeCompactIdleMs: 90_000.9,
        resumeCompactMinTokens: 12_345.7,
        proactiveIdleCompact: true,
        recordAiExchanges: false,
        recordAiMetrics: false,
        messageMaxHops: Number.MAX_SAFE_INTEGER,
        messageCollapseMaxLines: Number.MAX_SAFE_INTEGER,
      }),
    ).toEqual({
      resumeCompactIdleMs: 90_000,
      resumeCompactMinTokens: 12_345,
      proactiveIdleCompact: true,
      recordAiExchanges: false,
      recordAiMetrics: false,
      messageMaxHops: Number.MAX_SAFE_INTEGER,
      messageCollapseMaxLines: Number.MAX_SAFE_INTEGER,
    })

    const customBase = {
      resumeCompactIdleMs: 45 * 60 * 1_000,
      resumeCompactMinTokens: 50_000,
      proactiveIdleCompact: false,
      recordAiExchanges: false,
      recordAiMetrics: false,
      messageMaxHops: 12,
      messageCollapseMaxLines: 40,
    }
    expect(
      normalizeBotsSettings(
        {
          resumeCompactIdleMs: -1,
          resumeCompactMinTokens: Number.NaN,
          proactiveIdleCompact: 'yes',
          recordAiExchanges: 'yes',
          recordAiMetrics: 'yes',
          messageMaxHops: -1,
          messageCollapseMaxLines: -1,
        },
        customBase,
      ),
    ).toEqual(customBase)

    expect(
      normalizeBotsSettings(
        {
          resumeCompactIdleMs: Number.POSITIVE_INFINITY,
          resumeCompactMinTokens: '1000',
          messageMaxHops: 5.5,
          messageCollapseMaxLines: 30.5,
        },
        customBase,
      ),
    ).toEqual(customBase)

    expect(
      normalizeBotsSettings(
        {
          messageMaxHops: Number.MAX_SAFE_INTEGER + 1,
          messageCollapseMaxLines: Number.MAX_SAFE_INTEGER + 1,
        },
        customBase,
      ),
    ).toEqual(customBase)

    expect(
      normalizeBotsSettings(
        {
          messageMaxHops: Number.POSITIVE_INFINITY,
          messageCollapseMaxLines: Number.POSITIVE_INFINITY,
        },
        customBase,
      ),
    ).toEqual(customBase)

    expect(
      normalizeBotsSettings(
        {
          messageMaxHops: '0',
          messageCollapseMaxLines: '0',
        },
        customBase,
      ),
    ).toEqual(customBase)
  })

  it('merges partial bots patches and preserves existing values on unrelated updates', () => {
    const disabledProactive = mergeSettings(DEFAULT_SETTINGS, {
      bots: { proactiveIdleCompact: false },
    })
    expect(disabledProactive.bots).toEqual({
      resumeCompactIdleMs: 60 * 60 * 1_000,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: false,
      recordAiExchanges: true,
      recordAiMetrics: true,
      messageMaxHops: 5,
      messageCollapseMaxLines: 30,
    })

    const adjustedThreshold = mergeSettings(disabledProactive, {
      bots: { resumeCompactIdleMs: 15 * 60 * 1_000 },
    })
    expect(adjustedThreshold.bots).toEqual({
      resumeCompactIdleMs: 15 * 60 * 1_000,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: false,
      recordAiExchanges: true,
      recordAiMetrics: true,
      messageMaxHops: 5,
      messageCollapseMaxLines: 30,
    })

    const unlimitedHops = mergeSettings(adjustedThreshold, {
      bots: { messageMaxHops: 0 },
    })
    expect(unlimitedHops.bots).toEqual({
      resumeCompactIdleMs: 15 * 60 * 1_000,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: false,
      recordAiExchanges: true,
      recordAiMetrics: true,
      messageMaxHops: 0,
      messageCollapseMaxLines: 30,
    })

    const unlimitedCollapse = mergeSettings(unlimitedHops, {
      bots: { messageCollapseMaxLines: 0 },
    })
    expect(unlimitedCollapse.bots.messageCollapseMaxLines).toBe(0)

    const highHops = mergeSettings(unlimitedCollapse, {
      bots: { messageMaxHops: 250_000, messageCollapseMaxLines: 120 },
    })
    expect(highHops.bots.messageMaxHops).toBe(250_000)
    expect(highHops.bots.messageCollapseMaxLines).toBe(120)

    const unrelated = mergeSettings(highHops, { wordDiff: false })
    expect(unrelated.bots).toEqual(highHops.bots)

    const invalid = mergeSettings(highHops, {
      bots: {
        resumeCompactIdleMs: -5,
        resumeCompactMinTokens: -10,
        proactiveIdleCompact: 'nope' as unknown as boolean,
        messageMaxHops: -3,
        messageCollapseMaxLines: -3,
      },
    })
    expect(invalid.bots).toEqual(highHops.bots)
  })
})

describe('profile-level user context settings', () => {
  it('defaults missing userContext to blank name, resolved system IANA timezone (or UTC), and blank aboutMe', () => {
    const detected = resolveSystemTimezone()
    expect(normalizeIanaTimezone(detected)).toBe(detected)
    expect(DEFAULT_USER_CONTEXT_SETTINGS).toEqual({ name: '', timezone: detected, aboutMe: '' })
    expect(DEFAULT_SETTINGS.userContext).toEqual(DEFAULT_USER_CONTEXT_SETTINGS)
    expect(normalizeUserContextSettings(undefined)).toEqual({ name: '', timezone: detected, aboutMe: '' })
    expect(normalizeUserContextSettings(null)).toEqual({ name: '', timezone: detected, aboutMe: '' })
    expect(normalizeUserContextSettings('invalid')).toEqual({ name: '', timezone: detected, aboutMe: '' })
    expect(normalizeUserContextSettings([])).toEqual({ name: '', timezone: detected, aboutMe: '' })
    // Legacy settings objects missing `aboutMe` normalize cleanly without losing existing fields.
    expect(normalizeUserContextSettings({ name: 'Ada', timezone: 'UTC' })).toEqual({
      name: 'Ada',
      timezone: 'UTC',
      aboutMe: '',
    })
  })

  it('falls back to UTC when system timezone cannot be resolved via Intl', () => {
    const spy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => {
      throw new Error('Intl unavailable')
    })
    try {
      expect(resolveSystemTimezone()).toBe(DEFAULT_USER_CONTEXT_TIMEZONE)
      expect(normalizeUserContextSettings(undefined)).toEqual({ name: '', timezone: 'UTC', aboutMe: '' })
    } finally {
      spy.mockRestore()
    }
  })

  it('validates and canonicalizes IANA timezones while rejecting invalid values and raw offsets', () => {
    expect(normalizeIanaTimezone('UTC')).toBe('UTC')
    expect(normalizeIanaTimezone('utc')).toBe('UTC')
    expect(normalizeIanaTimezone('Etc/UTC')).toBe('UTC')
    expect(normalizeIanaTimezone('America/New_York')).toBe('America/New_York')
    expect(normalizeIanaTimezone('  america/new_york  ')).toBe('America/New_York')
    expect(normalizeIanaTimezone('US/Eastern')).toBe('America/New_York')
    expect(normalizeIanaTimezone('Pacific/Auckland')).toBe('Pacific/Auckland')

    expect(normalizeIanaTimezone('')).toBeNull()
    expect(normalizeIanaTimezone('   ')).toBeNull()
    expect(normalizeIanaTimezone('Mars/Olympus')).toBeNull()
    expect(normalizeIanaTimezone('Invalid/Timezone')).toBeNull()
    expect(normalizeIanaTimezone('+05:00')).toBeNull()
    expect(normalizeIanaTimezone('-0400')).toBeNull()
    expect(normalizeIanaTimezone('America/New York')).toBeNull()
    expect(normalizeIanaTimezone('UTC\n')).toBeNull()
    expect(normalizeIanaTimezone('UTC\x00')).toBeNull()
    expect(normalizeIanaTimezone(null)).toBeNull()
    expect(normalizeIanaTimezone(123)).toBeNull()

    const detected = resolveSystemTimezone()
    expect(normalizeUserContextSettings({ name: 'Ada', timezone: 'Mars/Olympus' })).toEqual({
      name: 'Ada',
      timezone: detected,
      aboutMe: '',
    })
    expect(normalizeUserContextSettings({ timezone: '+05:00' })).toEqual({
      name: '',
      timezone: detected,
      aboutMe: '',
    })
  })

  it('normalizes user display name as trimmed single-line text with length cap and blank allowed', () => {
    expect(normalizeUserContextName('')).toBe('')
    expect(normalizeUserContextName('   \t\n  ')).toBe('')
    expect(normalizeUserContextName('  Ada Lovelace  ')).toBe('Ada Lovelace')
    expect(normalizeUserContextName('Ada\r\nLovelace\nIII')).toBe('Ada Lovelace III')
    expect(normalizeUserContextName('Ada\u0000\u0007\u001FLovelace')).toBe('AdaLovelace')
    expect(normalizeUserContextName(42)).toBe('')

    const longName = `${'A'.repeat(USER_CONTEXT_NAME_MAX_CHARS + 25)}`
    expect(normalizeUserContextName(longName)).toBe('A'.repeat(USER_CONTEXT_NAME_MAX_CHARS))
  })

  it('normalizes aboutMe preserving Markdown/newlines/tabs, stripping control chars, and clamping at 4,000 chars', () => {
    expect(USER_CONTEXT_ABOUT_MAX_CHARS).toBe(4_000)
    expect(normalizeUserContextAboutMe('')).toBe('')
    expect(normalizeUserContextAboutMe('   \t\r\n  ')).toBe('')
    expect(normalizeUserContextAboutMe(null)).toBe('')
    expect(normalizeUserContextAboutMe(42)).toBe('')

    expect(
      normalizeUserContextAboutMe('\r\n  Staff engineer.\r\n\r\n- Prefer TypeScript\r- Keep answers concise\n\t- Indented note  \n'),
    ).toBe('Staff engineer.\n\n- Prefer TypeScript\n- Keep answers concise\n\t- Indented note')

    expect(normalizeUserContextAboutMe('Hello\u0000\u0007\u000B\u001F\u007F\u009F\tworld\nLine 2')).toBe(
      'Hello\tworld\nLine 2',
    )

    const exactLimit = 'X'.repeat(USER_CONTEXT_ABOUT_MAX_CHARS)
    expect(normalizeUserContextAboutMe(exactLimit)).toBe(exactLimit)

    const overLimit = `${'A'.repeat(USER_CONTEXT_ABOUT_MAX_CHARS + 120)}`
    expect(normalizeUserContextAboutMe(overLimit)).toBe('A'.repeat(USER_CONTEXT_ABOUT_MAX_CHARS))

    // Does not leave a dangling UTF-16 high surrogate at the 4,000-character clamp boundary.
    const surrogateBoundary = `${'A'.repeat(USER_CONTEXT_ABOUT_MAX_CHARS - 1)}🚀extra`
    expect(normalizeUserContextAboutMe(surrogateBoundary)).toBe('A'.repeat(USER_CONTEXT_ABOUT_MAX_CHARS - 1))
  })

  it('preserves valid stored timezone, name, and aboutMe across unrelated settings merges and partial patches', () => {
    const saved = mergeSettings(DEFAULT_SETTINGS, {
      userContext: {
        name: '  Grace Hopper  ',
        timezone: 'America/New_York',
        aboutMe: '  Compiler pioneer.\r\n\r\n- Prefer terse summaries  ',
      },
    })
    expect(saved.userContext).toEqual({
      name: 'Grace Hopper',
      timezone: 'America/New_York',
      aboutMe: 'Compiler pioneer.\n\n- Prefer terse summaries',
    })

    // Unrelated updates must not reset stored timezone, name, or aboutMe.
    const afterUnrelated = mergeSettings(saved, {
      wordDiff: false,
      bots: { resumeCompactIdleMs: 15 * 60_000 },
    })
    expect(afterUnrelated.userContext).toEqual({
      name: 'Grace Hopper',
      timezone: 'America/New_York',
      aboutMe: 'Compiler pioneer.\n\n- Prefer terse summaries',
    })

    // Partial userContext patch keeps the other fields intact.
    const renamedOnly = mergeSettings(afterUnrelated, {
      userContext: { name: 'Grace' },
    })
    expect(renamedOnly.userContext).toEqual({
      name: 'Grace',
      timezone: 'America/New_York',
      aboutMe: 'Compiler pioneer.\n\n- Prefer terse summaries',
    })

    const aboutOnly = mergeSettings(renamedOnly, {
      userContext: { aboutMe: 'Updated profile notes.' },
    })
    expect(aboutOnly.userContext).toEqual({
      name: 'Grace',
      timezone: 'America/New_York',
      aboutMe: 'Updated profile notes.',
    })

    // Invalid timezone or non-string aboutMe patch preserves prior valid stored values.
    const invalidPatch = mergeSettings(aboutOnly, {
      userContext: { timezone: 'Mars/Olympus', aboutMe: null as unknown as string },
    })
    expect(invalidPatch.userContext).toEqual({
      name: 'Grace',
      timezone: 'America/New_York',
      aboutMe: 'Updated profile notes.',
    })

    // Explicit override persists and blank name/aboutMe are allowed.
    const explicitOverride = mergeSettings(invalidPatch, {
      userContext: { name: '   ', timezone: 'Europe/London', aboutMe: '   \n\t  ' },
    })
    expect(explicitOverride.userContext).toEqual({
      name: '',
      timezone: 'Europe/London',
      aboutMe: '',
    })
  })

  it('lists selectable IANA timezones including UTC and any valid current stored timezone', () => {
    const zones = listIanaTimezones('America/New_York')
    expect(zones[0]).toBe('UTC')
    expect(zones).toContain('America/New_York')
    expect(zones).toContain(resolveSystemTimezone())
    expect(new Set(zones).size).toBe(zones.length)
  })
})

describe('notification category settings', () => {
  it('defaults to user-initiated and explicit bot notifications enabled, routine and automated disabled', () => {
    expect(DEFAULT_NOTIFICATION_CATEGORY_SETTINGS).toEqual({
      userInitiated: true,
      botNotifications: true,
      cardReminders: true,
      routineSuccess: false,
      automatedCompletions: false,
    })
    expect(DEFAULT_SETTINGS.notificationCategories).toEqual(DEFAULT_NOTIFICATION_CATEGORY_SETTINGS)
  })

  it('merges partial notificationCategories patches cleanly and normalizes corrupt fields', () => {
    const enabledRoutines = mergeSettings(DEFAULT_SETTINGS, {
      notificationCategories: { routineSuccess: true },
    })
    expect(enabledRoutines.notificationCategories).toEqual({
      userInitiated: true,
      botNotifications: true,
      cardReminders: true,
      routineSuccess: true,
      automatedCompletions: false,
    })

    // Unrelated patch preserves customized category toggles.
    const unrelated = mergeSettings(enabledRoutines, { wordDiff: false })
    expect(unrelated.notificationCategories).toEqual(enabledRoutines.notificationCategories)

    // Corrupt field falls back to current valid value while valid fields apply.
    const mixed = mergeSettings(unrelated, {
      notificationCategories: {
        botNotifications: false,
        routineSuccess: 'nope' as unknown as boolean,
      },
    })
    expect(mixed.notificationCategories).toEqual({
      userInitiated: true,
      botNotifications: false,
      cardReminders: true,
      routineSuccess: true,
      automatedCompletions: false,
    })

    expect(
      normalizeNotificationCategorySettings({ userInitiated: 'bad', automatedCompletions: true }),
    ).toEqual({
      userInitiated: true,
      botNotifications: true,
      cardReminders: true,
      routineSuccess: false,
      automatedCompletions: true,
    })
  })
})

describe('AI provider promptCacheAffinity settings', () => {
  it('validates allowed affinity modes, API eligibility, and default fallback to auto', () => {
    expect(DEFAULT_AI_PROMPT_CACHE_AFFINITY).toBe('auto')
    expect(AI_PROMPT_CACHE_AFFINITY_MODES).toEqual(['auto', 'openai', 'openrouter', 'off'])

    for (const mode of AI_PROMPT_CACHE_AFFINITY_MODES) {
      expect(validPromptCacheAffinity(mode)).toBe(mode)
    }
    expect(validPromptCacheAffinity('anthropic')).toBeUndefined()
    expect(validPromptCacheAffinity('')).toBeUndefined()
    expect(validPromptCacheAffinity(null)).toBeUndefined()
    expect(validPromptCacheAffinity(123)).toBeUndefined()

    expect(effectivePromptCacheAffinity(undefined)).toBe('auto')
    expect(effectivePromptCacheAffinity({})).toBe('auto')
    expect(effectivePromptCacheAffinity({ promptCacheAffinity: 'openai' })).toBe('openai')
    expect(effectivePromptCacheAffinity({ promptCacheAffinity: 'openrouter' })).toBe('openrouter')
    expect(effectivePromptCacheAffinity({ promptCacheAffinity: 'off' })).toBe('off')
    expect(effectivePromptCacheAffinity({ promptCacheAffinity: 'invalid' as never })).toBe('auto')

    expect(isPromptCacheAffinityApi('openai-completions')).toBe(true)
    expect(isPromptCacheAffinityApi('openai-responses')).toBe(true)
    expect(isPromptCacheAffinityApi('anthropic-messages')).toBe(false)
    expect(isPromptCacheAffinityApi('google-generative-ai')).toBe(false)
    expect(isPromptCacheAffinityApi('bedrock-converse-stream')).toBe(false)
    expect(isPromptCacheAffinityApi('mistral-conversations')).toBe(false)
    expect(isPromptCacheAffinityApi(undefined)).toBe(false)
  })

  it('normalizes and merges promptCacheAffinity across built-in and custom providers', () => {
    const normalized = normalizeAiSettings({
      providers: [
        {
          id: 'openai',
          name: 'OpenAI',
          kind: 'builtin',
          enabled: true,
          apiKey: 'sk-test',
          promptCacheAffinity: 'off',
          models: [],
        },
        {
          id: 'proxy',
          name: 'Proxy',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:4000/v1',
          apiKey: '',
          promptCacheAffinity: 'openrouter',
          models: [{ id: 'm1' }],
        },
        {
          id: 'bad',
          name: 'Bad',
          kind: 'custom',
          enabled: true,
          api: 'openai-responses',
          baseUrl: 'http://127.0.0.1:4001/v1',
          apiKey: '',
          promptCacheAffinity: 'bogus',
          models: [{ id: 'm2' }],
        },
      ],
      defaultModel: null,
      chatModel: null,
    })

    expect(normalized.providers[0]?.promptCacheAffinity).toBe('off')
    expect(normalized.providers[1]?.promptCacheAffinity).toBe('openrouter')
    expect(normalized.providers[2]?.promptCacheAffinity).toBeUndefined()

    const merged = mergeSettings(DEFAULT_SETTINGS, {
      ai: {
        providers: [
          {
            id: 'proxy',
            name: 'Proxy',
            kind: 'custom',
            enabled: true,
            api: 'openai-completions',
            baseUrl: 'http://127.0.0.1:4000/v1',
            apiKey: '',
            promptCacheAffinity: 'openai',
            models: [{ id: 'm1' }],
          },
          {
            id: 'invalid',
            name: 'Invalid',
            kind: 'custom',
            enabled: true,
            api: 'openai-completions',
            baseUrl: 'http://127.0.0.1:4002/v1',
            apiKey: '',
            promptCacheAffinity: 'not-a-mode' as never,
            models: [{ id: 'm2' }],
          },
        ],
      },
    })
    expect(merged.ai.providers[0]?.promptCacheAffinity).toBe('openai')
    expect(merged.ai.providers[1]?.promptCacheAffinity).toBeUndefined()
  })
})

describe('AI disabledModels and knownBuiltinModels normalization & baseline reconciliation', () => {
  it('distinguishes undefined (pre-feature rollout) from [] (initialized empty baseline) across normalizeAiSettings and mergeSettings', () => {
    const preFeature = normalizeAiSettings({ providers: [], defaultModel: null, chatModel: null })
    expect(preFeature.knownBuiltinModels).toBeUndefined()
    expect(preFeature.disabledModels).toBeUndefined()

    const initializedEmpty = normalizeAiSettings({
      providers: [],
      defaultModel: null,
      chatModel: null,
      knownBuiltinModels: [],
      disabledModels: [],
      chatDisabledModels: [],
    })
    // Empty knownBuiltinModels MUST stay [] (never coerced to undefined).
    expect(initializedEmpty.knownBuiltinModels).toEqual([])
    // disabledModels and chatDisabledModels keep empty-array omission.
    expect(initializedEmpty.disabledModels).toBeUndefined()
    expect(initializedEmpty.chatDisabledModels).toBeUndefined()

    // Invalid/non-canonical entries in knownBuiltinModels still preserve an initialized [] baseline.
    const onlyInvalid = normalizeAiSettings({
      providers: [],
      defaultModel: null,
      chatModel: null,
      knownBuiltinModels: ['not-a-key', '/missing-provider', 'missing-model/', 42],
    })
    expect(onlyInvalid.knownBuiltinModels).toEqual([])

    // Deduplicates and canonicalizes valid provider/modelId keys while preserving order.
    const populated = normalizeAiSettings({
      providers: [],
      defaultModel: null,
      chatModel: null,
      knownBuiltinModels: [' anthropic/claude-1 ', 'anthropic/claude-1', 'openai/gpt-5', 'bad'],
      disabledModels: ['openai/gpt-5', 'openai/gpt-5', 'bad'],
      chatDisabledModels: ['anthropic/claude-1'],
    })
    expect(populated.knownBuiltinModels).toEqual(['anthropic/claude-1', 'openai/gpt-5'])
    expect(populated.disabledModels).toEqual(['openai/gpt-5'])
    expect(populated.chatDisabledModels).toEqual(['anthropic/claude-1'])
    expect(isModelDisabled(populated, { provider: 'openai', id: 'gpt-5' })).toBe(true)
    expect(isModelDisabled(populated, { provider: 'anthropic', id: 'claude-1' })).toBe(false)
    expect(isChatModelDisabled(populated, { provider: 'anthropic', id: 'claude-1' })).toBe(true)
    expect(isChatModelDisabled(populated, { provider: 'openai', id: 'gpt-5' })).toBe(false)

    // mergeSettings preserves knownBuiltinModels: [] across unrelated and AI patches.
    const withEmptyBaseline = mergeSettings(DEFAULT_SETTINGS, { ai: { knownBuiltinModels: [] } })
    expect(withEmptyBaseline.ai.knownBuiltinModels).toEqual([])
    const afterUnrelated = mergeSettings(withEmptyBaseline, { wordDiff: false })
    expect(afterUnrelated.ai.knownBuiltinModels).toEqual([])
    const afterAiPatch = mergeSettings(afterUnrelated, { ai: { reasoningEffort: 'high' } })
    expect(afterAiPatch.ai.knownBuiltinModels).toEqual([])

    // mergeSettings keeps disabledModels independent of chatDisabledModels and strips disabledModels when cleared.
    const withBoth = mergeSettings(afterAiPatch, {
      ai: {
        disabledModels: ['anthropic/claude-new'],
        chatDisabledModels: ['anthropic/claude-old'],
      },
    })
    expect(withBoth.ai.disabledModels).toEqual(['anthropic/claude-new'])
    expect(withBoth.ai.chatDisabledModels).toEqual(['anthropic/claude-old'])
    const clearedGlobal = mergeSettings(withBoth, { ai: { disabledModels: [] } })
    expect(clearedGlobal.ai.disabledModels).toBeUndefined()
    expect(clearedGlobal.ai.chatDisabledModels).toEqual(['anthropic/claude-old'])
    expect(clearedGlobal.ai.knownBuiltinModels).toEqual([])
  })

  it('reconciles rollout seeding, empty baseline, first-provider seeding, new discovery auto-disable, reappearance, and exemptions', () => {
    const catalog = new Map<string, string[]>([
      ['anthropic', ['claude-1', 'claude-2']],
      ['openai', ['gpt-1']],
    ])

    // 1. Pre-feature rollout with configured Anthropic -> seeds enabled, no disabledModels additions.
    const rolloutAi = normalizeAiSettings({
      providers: [
        { id: 'anthropic', name: 'Anthropic', kind: 'builtin', enabled: true, apiKey: 'sk-ant', models: [] },
        { id: 'local', name: 'Local', kind: 'custom', enabled: true, api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', apiKey: '', models: [{ id: 'llama' }] },
      ],
      defaultModel: null,
      chatModel: null,
    })
    const rolloutRes = reconcileBuiltinCatalogSettings(rolloutAi, catalog)
    expect(rolloutRes.seededEnabled).toEqual(['anthropic/claude-1', 'anthropic/claude-2'])
    expect(rolloutRes.autoDisabled).toEqual([])
    expect(rolloutRes.nextAi?.knownBuiltinModels).toEqual(['anthropic/claude-1', 'anthropic/claude-2'])
    expect(rolloutRes.nextAi?.disabledModels).toBeUndefined()

    // 2. Pre-feature rollout with NO built-in providers -> initializes knownBuiltinModels: [].
    const customOnlyAi = normalizeAiSettings({
      providers: [
        { id: 'local', name: 'Local', kind: 'custom', enabled: true, api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', apiKey: '', models: [{ id: 'llama' }] },
      ],
      defaultModel: null,
      chatModel: null,
    })
    const customOnlyRes = reconcileBuiltinCatalogSettings(customOnlyAi, catalog)
    expect(customOnlyRes.nextAi?.knownBuiltinModels).toEqual([])
    expect(customOnlyRes.nextAi?.disabledModels).toBeUndefined()
    // Re-running with initialized [] is a no-op.
    expect(reconcileBuiltinCatalogSettings(customOnlyRes.nextAi!, catalog).nextAi).toBeNull()

    // 3. Subsequent discovery on already-seeded Anthropic (including a user-added model sharing an ID).
    const withUserExtra = {
      ...rolloutRes.nextAi!,
      providers: rolloutRes.nextAi!.providers.map((p) =>
        p.id === 'anthropic' ? { ...p, models: [{ id: 'claude-user-added', images: true }] } : p,
      ),
    }
    const updatedCatalog = new Map<string, string[]>([
      ['anthropic', ['claude-1', 'claude-3-new', 'claude-user-added']],
      ['openai', ['gpt-1']],
    ])
    const discoveryRes = reconcileBuiltinCatalogSettings(withUserExtra, updatedCatalog)
    expect(discoveryRes.autoDisabled).toEqual(['anthropic/claude-3-new'])
    expect(discoveryRes.seededEnabled).toEqual(['anthropic/claude-user-added'])
    // claude-2 was temporarily removed from catalog, yet MUST remain in knownBuiltinModels.
    expect(discoveryRes.nextAi?.knownBuiltinModels).toEqual([
      'anthropic/claude-1',
      'anthropic/claude-2',
      'anthropic/claude-3-new',
      'anthropic/claude-user-added',
    ])
    expect(discoveryRes.nextAi?.disabledModels).toEqual(['anthropic/claude-3-new'])

    // 4. claude-2 reappears in a later refresh -> NOT treated as new or disabled.
    const reappearRes = reconcileBuiltinCatalogSettings(discoveryRes.nextAi!, catalog)
    expect(reappearRes.nextAi).toBeNull()

    // 5. First-time setup of OpenAI on already-initialized profile -> seeds OpenAI models enabled!
    const withOpenAi = {
      ...discoveryRes.nextAi!,
      providers: [
        ...discoveryRes.nextAi!.providers,
        { id: 'openai', name: 'OpenAI', kind: 'builtin' as const, enabled: true, apiKey: 'sk-oai', models: [] },
      ],
    }
    const firstOpenAiRes = reconcileBuiltinCatalogSettings(withOpenAi, catalog)
    expect(firstOpenAiRes.seededEnabled).toEqual(['openai/gpt-1'])
    expect(firstOpenAiRes.autoDisabled).toEqual([])
    expect(firstOpenAiRes.nextAi?.disabledModels).toEqual(['anthropic/claude-3-new'])

    // 6. Subsequent OpenAI refresh discovers gpt-2 -> auto-disabled!
    const openAiNewCatalog = new Map<string, string[]>([
      ['anthropic', ['claude-1', 'claude-2']],
      ['openai', ['gpt-1', 'gpt-2-new']],
    ])
    const openAiDiscoveryRes = reconcileBuiltinCatalogSettings(firstOpenAiRes.nextAi!, openAiNewCatalog)
    expect(openAiDiscoveryRes.autoDisabled).toEqual(['openai/gpt-2-new'])
    expect(openAiDiscoveryRes.nextAi?.disabledModels).toEqual(['anthropic/claude-3-new', 'openai/gpt-2-new'])
  })
})
