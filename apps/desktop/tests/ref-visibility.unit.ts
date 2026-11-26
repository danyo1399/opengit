import { describe, expect, it } from 'vitest'
import type { Ref } from '@opengit/core'
import { covers, graphRevisions, pruneRefVisibility, stashRef } from '@renderer/state/refVisibility'

const ref = (name: string): Ref => ({ name, shortName: name, type: name.startsWith('refs/heads/') ? 'head' : name.startsWith('refs/tags/') ? 'tag' : 'remote', sha: '0'.repeat(40) })
const sha = (digit: string) => digit.repeat(40)

const refs = [
  ref('refs/heads/main'),
  ref('refs/heads/feature'),
  ref('refs/heads/feature/2'),
  ref('refs/remotes/origin/HEAD'),
  ref('refs/remotes/origin/main'),
  ref('refs/remotes/origin/feature'),
  ref('refs/remotes/upstream/main'),
  ref('refs/tags/v1'),
]
const stashes = [{ sha: sha('a') }, { sha: sha('b') }]
const everything = ['--branches', '--remotes', '--tags', 'HEAD', sha('a'), sha('b')]

describe('covers', () => {
  it('covers the ref the rule names', () => {
    expect(covers(['refs/heads/feature'], 'refs/heads/feature')).toBe(true)
    expect(covers(['refs/heads/feature'], 'refs/heads/main')).toBe(false)
    // Not a branch whose name starts the same way.
    expect(covers(['refs/heads/feature'], 'refs/heads/feature/2')).toBe(false)
    expect(covers(['refs/heads/orig'], 'refs/heads/origin/main')).toBe(false)
  })

  it('covers everything under a remote or a kind of ref the rule names', () => {
    expect(covers(['refs/remotes/origin'], 'refs/remotes/origin/main')).toBe(true)
    expect(covers(['refs/remotes/origin'], 'refs/remotes/origin/feature')).toBe(true)
    expect(covers(['refs/remotes/origin'], 'refs/remotes/upstream/main')).toBe(false)
    expect(covers(['refs/tags'], 'refs/tags/v1')).toBe(true)
    expect(covers(['refs/heads'], 'refs/heads/feature/2')).toBe(true)
    expect(covers(['refs/stash'], stashRef(stashes[0]))).toBe(true)
  })
})

describe('graphRevisions', () => {
  it('walks every branch, remote, tag, HEAD and stash when nothing is hidden or soloed', () => {
    expect(graphRevisions({ hidden: [], solo: [] }, refs, stashes)).toEqual(everything)
    expect(graphRevisions({ hidden: [], solo: [] }, [ref('refs/heads/main')], [])).toEqual(['--branches', '--remotes', '--tags', 'HEAD'])
  })

  it('leaves a hidden branch out of what the branches stand for', () => {
    expect(graphRevisions({ hidden: ['refs/heads/feature'], solo: [] }, refs, stashes)).toEqual(['--exclude=feature', '--branches', ...everything.slice(1)])
    // Its neighbour with the longer name is another branch, and is not hidden with it.
    expect(graphRevisions({ hidden: ['refs/heads/feature'], solo: [] }, [ref('refs/heads/feature'), ref('refs/heads/feature/2')], [])).toEqual([
      '--exclude=feature',
      '--branches',
      '--remotes',
      '--tags',
      'HEAD',
    ])
  })

  it('leaves every branch of a hidden remote out, and a kind of ref hidden as a whole', () => {
    expect(graphRevisions({ hidden: ['refs/remotes/origin', 'refs/tags'], solo: [] }, refs, stashes)).toEqual([
      '--branches',
      '--exclude=origin/*',
      '--remotes',
      '--exclude=*',
      '--tags',
      'HEAD',
      sha('a'),
      sha('b'),
    ])
    // Every branch hidden: HEAD still walks the checked-out history.
    expect(graphRevisions({ hidden: ['refs/heads'], solo: [] }, refs, stashes)).toEqual(['--exclude=*', ...everything])
  })

  it('leaves a hidden stash out', () => {
    expect(graphRevisions({ hidden: [stashRef(stashes[1])], solo: [] }, [ref('refs/heads/main')], stashes)).toEqual(['--branches', '--remotes', '--tags', 'HEAD', sha('a')])
    expect(graphRevisions({ hidden: ['refs/stash'], solo: [] }, [ref('refs/heads/main')], stashes)).toEqual(['--branches', '--remotes', '--tags', 'HEAD'])
  })

  it('walks only what is soloed: a branch, a remote with all of its branches, or a stash', () => {
    expect(graphRevisions({ hidden: [], solo: ['refs/heads/feature'] }, refs, stashes)).toEqual(['refs/heads/feature'])
    expect(graphRevisions({ hidden: [], solo: ['refs/remotes/origin'] }, refs, stashes)).toEqual(['--remotes=origin/*'])
    expect(graphRevisions({ hidden: ['refs/tags'], solo: ['refs/heads/main', stashRef(stashes[0])] }, refs, stashes)).toEqual(['refs/heads/main', sha('a')])
    // What is hidden does not matter while something is soloed.
    expect(graphRevisions({ hidden: ['refs/heads/feature'], solo: ['refs/heads/main'] }, refs, stashes)).toEqual(['refs/heads/main'])
  })

  it('ignores a rule for a ref that is gone, as if it had never been made', () => {
    expect(graphRevisions({ hidden: ['refs/heads/gone'], solo: [] }, refs, stashes)).toEqual(everything)
    expect(graphRevisions({ hidden: [], solo: ['refs/heads/gone'] }, refs, stashes)).toEqual(everything)
    // A remote hidden as a whole goes on applying while it has a branch.
    expect(graphRevisions({ hidden: ['refs/remotes/upstream'], solo: [] }, [ref('refs/heads/main'), ref('refs/remotes/upstream/main')], [])).toEqual([
      '--branches',
      '--exclude=upstream/*',
      '--remotes',
      '--tags',
      'HEAD',
    ])
  })
})

describe('pruneRefVisibility', () => {
  it('drops the rules for refs that are gone, and keeps the object when every rule still matches', () => {
    const kept = { hidden: ['refs/heads/feature', 'refs/remotes/origin'], solo: [] }
    expect(pruneRefVisibility(kept, refs, stashes)).toBe(kept)
    expect(pruneRefVisibility({ hidden: ['refs/heads/gone', 'refs/tags/v1', stashRef({ sha: sha('c') })], solo: [] }, refs, stashes)).toEqual({ hidden: ['refs/tags/v1'], solo: [] })
    // A remote's rule goes only once the remote has no branch left.
    expect(pruneRefVisibility({ hidden: [], solo: ['refs/remotes/upstream'] }, [ref('refs/heads/main')], []).solo).toEqual([])
    expect(pruneRefVisibility({ hidden: [], solo: ['refs/remotes/upstream'] }, [ref('refs/remotes/upstream/main')], []).solo).toEqual(['refs/remotes/upstream'])
  })
})
