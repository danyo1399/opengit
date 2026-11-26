import { describe, expect, it } from 'vitest'
import type { Ref } from '@opengit/core'
import { isPinned, prunePinnedRefs, withPinned, withoutPinned } from '@renderer/state/pinnedRefs'

const ref = (name: string): Ref => ({
  name,
  shortName: name,
  type: name.startsWith('refs/heads/') ? 'head' : name.startsWith('refs/tags/') ? 'tag' : 'remote',
  sha: '0'.repeat(40),
})

const refs = [ref('refs/heads/main'), ref('refs/heads/feature'), ref('refs/remotes/origin/main')]

describe('pinnedRefs', () => {
  it('pins and unpins refs while preserving order and avoiding duplicates', () => {
    const first = withPinned([], 'refs/remotes/origin/main')
    expect(first).toEqual(['refs/remotes/origin/main'])
    expect(isPinned(first, 'refs/remotes/origin/main')).toBe(true)
    expect(isPinned(first, 'refs/heads/main')).toBe(false)

    const second = withPinned(first, 'refs/heads/main')
    expect(second).toEqual(['refs/remotes/origin/main', 'refs/heads/main'])
    expect(withPinned(second, 'refs/remotes/origin/main')).toEqual(second)

    expect(withoutPinned(second, 'refs/remotes/origin/main')).toEqual(['refs/heads/main'])
  })

  it('prunes refs that no longer exist and keeps the array reference when unchanged', () => {
    const kept = ['refs/heads/main', 'refs/remotes/origin/main']
    expect(prunePinnedRefs(kept, refs)).toBe(kept)
    expect(prunePinnedRefs(['refs/heads/gone', 'refs/remotes/origin/main'], refs)).toEqual(['refs/remotes/origin/main'])
  })
})
