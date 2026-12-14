import { describe, expect, it } from 'vitest'
import type { BranchComparison, ComparedCommit } from '@opengit/core'
import {
  COMPARE_COLUMN_BOUNDS,
  COMPARE_COLUMN_DEFAULTS,
  COMPARE_MIN_DIFF_WIDTH,
  EMPTY_TREE,
  clampCompareColumnWidth,
  filterComparedCommits,
  parseCompareColumnWidths,
  resolveCompareDiffRequest,
  summarizeComparedCommits,
} from '@renderer/util/compare'

const sha = (name: string): string => name.padEnd(40, '0')

function makeCommit(name: string, parentNames: string[], applied = false): ComparedCommit {
  return {
    sha: sha(name),
    parents: parentNames.map(sha),
    author: { name: 'Ada', email: 'ada@example.com' },
    authorDate: 1_700_000_000_000,
    committer: { name: 'Cal', email: 'cal@example.com' },
    commitDate: 1_700_000_000_000,
    message: name,
    summary: name,
    body: '',
    applied,
  }
}

function makeComparison(overrides: Partial<BranchComparison> = {}): BranchComparison {
  return {
    base: 'main',
    compare: 'feature',
    baseSha: sha('m2'),
    compareSha: sha('f3'),
    mergeBase: sha('base'),
    ahead: [makeCommit('f3', ['f2'], false), makeCommit('f2', ['f1'], true), makeCommit('f1', ['base'], false)],
    behind: [makeCommit('m2', ['m1'], true), makeCommit('m1', ['base'], false)],
    aheadTruncated: false,
    behindTruncated: false,
    ...overrides,
  }
}

describe('filterComparedCommits', () => {
  it('returns all commits when hideApplied is false and only unapplied commits when true', () => {
    const comparison = makeComparison()
    expect(filterComparedCommits(comparison.ahead, false).map((c) => c.summary)).toEqual(['f3', 'f2', 'f1'])
    expect(filterComparedCommits(comparison.ahead, true).map((c) => c.summary)).toEqual(['f3', 'f1'])
  })
})

describe('summarizeComparedCommits', () => {
  it('counts total, unapplied, and applied commits', () => {
    const comparison = makeComparison()
    expect(summarizeComparedCommits(comparison.ahead)).toEqual({ total: 3, unapplied: 2, applied: 1 })
    expect(summarizeComparedCommits(comparison.behind)).toEqual({ total: 2, unapplied: 1, applied: 1 })
    expect(summarizeComparedCommits([])).toEqual({ total: 0, unapplied: 0, applied: 0 })
  })
})

describe('resolveCompareDiffRequest', () => {
  it('resolves all-changes scope in tip and mergeBase modes, falling back to EMPTY_TREE when unrelated', () => {
    const comparison = makeComparison()
    expect(resolveCompareDiffRequest({ comparison, scope: { kind: 'all' }, diffMode: 'tip' })).toEqual({
      kind: 'range',
      from: sha('m2'),
      to: sha('f3'),
      title: 'main..feature',
      nonContiguous: false,
    })
    expect(resolveCompareDiffRequest({ comparison, scope: { kind: 'all' }, diffMode: 'mergeBase' })).toEqual({
      kind: 'range',
      from: sha('base'),
      to: sha('f3'),
      title: 'main...feature',
      nonContiguous: false,
    })

    const unrelated = makeComparison({ mergeBase: null })
    expect(resolveCompareDiffRequest({ comparison: unrelated, scope: { kind: 'all' }, diffMode: 'mergeBase' })).toEqual({
      kind: 'range',
      from: EMPTY_TREE,
      to: sha('f3'),
      title: 'main...feature',
      nonContiguous: false,
    })
  })

  it('resolves side scope for both ahead and behind in tip and mergeBase modes', () => {
    const comparison = makeComparison()
    expect(resolveCompareDiffRequest({ comparison, scope: { kind: 'side', side: 'ahead' }, diffMode: 'tip' })).toEqual({
      kind: 'range',
      from: sha('m2'),
      to: sha('f3'),
      title: 'In feature, not in main',
      nonContiguous: false,
    })
    expect(resolveCompareDiffRequest({ comparison, scope: { kind: 'side', side: 'behind' }, diffMode: 'tip' })).toEqual({
      kind: 'range',
      from: sha('f3'),
      to: sha('m2'),
      title: 'In main, not in feature',
      nonContiguous: false,
    })
    expect(resolveCompareDiffRequest({ comparison, scope: { kind: 'side', side: 'behind' }, diffMode: 'mergeBase' })).toEqual({
      kind: 'range',
      from: sha('base'),
      to: sha('m2'),
      title: 'In main, not in feature',
      nonContiguous: false,
    })
  })

  it('resolves single, contiguous multi, non-contiguous multi, root, and empty commit selections', () => {
    const comparison = makeComparison()

    // Single commit
    expect(resolveCompareDiffRequest({ comparison, scope: { kind: 'commits', side: 'ahead', shas: [sha('f2')] }, diffMode: 'tip' })).toEqual({
      kind: 'commit',
      sha: sha('f2'),
      title: `${sha('f2').slice(0, 7)} — f2`,
    })

    // Contiguous multi-commit selection (provided out of order -> ordered newest-first from comparison)
    expect(
      resolveCompareDiffRequest({ comparison, scope: { kind: 'commits', side: 'ahead', shas: [sha('f2'), sha('f3')] }, diffMode: 'tip' }),
    ).toEqual({
      kind: 'range',
      from: sha('f1'),
      to: sha('f3'),
      title: `Changes in 2 commits (${sha('f2').slice(0, 7)}…${sha('f3').slice(0, 7)})`,
      nonContiguous: false,
    })

    // Non-contiguous multi-commit selection
    expect(
      resolveCompareDiffRequest({ comparison, scope: { kind: 'commits', side: 'ahead', shas: [sha('f3'), sha('f1')] }, diffMode: 'tip' }),
    ).toEqual({
      kind: 'range',
      from: sha('base'),
      to: sha('f3'),
      title: `Changes in 2 commits (${sha('f1').slice(0, 7)}…${sha('f3').slice(0, 7)})`,
      nonContiguous: true,
    })

    // Root commit included in multi-commit selection uses EMPTY_TREE
    const withRoot = makeComparison({
      ahead: [makeCommit('r2', ['r1']), makeCommit('r1', [])],
      mergeBase: null,
    })
    expect(
      resolveCompareDiffRequest({ comparison: withRoot, scope: { kind: 'commits', side: 'ahead', shas: [sha('r2'), sha('r1')] }, diffMode: 'tip' }),
    ).toEqual({
      kind: 'range',
      from: EMPTY_TREE,
      to: sha('r2'),
      title: `Changes in 2 commits (${sha('r1').slice(0, 7)}…${sha('r2').slice(0, 7)})`,
      nonContiguous: false,
    })

    // Unknown or empty selection returns null
    expect(resolveCompareDiffRequest({ comparison, scope: { kind: 'commits', side: 'ahead', shas: [sha('missing')] }, diffMode: 'tip' })).toBeNull()
    expect(resolveCompareDiffRequest({ comparison, scope: { kind: 'commits', side: 'ahead', shas: [] }, diffMode: 'tip' })).toBeNull()
  })
})

describe('clampCompareColumnWidth', () => {
  it('clamps commits and files widths within configured bounds and rounds fractional pixels', () => {
    expect(clampCompareColumnWidth('commits', 100)).toBe(COMPARE_COLUMN_BOUNDS.commits.min)
    expect(clampCompareColumnWidth('commits', 900)).toBe(COMPARE_COLUMN_BOUNDS.commits.max)
    expect(clampCompareColumnWidth('commits', 325.6)).toBe(326)

    expect(clampCompareColumnWidth('files', 90)).toBe(COMPARE_COLUMN_BOUNDS.files.min)
    expect(clampCompareColumnWidth('files', 900)).toBe(COMPARE_COLUMN_BOUNDS.files.max)
    expect(clampCompareColumnWidth('files', 274.2)).toBe(274)
  })

  it('falls back to column defaults when width is not finite', () => {
    expect(clampCompareColumnWidth('commits', Number.NaN)).toBe(COMPARE_COLUMN_DEFAULTS.commits)
    expect(clampCompareColumnWidth('files', Number.POSITIVE_INFINITY)).toBe(COMPARE_COLUMN_DEFAULTS.files)
  })

  it('caps upper bound to leave room for the sibling column and minimum diff width', () => {
    const containerWidth = 800
    const otherWidth = 240
    const expectedCap = containerWidth - otherWidth - COMPARE_MIN_DIFF_WIDTH // 400
    expect(clampCompareColumnWidth('commits', 550, { containerWidth, otherWidth })).toBe(expectedCap)
    expect(clampCompareColumnWidth('commits', 350, { containerWidth, otherWidth })).toBe(350)
  })

  it('preserves at least the column minimum when the container is very narrow', () => {
    expect(clampCompareColumnWidth('commits', 400, { containerWidth: 300, otherWidth: 240 })).toBe(
      COMPARE_COLUMN_BOUNDS.commits.min,
    )
    expect(clampCompareColumnWidth('files', 400, { containerWidth: 300, otherWidth: 300 })).toBe(
      COMPARE_COLUMN_BOUNDS.files.min,
    )
  })
})

describe('parseCompareColumnWidths', () => {
  it('returns defaults for null, empty, non-object, or malformed JSON', () => {
    expect(parseCompareColumnWidths(null)).toEqual(COMPARE_COLUMN_DEFAULTS)
    expect(parseCompareColumnWidths('')).toEqual(COMPARE_COLUMN_DEFAULTS)
    expect(parseCompareColumnWidths('123')).toEqual(COMPARE_COLUMN_DEFAULTS)
    expect(parseCompareColumnWidths('{bad json')).toEqual(COMPARE_COLUMN_DEFAULTS)
  })

  it('parses valid widths and clamps or falls back per column', () => {
    expect(parseCompareColumnWidths(JSON.stringify({ commits: 420, files: 310 }))).toEqual({
      commits: 420,
      files: 310,
    })
    expect(parseCompareColumnWidths(JSON.stringify({ commits: 50, files: 999 }))).toEqual({
      commits: COMPARE_COLUMN_BOUNDS.commits.min,
      files: COMPARE_COLUMN_BOUNDS.files.max,
    })
    expect(parseCompareColumnWidths(JSON.stringify({ commits: 'wide', files: Number.NaN }))).toEqual(
      COMPARE_COLUMN_DEFAULTS,
    )
    expect(parseCompareColumnWidths(JSON.stringify({ commits: 360 }))).toEqual({
      commits: 360,
      files: COMPARE_COLUMN_DEFAULTS.files,
    })
  })
})
