/** Pure helpers for two-way branch commit comparison and diff scope resolution. */
import type { BranchComparison, ComparedCommit, Sha } from '@opengit/core'
import { shortSha } from './format'

/** Git's empty tree: what a root commit's changes are compared with. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

export type CompareDiffMode = 'tip' | 'mergeBase'
export type CompareSide = 'ahead' | 'behind'

export type CompareDiffScope =
  | { kind: 'all' }
  | { kind: 'side'; side: CompareSide }
  | { kind: 'commits'; side: CompareSide; shas: string[] }

export type CompareDiffRequest =
  | { kind: 'commit'; sha: Sha; title: string }
  | { kind: 'range'; from: Sha; to: Sha; title: string; nonContiguous: boolean }

export interface CompareSideSummary {
  total: number
  unapplied: number
  applied: number
}

export type CompareColumn = 'commits' | 'files'

export interface CompareColumnWidths {
  commits: number
  files: number
}

export const COMPARE_COLUMN_DEFAULTS: Readonly<CompareColumnWidths> = {
  commits: 300,
  files: 240,
}

export const COMPARE_COLUMN_BOUNDS: Readonly<Record<CompareColumn, { min: number; max: number }>> = {
  commits: { min: 180, max: 640 },
  files: { min: 160, max: 640 },
}

export const COMPARE_MIN_DIFF_WIDTH = 160

/** Clamp a comparison view column width to its bounds and remaining container space. */
export function clampCompareColumnWidth(
  column: CompareColumn,
  width: number,
  options?: { containerWidth?: number; otherWidth?: number },
): number {
  const { min, max } = COMPARE_COLUMN_BOUNDS[column]
  const rounded = Number.isFinite(width) ? Math.round(width) : COMPARE_COLUMN_DEFAULTS[column]
  const containerWidth = options?.containerWidth
  const otherWidth = options?.otherWidth
  const upper =
    typeof containerWidth === 'number' &&
    Number.isFinite(containerWidth) &&
    containerWidth > 0 &&
    typeof otherWidth === 'number' &&
    Number.isFinite(otherWidth)
      ? Math.min(max, Math.max(min, Math.floor(containerWidth - otherWidth - COMPARE_MIN_DIFF_WIDTH)))
      : max
  return Math.min(upper, Math.max(min, rounded))
}

/** Parse persisted comparison column widths from localStorage JSON, falling back to defaults. */
export function parseCompareColumnWidths(raw: string | null): CompareColumnWidths {
  if (!raw) return { ...COMPARE_COLUMN_DEFAULTS }
  try {
    const parsed = JSON.parse(raw) as Partial<Record<CompareColumn, unknown>> | null
    if (!parsed || typeof parsed !== 'object') return { ...COMPARE_COLUMN_DEFAULTS }
    return {
      commits:
        typeof parsed.commits === 'number' && Number.isFinite(parsed.commits)
          ? clampCompareColumnWidth('commits', parsed.commits)
          : COMPARE_COLUMN_DEFAULTS.commits,
      files:
        typeof parsed.files === 'number' && Number.isFinite(parsed.files)
          ? clampCompareColumnWidth('files', parsed.files)
          : COMPARE_COLUMN_DEFAULTS.files,
    }
  } catch {
    return { ...COMPARE_COLUMN_DEFAULTS }
  }
}

/** Return commits for display, optionally hiding ones already applied (rebased/cherry-picked) to the other branch. */
export function filterComparedCommits(commits: readonly ComparedCommit[], hideApplied: boolean): ComparedCommit[] {
  return hideApplied ? commits.filter((commit) => !commit.applied) : [...commits]
}

/** Count total, unapplied, and patch-equivalent (`applied`) commits on one side of a branch comparison. */
export function summarizeComparedCommits(commits: readonly ComparedCommit[]): CompareSideSummary {
  let applied = 0
  for (const commit of commits) {
    if (commit.applied) applied += 1
  }
  return {
    total: commits.length,
    unapplied: commits.length - applied,
    applied,
  }
}

/** Resolve which commit or revision range should be diffed for the current comparison scope and diff mode. */
export function resolveCompareDiffRequest({
  comparison,
  scope,
  diffMode,
}: {
  comparison: BranchComparison
  scope: CompareDiffScope
  diffMode: CompareDiffMode
}): CompareDiffRequest | null {
  if (scope.kind === 'all') {
    const from = diffMode === 'mergeBase' ? (comparison.mergeBase ?? EMPTY_TREE) : comparison.baseSha
    return {
      kind: 'range',
      from,
      to: comparison.compareSha,
      title: diffMode === 'mergeBase' ? `${comparison.base}...${comparison.compare}` : `${comparison.base}..${comparison.compare}`,
      nonContiguous: false,
    }
  }

  if (scope.kind === 'side') {
    if (scope.side === 'ahead') {
      const from = diffMode === 'mergeBase' ? (comparison.mergeBase ?? EMPTY_TREE) : comparison.baseSha
      return {
        kind: 'range',
        from,
        to: comparison.compareSha,
        title: `In ${comparison.compare}, not in ${comparison.base}`,
        nonContiguous: false,
      }
    }
    const from = diffMode === 'mergeBase' ? (comparison.mergeBase ?? EMPTY_TREE) : comparison.compareSha
    return {
      kind: 'range',
      from,
      to: comparison.baseSha,
      title: `In ${comparison.base}, not in ${comparison.compare}`,
      nonContiguous: false,
    }
  }

  const list = scope.side === 'ahead' ? comparison.ahead : comparison.behind
  const wanted = new Set(scope.shas)
  const ordered = list.filter((commit) => wanted.has(commit.sha))
  if (ordered.length === 0) return null
  if (ordered.length === 1) {
    const [commit] = ordered
    return {
      kind: 'commit',
      sha: commit.sha,
      title: `${shortSha(commit.sha)} — ${commit.summary}`,
    }
  }
  const newest = ordered[0]
  const oldest = ordered[ordered.length - 1]
  const contiguous = ordered.every((commit, index) => index === ordered.length - 1 || commit.parents[0] === ordered[index + 1].sha)
  return {
    kind: 'range',
    from: oldest.parents[0] ?? EMPTY_TREE,
    to: newest.sha,
    title: `Changes in ${ordered.length} commits (${shortSha(oldest.sha)}…${shortSha(newest.sha)})`,
    nonContiguous: !contiguous,
  }
}
