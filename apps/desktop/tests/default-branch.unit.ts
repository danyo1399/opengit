import { describe, expect, it } from 'vitest'
import type { Branch, GitflowConfig, Ref, Remote } from '@opengit/core'
import { defaultBranchName, remoteHeadBranch } from '../src/shared/defaultBranch'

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
})
