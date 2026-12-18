import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SETTINGS,
  findRepoAlias,
  formatRepoTabLabel,
  mergeSettings,
  normalizeRepoAliasKey,
  normalizeRepoAliases,
  repoAliasFor,
  resolveRepoDisplayName,
  setRepoAlias,
} from '@shared/settings'

describe('repoAliases settings helpers', () => {
  it('defaults to an empty object', () => {
    expect(DEFAULT_SETTINGS.repoAliases).toEqual({})
  })

  it('normalizes keys and values and drops malformed or empty entries', () => {
    expect(normalizeRepoAliases(null)).toEqual({})
    expect(normalizeRepoAliases(undefined)).toEqual({})
    expect(normalizeRepoAliases(['a'])).toEqual({})
    expect(normalizeRepoAliases('invalid')).toEqual({})
    expect(
      normalizeRepoAliases({
        '  /repos/alpha/.git/  ': '  Backend API  ',
        'C:\\repos\\beta\\.git\\': 'Frontend',
        '/repos/empty/.git': '   ',
        '   ': 'Ignored',
        '/repos/num/.git': 42,
        '/repos/null/.git': null,
      }),
    ).toEqual({
      '/repos/alpha/.git': 'Backend API',
      'C:/repos/beta/.git': 'Frontend',
    })
  })

  it('mergeSettings preserves repoAliases when omitted and normalizes when patched', () => {
    const withAlias = mergeSettings(DEFAULT_SETTINGS, {
      repoAliases: { '/repos/alpha/.git/': '  Alpha Alias  ', '/repos/blank/.git': ' ' },
    })
    expect(withAlias.repoAliases).toEqual({ '/repos/alpha/.git': 'Alpha Alias' })

    const preserved = mergeSettings(withAlias, { wordDiff: false })
    expect(preserved.repoAliases).toEqual({ '/repos/alpha/.git': 'Alpha Alias' })

    const cleared = mergeSettings(withAlias, { repoAliases: {} })
    expect(cleared.repoAliases).toEqual({})
  })

  it('reads and updates aliases without mutating the input map', () => {
    expect(normalizeRepoAliasKey('///')).toBe('/')
    expect(repoAliasFor(DEFAULT_SETTINGS, null)).toBeUndefined()
    expect(repoAliasFor(DEFAULT_SETTINGS, undefined)).toBeUndefined()
    expect(repoAliasFor(DEFAULT_SETTINGS, '/repos/alpha/.git')).toBeUndefined()

    const original = { '/repos/one/.git': 'One' }
    const added = setRepoAlias({ repoAliases: original }, '/repos/two/.git/', '  Two  ')
    expect(original).toEqual({ '/repos/one/.git': 'One' })
    expect(added).toEqual({ '/repos/one/.git': 'One', '/repos/two/.git': 'Two' })
    expect(repoAliasFor({ repoAliases: added }, '/repos\\two\\.git\\')).toBe('Two')

    const removed = setRepoAlias({ repoAliases: added }, '/repos/two/.git', '   ')
    expect(removed).toEqual({ '/repos/one/.git': 'One' })
  })

  it('finds aliases using explicit commonDir, cached commonDirs, and unopened path fallbacks', () => {
    const aliases = {
      '/repos/main/.git': 'Main Alias',
      '/repos/bare.git': 'Bare Alias',
    }

    // Explicit commonDir matches directly (including linked worktrees).
    expect(findRepoAlias(aliases, { repoPath: '/repos/main.worktrees/feat', commonDir: '/repos/main/.git' })).toEqual({
      key: '/repos/main/.git',
      alias: 'Main Alias',
    })

    // Explicit commonDir does NOT fall back to repoPath/.git when it has no alias.
    expect(findRepoAlias(aliases, { repoPath: '/repos/main', commonDir: '/repos/other/.git' })).toBeNull()

    // Cached commonDirs resolves unopened linked worktrees or symlinks.
    const commonDirs = { '/repos/main.worktrees/feat': '/repos/main/.git' }
    expect(findRepoAlias(aliases, { repoPath: '/repos/main.worktrees/feat', commonDirs })).toEqual({
      key: '/repos/main/.git',
      alias: 'Main Alias',
    })

    // Unopened standard repo falls back to repoPath/.git.
    expect(findRepoAlias(aliases, { repoPath: '/repos/main' })).toEqual({
      key: '/repos/main/.git',
      alias: 'Main Alias',
    })

    // Unopened bare repo falls back to repoPath.
    expect(findRepoAlias(aliases, { repoPath: '/repos/bare.git' })).toEqual({
      key: '/repos/bare.git',
      alias: 'Bare Alias',
    })

    // Unaliased repo returns null.
    expect(findRepoAlias(aliases, { repoPath: '/repos/other' })).toBeNull()
  })

  it('resolves display name as alias, then fallback snapshot name, then folder name', () => {
    const aliases = { '/repos/alpha/.git': 'Custom Alpha' }

    expect(
      resolveRepoDisplayName(aliases, {
        repoPath: '/repos/alpha',
        commonDir: '/repos/alpha/.git',
        fallbackName: 'Snapshot Alpha',
      }),
    ).toBe('Custom Alpha')

    expect(
      resolveRepoDisplayName(aliases, {
        repoPath: '/repos/beta',
        commonDir: '/repos/beta/.git',
        fallbackName: 'Snapshot Beta',
      }),
    ).toBe('Snapshot Beta')

    expect(
      resolveRepoDisplayName(aliases, {
        repoPath: '/repos/gamma',
        fallbackName: '   ',
      }),
    ).toBe('gamma')

    expect(resolveRepoDisplayName(aliases, { repoPath: '/repos/delta/' })).toBe('delta')
  })

  it('formats repository tab labels with linked worktree suffix', () => {
    expect(formatRepoTabLabel('Backend API')).toBe('Backend API')
    expect(formatRepoTabLabel('Backend API', undefined)).toBe('Backend API')
    expect(formatRepoTabLabel('Backend API', '')).toBe('Backend API')
    expect(formatRepoTabLabel('Backend API', 'feat-auth')).toBe('Backend API · feat-auth')
  })
})
