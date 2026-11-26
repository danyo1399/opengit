/**
 * Plans for rewriting one commit of the current branch with a rebase: give it
 * another message, drop it, or move it below its parent. Pure, so that it can
 * be checked on its own; the actions carry a plan out with `rebaseOnto`.
 */
import type { Commit, Head, RebaseStep, Sha } from '@opengit/core'

/** What rewriting a commit comes to: the commit to build on, and the commits replayed on it, oldest first. */
export interface RewritePlan {
  onto: Sha
  steps: RebaseStep[]
}

export type Rewrite = { kind: 'reword'; message: string } | { kind: 'drop' } | { kind: 'moveDown' }

/**
 * The plan to rewrite `sha`, or null when it cannot be. It can be when the
 * commit is on the current branch's own line, each commit the first parent of
 * the next, with no merge from it up to the tip, and the commit it is rebuilt
 * on has a parent of its own: moving a commit down swaps it with its parent,
 * so that parent must be no merge, and must not be the root.
 */
export function rewritePlan(
  state: { commits: readonly Commit[]; status: { head: Head } | null },
  sha: Sha,
  rewrite: Rewrite,
): RewritePlan | null {
  const head = state.status?.head
  if (!head || head.type !== 'branch') return null
  const bySha = new Map(state.commits.map((commit) => [commit.sha, commit]))
  // The branch's own commits, newest first, down to the one rewritten and, to move it down, its parent.
  const line: Commit[] = []
  for (let cursor: string | undefined = head.sha; cursor && bySha.has(cursor); cursor = line.at(-1)?.parents[0]) {
    line.push(bySha.get(cursor)!)
    if (cursor === sha) break
  }
  if (line.at(-1)?.sha !== sha) return null
  if (rewrite.kind === 'moveDown') {
    const below = bySha.get(line.at(-1)!.parents[0] ?? '')
    if (!below) return null
    line.push(below)
  }
  const oldest = line[line.length - 1]
  const onto = oldest.parents[0]
  if (onto === undefined || line.some((commit) => commit.parents.length > 1)) return null

  const replayed = [...line].reverse()
  const steps: RebaseStep[] = replayed.map((commit) => ({ sha: commit.sha, action: 'pick' }))
  const at = replayed.findIndex((commit) => commit.sha === sha)
  if (rewrite.kind === 'reword') steps[at] = { sha, action: 'reword', message: rewrite.message }
  else if (rewrite.kind === 'drop') steps[at] = { sha, action: 'drop' }
  else [steps[at - 1], steps[at]] = [steps[at], steps[at - 1]]
  return { onto, steps }
}
