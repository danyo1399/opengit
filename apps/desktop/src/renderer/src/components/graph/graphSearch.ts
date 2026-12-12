import type { Commit, CompiledCommitSearch, Sha } from '@opengit/core'

export interface CollectGraphSearchMatchesOptions {
  /** Commits currently rendered in the graph, in top-to-bottom display order. */
  shown: readonly Commit[]
  /** Compiled commit search expression. */
  compiled: CompiledCommitSearch
  /** Additional matches returned from full-history git search when history is not exhausted. */
  remoteResults?: readonly Commit[] | null
  /** Whether all commits in the graph's ref scope have already been loaded into memory. */
  commitsExhausted: boolean
  /** Commits hidden from `shown` (e.g. internal stash parents or hidden stashes). */
  hiddenShas?: ReadonlySet<Sha>
}

/**
 * Collect matching commit SHAs in top-to-bottom display order.
 * Loaded commits come first in exact graph order; when history is not yet exhausted,
 * any additional matches returned by the backend search are appended (excluding hidden commits).
 */
export function collectGraphSearchMatches({
  shown,
  compiled,
  remoteResults,
  commitsExhausted,
  hiddenShas,
}: CollectGraphSearchMatchesOptions): Sha[] {
  if (!compiled.active || compiled.error) return []

  const matches: Sha[] = []
  const seen = new Set<Sha>()
  const shownSet = new Set<Sha>()

  for (const commit of shown) {
    shownSet.add(commit.sha)
    if (compiled.matches(commit)) {
      seen.add(commit.sha)
      matches.push(commit.sha)
    }
  }

  if (!commitsExhausted && remoteResults) {
    for (const commit of remoteResults) {
      if (shownSet.has(commit.sha) || hiddenShas?.has(commit.sha) || seen.has(commit.sha)) continue
      seen.add(commit.sha)
      matches.push(commit.sha)
    }
  }

  return matches
}

export interface StepGraphSearchMatchOptions {
  /** Ordered matching commit SHAs. */
  matchShas: readonly Sha[]
  /** Currently focused (primary) commit SHA, if any. */
  primarySha?: Sha
  /** Map from loaded commit SHA to its row index in `shown`. */
  shownIndexOf: ReadonlyMap<Sha, number>
  /** Navigation direction: `1` for next (downward), `-1` for previous (upward). */
  delta: 1 | -1
}

/**
 * Resolve the next or previous matching commit SHA relative to the current primary selection,
 * wrapping around at either end of the match list.
 */
export function stepGraphSearchMatch({
  matchShas,
  primarySha,
  shownIndexOf,
  delta,
}: StepGraphSearchMatchOptions): Sha | null {
  if (matchShas.length === 0) return null

  if (primarySha !== undefined) {
    const idx = matchShas.indexOf(primarySha)
    if (idx >= 0) {
      return matchShas[(idx + delta + matchShas.length) % matchShas.length]
    }

    const cursorRow = shownIndexOf.get(primarySha)
    if (cursorRow !== undefined) {
      if (delta === 1) {
        const next = matchShas.find((sha) => {
          const row = shownIndexOf.get(sha)
          return row === undefined || row > cursorRow
        })
        return next ?? matchShas[0]
      }
      for (let i = matchShas.length - 1; i >= 0; i--) {
        const row = shownIndexOf.get(matchShas[i])
        if (row !== undefined && row < cursorRow) return matchShas[i]
      }
      return matchShas[matchShas.length - 1]
    }
  }

  return delta === 1 ? matchShas[0] : matchShas[matchShas.length - 1]
}

export interface FormatSearchMatchCounterOptions {
  /** 0-based index of the active match, or -1 if no match is focused. */
  activeIndex: number
  /** Total number of matching commits. */
  total: number
  /** Whether a background history search is still running. */
  searching?: boolean
}

/** Format the compact search counter label (`1 of 61`, `0 of 61`, `No matches`, `Searching…`). */
export function formatSearchMatchCounter({ activeIndex, total, searching = false }: FormatSearchMatchCounterOptions): string {
  if (searching && total === 0) return 'Searching…'
  if (total === 0) return 'No matches'
  if (activeIndex >= 0) return `${activeIndex + 1} of ${total}`
  return `0 of ${total}`
}
