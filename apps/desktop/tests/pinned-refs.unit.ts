import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Ref } from '@opengit/core'
import { isPinned, loadPinnedRefs, prunePinnedRefs, readPinnedRefs, savePinnedRefs, withPinned, withoutPinned } from '@renderer/state/pinnedRefs'

afterEach(() => {
  vi.unstubAllGlobals()
})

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

  it('persists, loads, and migrates pinned refs by normalized repository key', () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
    })

    expect(loadPinnedRefs('/repo/.git')).toEqual([])

    savePinnedRefs('/repo/.git/', ['refs/heads/develop', 'refs/remotes/origin/staging'])
    expect(loadPinnedRefs('/repo/.git')).toEqual(['refs/heads/develop', 'refs/remotes/origin/staging'])
    expect(loadPinnedRefs('C:\\repo\\.git\\')).toEqual([])

    // Migrates legacy per-worktree entries, merges with canonical pins, and deletes legacy key.
    store.set('opengit.pinned-refs:/repo.wt/feature/', JSON.stringify(['refs/heads/staging', 'refs/heads/develop', '', 42, null]))
    expect(readPinnedRefs('/repo/.git', '/repo.wt/feature/')).toEqual([
      'refs/heads/develop',
      'refs/remotes/origin/staging',
      'refs/heads/staging',
    ])
    expect(store.has('opengit.pinned-refs:/repo.wt/feature/')).toBe(false)
    expect(store.has('opengit.pinned-refs:/repo.wt/feature')).toBe(false)
    expect(loadPinnedRefs('/repo/.git')).toEqual([
      'refs/heads/develop',
      'refs/remotes/origin/staging',
      'refs/heads/staging',
    ])

    // Saving empty list clears the storage key.
    savePinnedRefs('/repo/.git', [])
    expect(store.has('opengit.pinned-refs:/repo/.git')).toBe(false)
  })

  it('handles corrupted or throwing localStorage gracefully', () => {
    const store = new Map<string, string>([['opengit.pinned-refs:/repo/.git', '{not-json']])
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: () => {
        throw new Error('quota exceeded')
      },
      removeItem: () => {
        throw new Error('denied')
      },
    })

    expect(readPinnedRefs('/repo/.git')).toBeNull()
    expect(loadPinnedRefs('/repo/.git')).toEqual([])
    expect(() => savePinnedRefs('/repo/.git', ['refs/heads/main'])).not.toThrow()
    expect(() => savePinnedRefs('/repo/.git', [])).not.toThrow()

    store.set('opengit.pinned-refs:/repo/.git', JSON.stringify({ ref: 'refs/heads/main' }))
    expect(readPinnedRefs('/repo/.git')).toEqual([])
    expect(loadPinnedRefs('/repo/.git')).toEqual([])
  })
})
