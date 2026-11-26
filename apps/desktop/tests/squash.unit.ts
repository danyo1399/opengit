import { describe, expect, it } from 'vitest'
import type { Commit } from '@opengit/core'
import { squashPlan } from '@renderer/util/squash'

const sha = (name: string): string => name.padEnd(40, '0')

type History = { commits: Commit[]; status: { head: { type: 'branch'; name: string; sha: string } } }

/** A linear history, newest first, as the graph loads it; the first commit is the tip of the branch. */
function history(summaries: string[]): History {
  const commits: Commit[] = summaries.map((summary, index) => ({
    sha: sha(summary),
    parents: index === summaries.length - 1 ? [] : [sha(summaries[index + 1])],
    author: { name: 'Ada', email: 'ada@example.com' },
    authorDate: summaries.length - index,
    committer: { name: 'Ada', email: 'ada@example.com' },
    commitDate: summaries.length - index,
    message: summary,
    summary,
    body: '',
  }))
  return { commits, status: { head: { type: 'branch', name: 'main', sha: sha(summaries[0]) } } }
}

describe('squashPlan', () => {
  it('combines the consecutive commits at the tip of the branch, and takes their order from the history', () => {
    const state = history(['d', 'c', 'b', 'a', 'base'])
    expect(squashPlan(state, [sha('d'), sha('c')])).toEqual({
      onto: sha('b'),
      steps: [
        { sha: sha('c'), action: 'pick' },
        { sha: sha('d'), action: 'squash', message: 'c\n\nd' },
      ],
      message: 'c\n\nd',
    })
    expect(squashPlan(state, [sha('c'), sha('b'), sha('a'), sha('d')])).toEqual({
      onto: sha('base'),
      steps: [
        { sha: sha('a'), action: 'pick' },
        { sha: sha('b'), action: 'squash', message: 'a\n\nb\n\nc\n\nd' },
        { sha: sha('c'), action: 'squash', message: 'a\n\nb\n\nc\n\nd' },
        { sha: sha('d'), action: 'squash', message: 'a\n\nb\n\nc\n\nd' },
      ],
      message: 'a\n\nb\n\nc\n\nd',
    })
  })

  it('leaves commits deeper in the history to an interactive rebase: their message could not be edited afterwards', () => {
    const state = history(['d', 'c', 'b', 'a', 'base'])
    expect(squashPlan(state, [sha('b'), sha('a')])).toBeNull()
  })

  it('refuses anything but a consecutive line at the tip of the current branch, the oldest with a parent, and no merge', () => {
    const state = history(['d', 'c', 'b', 'a', 'base'])
    // Not consecutive: one left out in between.
    expect(squashPlan(state, [sha('d'), sha('b')])).toBeNull()
    // One commit is nothing to squash.
    expect(squashPlan(state, [sha('a')])).toBeNull()
    // The root commit has no parent to build on.
    expect(squashPlan(history(['b', 'a']), [sha('a'), sha('b')])).toBeNull()
    // Not on the branch's own line, such as a commit of another branch.
    expect(squashPlan(state, [sha('d'), sha('elsewhere')])).toBeNull()
    // A merge among the commits.
    const merged = history(['d', 'c', 'b', 'a', 'base'])
    merged.commits[1].parents = [sha('b'), sha('side')]
    expect(squashPlan(merged, [sha('d'), sha('c')])).toBeNull()
    // Not while HEAD is detached.
    expect(squashPlan({ commits: state.commits, status: { head: { type: 'detached', sha: sha('d') } } }, [sha('c'), sha('d')])).toBeNull()
  })
})
