import { describe, expect, it, vi } from 'vitest'
import type { Branch, GitflowConfig, Ref, Remote } from '@opengit/core'
import { defaultBranchName, describeDefaultBranch, remoteHeadBranch, resolveDefaultBranchCheckout } from '../src/shared/defaultBranch'

vi.mock('@renderer/state/appStore', () => ({ useApp: { getState: () => ({ settings: { ai: {} } }) } }))
vi.mock('@renderer/state/forge', () => ({ forgeOf: vi.fn(), isGitHub: vi.fn(() => false) }))
vi.mock('@renderer/state/uiStore', () => ({ toast: vi.fn() }))
vi.mock('@renderer/ui/prompt', () => ({ prompt: vi.fn() }))
vi.mock('@renderer/ui/confirm', () => ({ confirm: vi.fn() }))
vi.mock('@renderer/api/client', () => ({ api: {}, errorMessage: (e: Error) => e.message }))

const { resolvePullRequestBaseBranch } = await import('../src/renderer/src/state/actions/github')

const local = (name: string, overrides: Partial<Branch> = {}): Branch => ({
  name,
  shortName: name,
  sha: `sha-${name}`,
  isLocal: true,
  isRemote: false,
  isCurrent: false,
  ahead: 0,
  behind: 0,
  gone: false,
  ...overrides,
})

const tracking = (remote: string, branch: string, sha = `sha-${branch}`): Branch => ({
  name: `${remote}/${branch}`,
  shortName: branch,
  sha,
  isLocal: false,
  isRemote: true,
  remote,
  isCurrent: false,
  ahead: 0,
  behind: 0,
  gone: false,
})

const remoteHead = (remote: string, sha: string, targetBranch?: string): Ref => ({
  name: `refs/remotes/${remote}/HEAD`,
  shortName: `${remote}/HEAD`,
  type: 'remote',
  sha,
  remote,
  remoteBranch: 'HEAD',
  ...(targetBranch ? { symref: `refs/remotes/${remote}/${targetBranch}` } : {}),
})

const gitflow = (develop: string, main = 'main'): GitflowConfig => ({
  main,
  develop,
  feature: 'feature/',
  release: 'release/',
  hotfix: 'hotfix/',
  versionTag: 'v',
})

const remoteInfo = (name: string, isDefault = false): Remote => ({
  name,
  fetchUrl: `https://example.com/${name}.git`,
  isDefault,
})

describe('defaultBranchName', () => {
  it("takes Gitflow's develop branch over the remote's default branch", () => {
    const branches = [local('main'), local('develop'), tracking('origin', 'main')]
    const refs = [remoteHead('origin', 'sha-main', 'main')]
    expect(defaultBranchName({ branches, refs, gitflow: gitflow('develop') })).toBe('develop')
  })

  it("takes the remote's default branch when Gitflow is not initialised", () => {
    const branches = [local('main'), local('develop'), tracking('origin', 'develop')]
    const refs = [remoteHead('origin', 'sha-develop', 'develop')]
    expect(defaultBranchName({ branches, refs, gitflow: null })).toBe('develop')
  })

  it('prefers a local branch over a remote-tracking one and names the remote one when there is no local branch', () => {
    const remoteOnly = [local('main'), tracking('origin', 'develop')]
    expect(defaultBranchName({ branches: remoteOnly, refs: [remoteHead('origin', 'sha-develop', 'develop')], gitflow: null })).toBe('origin/develop')

    const withLocal = [...remoteOnly, local('develop')]
    expect(defaultBranchName({ branches: withLocal, refs: [remoteHead('origin', 'sha-develop', 'develop')], gitflow: null })).toBe('develop')
  })

  it('resolves remote HEAD accurately when multiple remote branches share a commit, with or without symref', () => {
    const branches = [tracking('origin', 'a-feature', 'sha-shared'), tracking('origin', 'main', 'sha-shared')]

    const withSymref = remoteHead('origin', 'sha-shared', 'main')
    expect(remoteHeadBranch(withSymref, branches)?.shortName).toBe('main')
    expect(defaultBranchName({ branches, refs: [withSymref], gitflow: null })).toBe('origin/main')

    const withoutSymref = remoteHead('origin', 'sha-shared')
    expect(remoteHeadBranch(withoutSymref, branches)?.shortName).toBe('main')
    expect(defaultBranchName({ branches, refs: [withoutSymref], gitflow: null })).toBe('origin/main')
  })

  it('respects remote priority (isDefault, then origin, then alphabetical) and keeps the winning remote', () => {
    const branches = [tracking('backup', 'develop', 'sha-backup'), tracking('origin', 'develop', 'sha-origin'), tracking('upstream', 'trunk', 'sha-upstream')]
    const refs = [remoteHead('backup', 'sha-backup', 'develop'), remoteHead('origin', 'sha-origin', 'develop'), remoteHead('upstream', 'sha-upstream', 'trunk')]

    expect(defaultBranchName({ branches, refs, gitflow: null })).toBe('origin/develop')
    expect(
      defaultBranchName({
        branches,
        refs,
        remotes: [remoteInfo('backup'), remoteInfo('origin'), remoteInfo('upstream', true)],
        gitflow: null,
      }),
    ).toBe('upstream/trunk')
  })

  it('skips remote-only candidates when localOnly is true', () => {
    const branches = [local('main'), local('feat', { isCurrent: true }), tracking('origin', 'develop')]
    const refs = [remoteHead('origin', 'sha-develop', 'develop')]
    expect(defaultBranchName({ branches, refs, gitflow: null }, { localOnly: true })).toBe('main')

    const onlyCurrent = [local('feat', { isCurrent: true }), tracking('origin', 'develop')]
    expect(defaultBranchName({ branches: onlyCurrent, refs, gitflow: null }, { localOnly: true })).toBe('feat')
  })

  it('falls back past an excluded branch to Gitflow main and avoids returning the excluded current branch', () => {
    const branches = [local('develop', { isCurrent: true }), local('production')]
    expect(defaultBranchName({ branches, refs: [], gitflow: gitflow('develop', 'production') }, { exclude: 'develop' })).toBe('production')

    const sole = [local('main', { isCurrent: true })]
    expect(defaultBranchName({ branches: sole, refs: [], gitflow: null }, { exclude: 'main' })).toBeUndefined()
  })

  it('falls back to main, then master, then the checked-out branch', () => {
    expect(defaultBranchName({ branches: [local('main')], refs: [], gitflow: null })).toBe('main')
    expect(defaultBranchName({ branches: [local('master')], refs: [], gitflow: null })).toBe('master')
    expect(defaultBranchName({ branches: [local('release/1.0', { isCurrent: true })], refs: [], gitflow: null })).toBe('release/1.0')
    expect(defaultBranchName({ branches: [], refs: [], gitflow: null })).toBeUndefined()
  })

  it('honors defaultBranchOverride ahead of Gitflow develop and remote HEAD', () => {
    const branches = [local('main'), local('develop'), local('release/next'), tracking('origin', 'main')]
    const refs = [remoteHead('origin', 'sha-main', 'main')]
    expect(
      defaultBranchName({
        branches,
        refs,
        gitflow: gitflow('develop'),
        defaultBranchOverride: 'release/next',
      }),
    ).toBe('release/next')
  })

  it('handles remote-only, localOnly, exclude, multiple remotes, and stale overrides cleanly', () => {
    const branches = [
      local('main', { isCurrent: true }),
      tracking('backup', 'trunk', 'sha-backup'),
      tracking('origin', 'trunk', 'sha-origin'),
      tracking('upstream', 'trunk', 'sha-upstream'),
    ]
    const refs = [remoteHead('origin', 'sha-main', 'main')]

    // Remote-only override follows remote priority and skips when localOnly is true.
    expect(defaultBranchName({ branches, refs, gitflow: null, defaultBranchOverride: 'trunk' })).toBe('origin/trunk')
    expect(
      defaultBranchName({
        branches,
        refs,
        remotes: [remoteInfo('backup'), remoteInfo('origin'), remoteInfo('upstream', true)],
        gitflow: null,
        defaultBranchOverride: 'trunk',
      }),
    ).toBe('upstream/trunk')
    expect(defaultBranchName({ branches, refs, gitflow: null, defaultBranchOverride: 'trunk' }, { localOnly: true })).toBe('main')

    // Excluded override falls through to next candidate.
    expect(
      defaultBranchName(
        { branches: [local('develop'), local('main')], refs, gitflow: null, defaultBranchOverride: 'develop' },
        { exclude: 'develop' },
      ),
    ).toBe('main')

    // Empty, whitespace, refs/heads/-prefixed, or missing overrides fall back silently.
    expect(defaultBranchName({ branches: [local('main'), local('develop')], refs, gitflow: null, defaultBranchOverride: '  refs/heads/develop  ' })).toBe('develop')
    expect(defaultBranchName({ branches, refs, gitflow: null, defaultBranchOverride: '   ' })).toBe('main')
    expect(defaultBranchName({ branches, refs, gitflow: null, defaultBranchOverride: 'nonexistent' })).toBe('main')
  })
})

describe('describeDefaultBranch', () => {
  it('reports active overrides, stale overrides with fallback, and automatic sources', () => {
    const branches = [local('main'), local('develop'), tracking('origin', 'main')]
    const refs = [remoteHead('origin', 'sha-main', 'main')]

    expect(describeDefaultBranch({ branches, refs, gitflow: null, defaultBranchOverride: 'develop' })).toEqual({
      branch: 'develop',
      source: 'override',
      override: 'develop',
      overrideStale: false,
      autoBranch: 'main',
      autoSource: 'remote-head',
    })

    expect(describeDefaultBranch({ branches, refs, gitflow: null, defaultBranchOverride: 'deleted' })).toEqual({
      branch: 'main',
      source: 'remote-head',
      override: 'deleted',
      overrideStale: true,
      autoBranch: 'main',
      autoSource: 'remote-head',
    })

    expect(describeDefaultBranch({ branches, refs, gitflow: gitflow('develop'), defaultBranchOverride: null })).toEqual({
      branch: 'develop',
      source: 'gitflow',
      override: null,
      overrideStale: false,
      autoBranch: 'develop',
      autoSource: 'gitflow',
    })
  })
})

describe('resolvePullRequestBaseBranch', () => {
  it('lets explicit override win over Gitflow and remote HEAD while respecting explicit options.into', () => {
    const state = {
      branches: [local('main'), local('develop'), local('hotfix/urgent'), tracking('origin', 'staging')],
      refs: [remoteHead('origin', 'sha-main', 'main')],
      remotes: [remoteInfo('origin', true)],
      gitflow: gitflow('develop', 'main'),
      defaultBranchOverride: 'staging',
    }

    // Override wins even for a Gitflow hotfix branch and works for remote-only override targets.
    expect(resolvePullRequestBaseBranch({ state, head: 'hotfix/urgent', remoteDefaultBranch: 'main', override: 'staging' })).toEqual({
      defaultBranch: 'staging',
      bases: ['staging', 'main', 'develop'],
    })

    // Explicit `into` (e.g. drag-and-drop) still takes precedence over override.
    expect(
      resolvePullRequestBaseBranch({ state, head: 'hotfix/urgent', remoteDefaultBranch: 'main', override: 'staging', into: 'develop' }),
    ).toEqual({
      defaultBranch: 'staging',
      bases: ['develop', 'staging', 'main'],
    })

    // Override equal to head or stale falls back to Gitflow target.
    expect(
      resolvePullRequestBaseBranch({
        state: { ...state, defaultBranchOverride: 'hotfix/urgent' },
        head: 'hotfix/urgent',
        remoteDefaultBranch: 'main',
        override: 'hotfix/urgent',
      }).defaultBranch,
    ).toBe('main')
    expect(
      resolvePullRequestBaseBranch({
        state: { ...state, defaultBranchOverride: 'stale' },
        head: 'hotfix/urgent',
        remoteDefaultBranch: 'main',
        override: 'stale',
      }).defaultBranch,
    ).toBe('main')
  })
})

describe('resolveDefaultBranchCheckout', () => {
  it('resolves the checkout holding the default branch and marks whether it is the current checkout', () => {
    const source = {
      branches: [local('main'), local('feat/demo'), tracking('origin', 'main')],
      refs: [remoteHead('origin', 'sha-main', 'main')],
      remotes: [remoteInfo('origin', true)],
      gitflow: null,
      defaultBranchOverride: null,
    }
    const worktrees = [
      { path: '/repo', name: 'repo', branch: 'main', isMain: true, isBare: false, prunable: false },
      { path: '/repo-wt', name: 'repo-wt', branch: 'feat/demo', isMain: false, isBare: false, prunable: false },
    ]

    expect(resolveDefaultBranchCheckout(source, worktrees, '/repo-wt')).toEqual({
      branch: 'main',
      source: 'remote-head',
      checkout: worktrees[0],
      isCurrent: false,
    })

    expect(resolveDefaultBranchCheckout(source, worktrees, '/repo/')).toEqual({
      branch: 'main',
      source: 'remote-head',
      checkout: worktrees[0],
      isCurrent: true,
    })
  })

  it('honors opengit.defaultBranch override even when the overridden branch is in a linked worktree', () => {
    const source = {
      branches: [local('main'), local('develop'), local('feat/demo')],
      refs: [remoteHead('origin', 'sha-main', 'main')],
      remotes: [remoteInfo('origin', true)],
      gitflow: null,
      defaultBranchOverride: 'develop',
    }
    const worktrees = [
      { path: '/repo', name: 'repo', branch: 'main', isMain: true, isBare: false, prunable: false },
      { path: '/repo-dev', name: 'repo-dev', branch: 'develop', isMain: false, isBare: false, prunable: false },
      { path: '/repo-feat', name: 'repo-feat', branch: 'feat/demo', isMain: false, isBare: false, prunable: false },
    ]

    expect(resolveDefaultBranchCheckout(source, worktrees, '/repo-feat')).toEqual({
      branch: 'develop',
      source: 'override',
      checkout: worktrees[1],
      isCurrent: false,
    })
    expect(resolveDefaultBranchCheckout(source, worktrees, '/repo')).toEqual({
      branch: 'develop',
      source: 'override',
      checkout: worktrees[1],
      isCurrent: false,
    })
  })

  it('falls back cleanly on a stale override and returns null checkout when default branch is not checked out or remote-only', () => {
    const worktrees = [
      { path: '/repo', name: 'repo', branch: 'main', isMain: true, isBare: false, prunable: false },
      { path: '/repo-feat', name: 'repo-feat', branch: 'feat/demo', isMain: false, isBare: false, prunable: false },
      { path: '/repo-gone', name: 'repo-gone', branch: 'develop', isMain: false, isBare: false, prunable: true },
    ]

    // Stale override falls back to main checkout.
    expect(
      resolveDefaultBranchCheckout(
        {
          branches: [local('main'), local('feat/demo')],
          refs: [],
          gitflow: null,
          defaultBranchOverride: 'deleted-branch',
        },
        worktrees,
        '/repo-feat',
      ),
    ).toEqual({
      branch: 'main',
      source: 'fallback',
      checkout: worktrees[0],
      isCurrent: false,
    })

    // Valid local override whose only matching worktree is prunable returns checkout: null (never matches main).
    expect(
      resolveDefaultBranchCheckout(
        {
          branches: [local('main'), local('develop'), local('feat/demo')],
          refs: [],
          gitflow: null,
          defaultBranchOverride: 'develop',
        },
        worktrees,
        '/repo-feat',
      ),
    ).toEqual({
      branch: 'develop',
      source: 'override',
      checkout: null,
      isCurrent: false,
    })

    // Remote-only override does not falsely resolve to the main worktree.
    expect(
      resolveDefaultBranchCheckout(
        {
          branches: [local('main'), tracking('origin', 'trunk')],
          refs: [],
          gitflow: null,
          defaultBranchOverride: 'trunk',
        },
        worktrees,
        '/repo-feat',
      ),
    ).toEqual({
      branch: 'origin/trunk',
      source: 'override',
      checkout: null,
      isCurrent: false,
    })
  })
})
