/** Helpers for working with commit selections in the graph. */
import type { Sha } from '@opengit/core'

/**
 * Order selected commit shas as they appear in the graph (newest first),
 * deduplicating and appending any shas not present in the loaded history.
 */
export function orderCommitShas(history: readonly { sha: Sha }[], selected: readonly Sha[]): Sha[] {
  const wanted = new Set(selected)
  const ordered: Sha[] = []
  const seen = new Set<Sha>()
  for (const commit of history) {
    if (wanted.has(commit.sha) && !seen.has(commit.sha)) {
      ordered.push(commit.sha)
      seen.add(commit.sha)
    }
  }
  for (const sha of selected) {
    if (!seen.has(sha)) {
      ordered.push(sha)
      seen.add(sha)
    }
  }
  return ordered
}
