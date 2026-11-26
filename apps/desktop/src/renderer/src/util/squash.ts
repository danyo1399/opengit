/**
 * The plan for squashing commits into one with a rebase: which commits are
 * replayed, and which of them are combined. Pure, so that it can be checked
 * on its own; `squashCommits` in the actions carries a plan out.
 */
import type { Commit, Head, RebaseStep, Sha } from '@opengit/core'

/** What squashing commits into one comes to: the commit to build on, the plan that combines them, and the combined message. */
export interface SquashPlan {
  onto: Sha
  steps: RebaseStep[]
  message: string
}

/**
 * The plan to squash `shas` into one commit, or null when they cannot be. They
 * can be when they are the consecutive commits at the tip of the branch, each
 * the first parent of the next, so that the selection ends at HEAD; none is a
 * merge, and the oldest has a parent of its own. Everything after that parent
 * is replayed with the selected commits combined into one, which is then the
 * tip of the branch: its message goes to the commit panel, to be edited and
 * amended there. Commits deeper in the history are squashed with an interactive
 * rebase, which replays what lies above them.
 */
export function squashPlan(
  state: { commits: readonly Commit[]; status: { head: Head } | null },
  shas: readonly Sha[],
): SquashPlan | null {
  const head = state.status?.head
  if (shas.length < 2 || !head || head.type !== 'branch') return null
  const bySha = new Map(state.commits.map((commit) => [commit.sha, commit]))
  // The branch's own commits, newest first: each the first parent of the one before it.
  const line: Commit[] = []
  for (let cursor: string | undefined = head.sha; cursor && bySha.has(cursor); cursor = line.at(-1)?.parents[0]) {
    line.push(bySha.get(cursor)!)
  }
  const placeOf = new Map(line.map((commit, index) => [commit.sha, index]))
  const places = shas.map((sha) => placeOf.get(sha))
  if (places.some((place) => place === undefined)) return null
  const chosen = places.sort((a, b) => a! - b!) as number[]
  const newest = chosen[0]
  const oldest = chosen[chosen.length - 1]
  // Consecutive, each right below the one before it, and up to the tip of the branch.
  if (newest !== 0 || oldest !== chosen.length - 1) return null
  const onto = line[oldest].parents[0]
  if (onto === undefined || line.slice(0, oldest + 1).some((commit) => commit.parents.length > 1)) return null
  // Git's own squashing keeps every message, the oldest first.
  const message = line
    .slice(newest, oldest + 1)
    .reverse()
    .map((commit) => commit.message)
    .join('\n\n')
  const steps: RebaseStep[] = []
  for (let place = oldest; place >= 0; place--) {
    const commit = line[place]
    // The oldest selected commit is kept, and the others above it are squashed into it.
    const squashed = place !== oldest
    steps.push(squashed ? { sha: commit.sha, action: 'squash', message } : { sha: commit.sha, action: 'pick' })
  }
  return { onto, steps, message }
}
