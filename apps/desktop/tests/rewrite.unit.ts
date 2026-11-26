import { describe, expect, it } from 'vitest'
import type { Commit } from '@opengit/core'
import { rewritePlan } from '@renderer/util/rewrite'
import { patchFileName } from '@renderer/util/patchFileName'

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

describe('rewritePlan', () => {
  const state = history(['d', 'c', 'b', 'a'])

  it('rewords a commit and replays the ones above it as they are', () => {
    expect(rewritePlan(state, sha('c'), { kind: 'reword', message: 'C!' })).toEqual({
      onto: sha('b'),
      steps: [
        { sha: sha('c'), action: 'reword', message: 'C!' },
        { sha: sha('d'), action: 'pick' },
      ],
    })
    expect(rewritePlan(state, sha('d'), { kind: 'reword', message: 'D!' })).toEqual({ onto: sha('c'), steps: [{ sha: sha('d'), action: 'reword', message: 'D!' }] })
  })

  it('drops a commit, the tip included', () => {
    expect(rewritePlan(state, sha('b'), { kind: 'drop' })).toEqual({
      onto: sha('a'),
      steps: [
        { sha: sha('b'), action: 'drop' },
        { sha: sha('c'), action: 'pick' },
        { sha: sha('d'), action: 'pick' },
      ],
    })
    expect(rewritePlan(state, sha('d'), { kind: 'drop' })).toEqual({ onto: sha('c'), steps: [{ sha: sha('d'), action: 'drop' }] })
  })

  it('moves a commit down by swapping it with its parent', () => {
    expect(rewritePlan(state, sha('c'), { kind: 'moveDown' })).toEqual({
      onto: sha('a'),
      steps: [
        { sha: sha('c'), action: 'pick' },
        { sha: sha('b'), action: 'pick' },
        { sha: sha('d'), action: 'pick' },
      ],
    })
  })

  it('refuses the root commit, a commit off the branch, a merge on the way, and a detached HEAD', () => {
    // The root has no parent to build on, and moving its child down would need one below the root.
    expect(rewritePlan(state, sha('a'), { kind: 'drop' })).toBeNull()
    expect(rewritePlan(state, sha('b'), { kind: 'moveDown' })).toBeNull()
    expect(rewritePlan(state, sha('elsewhere'), { kind: 'drop' })).toBeNull()
    const merged = history(['d', 'c', 'b', 'a'])
    merged.commits[1].parents = [sha('b'), sha('side')]
    expect(rewritePlan(merged, sha('b'), { kind: 'reword', message: 'x' })).toBeNull()
    expect(rewritePlan(merged, sha('d'), { kind: 'reword', message: 'x' })).not.toBeNull()
    expect(rewritePlan({ commits: state.commits, status: { head: { type: 'detached', sha: sha('d') } } }, sha('c'), { kind: 'drop' })).toBeNull()
  })
})

describe('patchFileName', () => {
  it('names a patch as git format-patch does', () => {
    expect(patchFileName('Fix the "login" page!')).toBe('0001-fix-the-login-page.patch')
    expect(patchFileName('')).toBe('0001-patch.patch')
    expect(patchFileName('x'.repeat(80))).toBe(`0001-${'x'.repeat(52)}.patch`)
  })
})
