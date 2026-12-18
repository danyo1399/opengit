import { describe, expect, it } from 'vitest'
import type { Branch, MergedBranchCandidate, MergedBranchesResult } from '@opengit/core'
import {
  branchFullRef,
  defaultTargetQuickPicks,
  filterMergedBranches,
  isBranchBulkSelectable,
  isBranchDeletable,
  isBranchProtectedFromBulkSelect,
  markDirtyWorktreeCandidates,
  matchKindDescription,
  matchKindLabel,
  refsDeletedAfterEpoch,
  removeMergedBranchCandidates,
  sortMergedBranches,
  summarizeSelection,
} from '@renderer/util/branchCleanup'

function makeCandidate(overrides: Partial<MergedBranchCandidate> = {}): MergedBranchCandidate {
  const name = overrides.name ?? 'feat/example'
  const isRemote = overrides.isRemote ?? false
  return {
    name,
    shortName: isRemote ? name.slice(name.indexOf('/') + 1) : name,
    fullRef: isRemote ? `refs/remotes/${name}` : `refs/heads/${name}`,
    sha: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
    isLocal: !isRemote,
    isRemote,
    ...(isRemote ? { remote: name.slice(0, name.indexOf('/')) } : {}),
    isCurrent: false,
    gone: false,
    isTargetCounterpart: false,
    isDefaultBranch: false,
    matchKind: 'ancestor',
    unmergedCommitCount: 0,
    commitDate: 1_700_000_000_000,
    authorName: 'Ada Lovelace',
    summary: 'Implement feature',
    ...overrides,
  }
}

function makeBranch(name: string, isRemote = false): Branch {
  return {
    name,
    shortName: isRemote ? name.slice(name.indexOf('/') + 1) : name,
    sha: '0'.repeat(40),
    isLocal: !isRemote,
    isRemote,
    ...(isRemote ? { remote: name.slice(0, name.indexOf('/')) } : {}),
    isCurrent: false,
    ahead: 0,
    behind: 0,
    gone: false,
  }
}

describe('branchCleanup helpers', () => {
  it('evaluates deletability, bulk protection, and bulk selectability including worktree toggle', () => {
    const normal = makeCandidate({ name: 'feat/normal' })
    const current = makeCandidate({ name: 'feat/current', isCurrent: true })
    const worktree = makeCandidate({ name: 'feat/wt', worktreePath: '/tmp/wt', worktreeName: 'wt' })
    const dirtyWorktree = makeCandidate({
      name: 'feat/wt-dirty',
      worktreePath: '/tmp/wt-dirty',
      worktreeName: 'wt-dirty',
      worktreeDirty: true,
    })
    const mainWorktree = makeCandidate({
      name: 'main',
      worktreePath: '/tmp/main',
      worktreeName: 'main',
      worktreeIsMain: true,
    })
    const lockedWorktree = makeCandidate({
      name: 'feat/wt-locked',
      worktreePath: '/tmp/wt-locked',
      worktreeName: 'wt-locked',
      worktreeLocked: true,
    })
    const defaultWorktree = makeCandidate({
      name: 'develop',
      worktreePath: '/tmp/wt-dev',
      worktreeName: 'wt-dev',
      isDefaultBranch: true,
    })
    const counterpart = makeCandidate({ name: 'origin/main', isRemote: true, isTargetCounterpart: true })
    const def = makeCandidate({ name: 'develop', isDefaultBranch: true })

    // Default (includeWorktrees off): worktree-backed branches are not deletable.
    expect(isBranchDeletable(normal)).toBe(true)
    expect(isBranchDeletable(current)).toBe(false)
    expect(isBranchDeletable(worktree)).toBe(false)
    expect(isBranchDeletable(dirtyWorktree)).toBe(false)
    expect(isBranchDeletable(mainWorktree)).toBe(false)
    expect(isBranchDeletable(lockedWorktree)).toBe(false)
    expect(isBranchDeletable(counterpart)).toBe(true)

    // With includeWorktrees enabled: unlocked linked worktrees become deletable; current, main, and locked remain blocked.
    expect(isBranchDeletable(normal, { includeWorktrees: true })).toBe(true)
    expect(isBranchDeletable(current, { includeWorktrees: true })).toBe(false)
    expect(isBranchDeletable(worktree, { includeWorktrees: true })).toBe(true)
    expect(isBranchDeletable(dirtyWorktree, { includeWorktrees: true })).toBe(true)
    expect(isBranchDeletable(mainWorktree, { includeWorktrees: true })).toBe(false)
    expect(isBranchDeletable(lockedWorktree, { includeWorktrees: true })).toBe(false)
    expect(isBranchDeletable(defaultWorktree, { includeWorktrees: true })).toBe(true)

    expect(isBranchProtectedFromBulkSelect(normal)).toBe(false)
    expect(isBranchProtectedFromBulkSelect(counterpart)).toBe(true)
    expect(isBranchProtectedFromBulkSelect(def)).toBe(true)

    expect(isBranchBulkSelectable(normal)).toBe(true)
    expect(isBranchBulkSelectable(current)).toBe(false)
    expect(isBranchBulkSelectable(worktree)).toBe(false)
    expect(isBranchBulkSelectable(worktree, { includeWorktrees: true })).toBe(true)
    expect(isBranchBulkSelectable(mainWorktree, { includeWorktrees: true })).toBe(false)
    expect(isBranchBulkSelectable(lockedWorktree, { includeWorktrees: true })).toBe(false)
    expect(isBranchBulkSelectable(defaultWorktree, { includeWorktrees: true })).toBe(false)
    expect(isBranchBulkSelectable(counterpart)).toBe(false)
    expect(isBranchBulkSelectable(def)).toBe(false)
  })

  it('filters by scope and multi-word query across name, author, summary, sha, and remote', () => {
    const rows = [
      makeCandidate({ name: 'feat/alpha', authorName: 'Ada', summary: 'Fix parser', sha: '1111aaaa'.repeat(5) }),
      makeCandidate({ name: 'origin/feat/beta', isRemote: true, authorName: 'Grace', summary: 'Clean logs', sha: '2222bbbb'.repeat(5) }),
      makeCandidate({ name: 'upstream/chore/deps', isRemote: true, authorName: 'Linus', summary: 'Bump deps', sha: '3333cccc'.repeat(5) }),
    ]

    expect(filterMergedBranches(rows, { scope: 'local', query: '' }).map((r) => r.name)).toEqual(['feat/alpha'])
    expect(filterMergedBranches(rows, { scope: 'remote', query: '' }).map((r) => r.name)).toEqual(['origin/feat/beta', 'upstream/chore/deps'])
    expect(filterMergedBranches(rows, { scope: 'all', query: 'grace logs' }).map((r) => r.name)).toEqual(['origin/feat/beta'])
    expect(filterMergedBranches(rows, { scope: 'all', query: '3333cccc' }).map((r) => r.name)).toEqual(['upstream/chore/deps'])
    expect(filterMergedBranches(rows, { scope: 'all', query: 'upstream' }).map((r) => r.name)).toEqual(['upstream/chore/deps'])
  })

  it('sorts deterministically by name, location, match, and date', () => {
    const a = makeCandidate({ name: 'feat/z', matchKind: 'squash', commitDate: 100 })
    const b = makeCandidate({ name: 'feat/a', matchKind: 'ancestor', commitDate: 300 })
    const c = makeCandidate({ name: 'origin/feat/m', isRemote: true, matchKind: 'patch-id', commitDate: 200 })

    expect(sortMergedBranches([a, b, c], { column: 'name', direction: 'asc' }).map((r) => r.name)).toEqual([
      'feat/a',
      'feat/z',
      'origin/feat/m',
    ])
    expect(sortMergedBranches([c, a, b], { column: 'location', direction: 'asc' }).map((r) => r.name)).toEqual([
      'feat/a',
      'feat/z',
      'origin/feat/m',
    ])
    expect(sortMergedBranches([a, b, c], { column: 'match', direction: 'asc' }).map((r) => r.matchKind)).toEqual([
      'ancestor',
      'patch-id',
      'squash',
    ])
    expect(sortMergedBranches([a, b, c], { column: 'date', direction: 'desc' }).map((r) => r.name)).toEqual([
      'feat/a',
      'origin/feat/m',
      'feat/z',
    ])
  })

  it('chooses sensible target quick picks and summarizes selection counts', () => {
    const branches = [
      makeBranch('feat/other'),
      makeBranch('develop'),
      makeBranch('main'),
      makeBranch('origin/main', true),
      makeBranch('origin/develop', true),
    ]
    expect(defaultTargetQuickPicks(branches, 'feat/other')).toEqual(['main', 'develop', 'feat/other', 'origin/main'])
    expect(defaultTargetQuickPicks(branches, 'feat/other', 'develop')).toEqual(['develop', 'main', 'feat/other', 'origin/main'])
    expect(
      defaultTargetQuickPicks([makeBranch('main'), makeBranch('origin/staging', true)], null, 'staging'),
    ).toEqual(['origin/staging', 'main'])
    expect(defaultTargetQuickPicks([makeBranch('topic-1'), makeBranch('origin/topic-1', true)], null)).toEqual([
      'topic-1',
      'origin/topic-1',
    ])

    const local = makeCandidate({ name: 'feat/a' })
    const worktree = makeCandidate({ name: 'feat/wt', worktreePath: '/tmp/wt', worktreeName: 'wt' })
    const remote = makeCandidate({ name: 'origin/feat/b', isRemote: true })
    const summary = summarizeSelection([local, worktree, remote], new Set([local.fullRef, worktree.fullRef, remote.fullRef]))
    expect(summary).toEqual({ total: 3, local: 2, remote: 1, worktrees: 1, items: [local, worktree, remote] })
  })

  it('produces readable match labels and descriptions', () => {
    expect(matchKindLabel('ancestor')).toBe('Merged')
    expect(matchKindLabel('patch-id')).toBe('Patch ID')
    expect(matchKindLabel('squash')).toBe('Squashed')

    expect(matchKindDescription(makeCandidate({ name: 'feat/a', matchKind: 'ancestor' }), 'main')).toContain('directly reachable')
    expect(matchKindDescription(makeCandidate({ name: 'feat/b', matchKind: 'patch-id', unmergedCommitCount: 2 }), 'main')).toContain(
      'matching patch IDs',
    )
    expect(matchKindDescription(makeCandidate({ name: 'feat/d', matchKind: 'patch-id', unmergedCommitCount: 0 }), 'main')).toContain(
      'No file differences remain compared to the common ancestor in main',
    )
    expect(matchKindDescription(makeCandidate({ name: 'feat/c', matchKind: 'squash', unmergedCommitCount: 3 }), 'main')).toContain(
      'squash-merged',
    )
  })

  it('computes full refs for local and remote branches', () => {
    expect(branchFullRef(makeBranch('feat/local'))).toBe('refs/heads/feat/local')
    expect(branchFullRef(makeBranch('origin/feat/remote', true))).toBe('refs/remotes/origin/feat/remote')
  })

  it('optimistically removes deleted candidates while preserving referential identity on no-ops', () => {
    const local = makeCandidate({ name: 'feat/local' })
    const remote = makeCandidate({ name: 'origin/feat/remote', isRemote: true })
    const baseResult: MergedBranchesResult = {
      target: 'main',
      targetFullRef: 'refs/heads/main',
      targetSha: '1111111111111111111111111111111111111111',
      branches: [local, remote],
      totalChecked: 5,
    }

    expect(removeMergedBranchCandidates(baseResult, new Set())).toBe(baseResult)
    expect(removeMergedBranchCandidates(baseResult, new Set(['refs/heads/non-existent']))).toBe(baseResult)

    const updated = removeMergedBranchCandidates(baseResult, new Set([local.fullRef]))
    expect(updated).not.toBe(baseResult)
    expect(updated.branches).toEqual([remote])
    expect(updated.totalChecked).toBe(4)

    const clampedBase: MergedBranchesResult = { ...baseResult, totalChecked: 1 }
    const clamped = removeMergedBranchCandidates(clampedBase, new Set([local.fullRef]))
    expect(clamped.branches).toEqual([remote])
    expect(clamped.totalChecked).toBe(1)
  })

  it('filters out refs deleted strictly after scanStartEpoch', () => {
    const deletedAtEpoch = new Map<string, number>([
      ['refs/heads/before', 1],
      ['refs/heads/at-start', 2],
      ['refs/heads/after', 3],
      ['refs/remotes/origin/after', 4],
    ])

    expect(refsDeletedAfterEpoch(deletedAtEpoch, 2)).toEqual(
      new Set(['refs/heads/after', 'refs/remotes/origin/after']),
    )
    expect(refsDeletedAfterEpoch(deletedAtEpoch, 4)).toEqual(new Set())
  })

  it('marks dirty worktree candidates immutably and preserves referential identity on no-ops', () => {
    const cleanWt = makeCandidate({ name: 'feat/wt-clean', worktreePath: '/tmp/wt-clean', worktreeName: 'wt-clean' })
    const alreadyDirty = makeCandidate({
      name: 'feat/wt-dirty',
      worktreePath: '/tmp/wt-dirty',
      worktreeName: 'wt-dirty',
      worktreeDirty: true,
    })
    const baseResult: MergedBranchesResult = {
      target: 'main',
      targetFullRef: 'refs/heads/main',
      targetSha: '1111111111111111111111111111111111111111',
      branches: [cleanWt, alreadyDirty],
      totalChecked: 2,
    }

    expect(markDirtyWorktreeCandidates(baseResult, new Set())).toBe(baseResult)
    expect(markDirtyWorktreeCandidates(baseResult, new Set([alreadyDirty.fullRef]))).toBe(baseResult)

    const updated = markDirtyWorktreeCandidates(baseResult, new Set([cleanWt.fullRef]))
    expect(updated).not.toBe(baseResult)
    expect(updated.branches[0].worktreeDirty).toBe(true)
    expect(updated.branches[1]).toBe(alreadyDirty)
  })
})
