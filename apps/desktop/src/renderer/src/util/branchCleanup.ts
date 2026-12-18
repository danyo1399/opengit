/** Pure helpers for merged-branch cleanup filtering, sorting, selection, and descriptions. */
import type { Branch, MergedBranchCandidate, MergedBranchesResult, MergedBranchMatch, Remote } from '@opengit/core'

export type CleanupScope = 'all' | 'local' | 'remote'
export type CleanupSortColumn = 'name' | 'location' | 'match' | 'date'

export interface CleanupSort {
  column: CleanupSortColumn
  direction: 'asc' | 'desc'
}

const MATCH_RANK: Record<MergedBranchMatch, number> = {
  ancestor: 0,
  'patch-id': 1,
  squash: 2,
}

export interface DeletabilityOptions {
  /** Allow selecting branches checked out in unlocked, non-main linked worktrees (removing their worktree too). */
  includeWorktrees?: boolean
}

/**
 * True when deleting this branch is permitted.
 * Currently checked-out branches (`isCurrent`), branches checked out in the main worktree,
 * and branches in locked worktrees are never deletable here. Branches in unlocked linked
 * worktrees are deletable only when `options.includeWorktrees` is enabled.
 */
export function isBranchDeletable(
  candidate: MergedBranchCandidate,
  options: DeletabilityOptions = {},
): boolean {
  if (candidate.isCurrent) return false
  if (candidate.worktreePath) {
    if (!options.includeWorktrees) return false
    if (candidate.worktreeIsMain || candidate.worktreeLocked) return false
  }
  return true
}

/** True when a branch should be excluded from bulk "Select all" for safety (default branch or target counterpart). */
export function isBranchProtectedFromBulkSelect(candidate: MergedBranchCandidate): boolean {
  return candidate.isTargetCounterpart || candidate.isDefaultBranch
}

/** True when a branch can be toggled by the bulk "Select all" checkbox. */
export function isBranchBulkSelectable(
  candidate: MergedBranchCandidate,
  options: DeletabilityOptions = {},
): boolean {
  return isBranchDeletable(candidate, options) && !isBranchProtectedFromBulkSelect(candidate)
}

/** Filter merged branch candidates by local/remote scope and search text. */
export function filterMergedBranches(
  branches: readonly MergedBranchCandidate[],
  filter: { scope: CleanupScope; query: string },
): MergedBranchCandidate[] {
  const words = filter.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return branches.filter((branch) => {
    if (filter.scope === 'local' && !branch.isLocal) return false
    if (filter.scope === 'remote' && !branch.isRemote) return false
    if (words.length === 0) return true
    const haystack = `${branch.name} ${branch.authorName} ${branch.summary} ${branch.sha} ${branch.remote ?? ''} ${branch.worktreeName ?? ''}`.toLowerCase()
    return words.every((word) => haystack.includes(word))
  })
}

/** Sort merged branch candidates deterministically by the chosen column and direction. */
export function sortMergedBranches(
  branches: readonly MergedBranchCandidate[],
  sort: CleanupSort,
): MergedBranchCandidate[] {
  const factor = sort.direction === 'asc' ? 1 : -1
  return [...branches].sort((a, b) => {
    let cmp = 0
    switch (sort.column) {
      case 'name':
        cmp = a.name.localeCompare(b.name)
        break
      case 'location':
        if (a.isLocal !== b.isLocal) cmp = a.isLocal ? -1 : 1
        else if ((a.remote ?? '') !== (b.remote ?? '')) cmp = (a.remote ?? '').localeCompare(b.remote ?? '')
        else cmp = a.name.localeCompare(b.name)
        break
      case 'match':
        cmp = MATCH_RANK[a.matchKind] - MATCH_RANK[b.matchKind]
        break
      case 'date':
        cmp = a.commitDate - b.commitDate
        break
    }
    if (cmp !== 0) return cmp * factor
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

/** Choose up to 4 sensible quick-pick target branches from the repository's branches. */
export function defaultTargetQuickPicks(
  branches: readonly Branch[],
  current: string | null,
  defaultBranchOverride?: string | null,
  remotes: readonly Remote[] = [],
): string[] {
  const picked: string[] = []
  const seen = new Set<string>()
  const branchNames = new Set(branches.map((branch) => branch.name))

  const addIfPresent = (name: string | null | undefined) => {
    if (!name || seen.has(name) || !branchNames.has(name)) return
    seen.add(name)
    picked.push(name)
  }

  const normalizedOverride = defaultBranchOverride?.trim().replace(/^refs\/heads\//, '') || null
  if (normalizedOverride) {
    const localOverride = branches.find((b) => b.isLocal && b.name === normalizedOverride)
    if (localOverride) {
      addIfPresent(localOverride.name)
    } else {
      const defaultRemotes = new Set(remotes.filter((remote) => remote.isDefault).map((remote) => remote.name))
      const rank = (remote: string | undefined): number => {
        if (remote && defaultRemotes.has(remote)) return 0
        if (remote === 'origin') return 1
        return 2
      }
      const remoteOverride = branches
        .filter((b) => b.isRemote && b.shortName === normalizedOverride)
        .sort((a, b) => rank(a.remote) - rank(b.remote) || a.name.localeCompare(b.name))[0]
      if (remoteOverride) addIfPresent(remoteOverride.name)
    }
  }

  for (const candidate of ['main', 'master', 'develop']) {
    const local = branches.find((b) => b.isLocal && b.name === candidate)
    if (local) addIfPresent(local.name)
  }
  if (current) {
    const cur = branches.find((b) => b.isLocal && b.name === current)
    if (cur) addIfPresent(cur.name)
  }
  for (const candidate of ['origin/main', 'origin/master', 'origin/develop']) {
    const remote = branches.find((b) => b.isRemote && b.name === candidate)
    if (remote) addIfPresent(remote.name)
  }
  if (picked.length === 0) {
    for (const b of branches) {
      addIfPresent(b.name)
      if (picked.length >= 4) break
    }
  }
  return picked.slice(0, 4)
}

/** Full ref name for a local or remote branch (`refs/heads/...` or `refs/remotes/...`). */
export function branchFullRef(branch: Pick<Branch, 'name' | 'isRemote'>): string {
  return branch.isRemote ? `refs/remotes/${branch.name}` : `refs/heads/${branch.name}`
}

/** Optimistically remove deleted candidate refs from a scan result, adjusting `totalChecked`. */
export function removeMergedBranchCandidates(
  result: MergedBranchesResult,
  removedRefs: ReadonlySet<string>,
): MergedBranchesResult {
  if (removedRefs.size === 0) return result
  const branches = result.branches.filter((branch) => !removedRefs.has(branch.fullRef))
  const removedCount = result.branches.length - branches.length
  if (removedCount === 0) return result
  return {
    ...result,
    branches,
    totalChecked: Math.max(branches.length, result.totalChecked - removedCount),
  }
}

/** Return refs recorded as deleted strictly after `scanStartEpoch`. */
export function refsDeletedAfterEpoch(
  deletedAtEpoch: ReadonlyMap<string, number>,
  scanStartEpoch: number,
): Set<string> {
  const refs = new Set<string>()
  for (const [ref, epoch] of deletedAtEpoch) {
    if (epoch > scanStartEpoch) refs.add(ref)
  }
  return refs
}

/** Mark candidates in `dirtyRefs` as having dirty worktrees so row warnings stay current before a rescan finishes. */
export function markDirtyWorktreeCandidates(
  result: MergedBranchesResult,
  dirtyRefs: ReadonlySet<string>,
): MergedBranchesResult {
  if (dirtyRefs.size === 0) return result
  let changed = false
  const branches = result.branches.map((branch) => {
    if (!dirtyRefs.has(branch.fullRef) || branch.worktreeDirty) return branch
    changed = true
    return { ...branch, worktreeDirty: true }
  })
  return changed ? { ...result, branches } : result
}

/** Summarize currently selected rows by local, remote, and linked-worktree count, in array order. */
export function summarizeSelection(
  branches: readonly MergedBranchCandidate[],
  selectedRefs: ReadonlySet<string>,
): { total: number; local: number; remote: number; worktrees: number; items: MergedBranchCandidate[] } {
  const items: MergedBranchCandidate[] = []
  let local = 0
  let remote = 0
  let worktrees = 0
  for (const branch of branches) {
    if (!selectedRefs.has(branch.fullRef)) continue
    items.push(branch)
    if (branch.isRemote) remote++
    else {
      local++
      if (branch.worktreePath) worktrees++
    }
  }
  return { total: items.length, local, remote, worktrees, items }
}

/** Short label for the merged branch match column. */
export function matchKindLabel(kind: MergedBranchMatch): string {
  switch (kind) {
    case 'ancestor':
      return 'Merged'
    case 'patch-id':
      return 'Patch ID'
    case 'squash':
      return 'Squashed'
  }
}

/** Human-readable explanation for how a branch's commits were matched against `target`. */
export function matchKindDescription(candidate: MergedBranchCandidate, target: string): string {
  switch (candidate.matchKind) {
    case 'ancestor':
      return `Every commit on ${candidate.name} is directly reachable in ${target}'s history.`
    case 'patch-id':
      if (candidate.unmergedCommitCount === 0) {
        return `No file differences remain compared to the common ancestor in ${target}.`
      }
      return `All ${candidate.unmergedCommitCount} commit${candidate.unmergedCommitCount === 1 ? '' : 's'} not directly in ${target} have matching patch IDs in ${target} (rebased or cherry-picked).`
    case 'squash':
      return `The combined diff of its ${candidate.unmergedCommitCount} commits matches the patch ID of a commit in ${target} (squash-merged).`
  }
}
