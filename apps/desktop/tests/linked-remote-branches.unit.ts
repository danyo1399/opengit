import { describe, expect, it } from 'vitest'
import type { Branch, Remote } from '@opengit/core'
import { linkedRemoteBranches } from '@renderer/util/refs'

const sha = 'a'.repeat(40)

function local(name: string, overrides: Partial<Branch> = {}): Branch {
  return {
    name,
    shortName: name,
    sha,
    isLocal: true,
    isRemote: false,
    isCurrent: false,
    ahead: 0,
    behind: 0,
    gone: false,
    ...overrides,
  }
}

function remote(remoteName: string, branchName: string): Branch {
  return {
    name: `${remoteName}/${branchName}`,
    shortName: branchName,
    sha,
    isLocal: false,
    isRemote: true,
    remote: remoteName,
    isCurrent: false,
    ahead: 0,
    behind: 0,
    gone: false,
  }
}

describe('linkedRemoteBranches', () => {
  it('returns an empty list when no remote branch is linked', () => {
    const branches = [local('main'), local('feat/local-only'), remote('origin', 'main')]
    expect(linkedRemoteBranches(branches, 'feat/local-only')).toEqual([])
  })

  it('returns the configured remote upstream matching the branch name', () => {
    const branches = [
      local('feat', { upstream: 'origin/feat', upstreamRemote: 'origin', upstreamBranch: 'feat' }),
      remote('origin', 'feat'),
    ]
    expect(linkedRemoteBranches(branches, 'feat')).toEqual([
      { name: 'origin/feat', remote: 'origin', branch: 'feat', isUpstream: true },
    ])
  })

  it('returns a same-named remote branch even without a configured upstream', () => {
    const branches = [local('feat'), remote('origin', 'feat')]
    expect(linkedRemoteBranches(branches, 'feat')).toEqual([
      { name: 'origin/feat', remote: 'origin', branch: 'feat', isUpstream: false },
    ])
  })

  it('deduplicates upstream and orders remaining same-named remotes with default first then alphabetically', () => {
    const remotes: Remote[] = [
      { name: 'origin', isDefault: true },
      { name: 'fork', isDefault: false },
      { name: 'upstream', isDefault: false },
    ]
    const branches = [
      local('feat', { upstream: 'fork/feat', upstreamRemote: 'fork', upstreamBranch: 'feat' }),
      remote('upstream', 'feat'),
      remote('fork', 'feat'),
      remote('origin', 'feat'),
    ]
    expect(linkedRemoteBranches(branches, 'feat', remotes)).toEqual([
      { name: 'fork/feat', remote: 'fork', branch: 'feat', isUpstream: true },
      { name: 'origin/feat', remote: 'origin', branch: 'feat', isUpstream: false },
      { name: 'upstream/feat', remote: 'upstream', branch: 'feat', isUpstream: false },
    ])
  })

  it('includes a configured upstream with a different remote branch name when not shared', () => {
    const branches = [
      local('local-fix', { upstream: 'origin/fix-123', upstreamRemote: 'origin', upstreamBranch: 'fix-123' }),
      remote('origin', 'fix-123'),
    ]
    expect(linkedRemoteBranches(branches, 'local-fix')).toEqual([
      { name: 'origin/fix-123', remote: 'origin', branch: 'fix-123', isUpstream: true },
    ])
  })

  it('excludes a configured upstream with a different name when another local branch owns or tracks it', () => {
    const branchesWithMatchingLocal = [
      local('main', { upstream: 'origin/main', upstreamRemote: 'origin', upstreamBranch: 'main' }),
      local('feat/foo', { upstream: 'origin/main', upstreamRemote: 'origin', upstreamBranch: 'main' }),
      remote('origin', 'main'),
    ]
    expect(linkedRemoteBranches(branchesWithMatchingLocal, 'feat/foo')).toEqual([])

    const branchesWithSharedTracking = [
      local('other', { upstream: 'origin/shared', upstreamRemote: 'origin', upstreamBranch: 'shared' }),
      local('feat/bar', { upstream: 'origin/shared', upstreamRemote: 'origin', upstreamBranch: 'shared' }),
      remote('origin', 'shared'),
    ]
    expect(linkedRemoteBranches(branchesWithSharedTracking, 'feat/bar')).toEqual([])
  })

  it('excludes a gone upstream', () => {
    const branches = [
      local('feat', { upstream: 'origin/feat', upstreamRemote: 'origin', upstreamBranch: 'feat', gone: true }),
    ]
    expect(linkedRemoteBranches(branches, 'feat')).toEqual([])
  })

  it('excludes a local upstream (upstreamRemote undefined)', () => {
    const branches = [
      local('main'),
      local('feat', { upstream: 'main', upstreamBranch: 'main' }),
    ]
    expect(linkedRemoteBranches(branches, 'feat')).toEqual([])
  })
})
