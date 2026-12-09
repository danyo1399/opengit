import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isWorktreePinned,
  loadPinnedWorktrees,
  orderPinnedWorktrees,
  prunePinnedWorktrees,
  savePinnedWorktrees,
  withoutPinnedWorktree,
  withPinnedWorktree,
} from '@renderer/state/pinnedWorktrees'

const checkout = (path: string) => ({ path })

describe('pinnedWorktrees', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('pins and unpins worktrees while preserving order, avoiding duplicates, and normalizing paths', () => {
    const first = withPinnedWorktree([], '/repo/worktrees/a/')
    expect(first).toEqual(['/repo/worktrees/a'])
    expect(isWorktreePinned(first, '/repo/worktrees/a')).toBe(true)
    expect(isWorktreePinned(first, '/repo/worktrees/a/')).toBe(true)
    expect(isWorktreePinned(first, 'C:\\repo\\worktrees\\a\\')).toBe(false)
    expect(isWorktreePinned(withPinnedWorktree([], 'C:\\repo\\worktrees\\a\\'), 'C:/repo/worktrees/a')).toBe(true)

    const second = withPinnedWorktree(first, '/repo/worktrees/b')
    expect(second).toEqual(['/repo/worktrees/a', '/repo/worktrees/b'])
    expect(withPinnedWorktree(second, '/repo/worktrees/a/')).toEqual(second)

    expect(withoutPinnedWorktree(second, '/repo/worktrees/a/')).toEqual(['/repo/worktrees/b'])
  })

  it('orders pinned checkouts first in pin order followed by unpinned checkouts in original order', () => {
    const checkouts = [checkout('/repo'), checkout('/repo.wt/a'), checkout('/repo.wt/b'), checkout('/repo.wt/c')]

    expect(orderPinnedWorktrees(checkouts, [])).toEqual(checkouts)
    expect(orderPinnedWorktrees(checkouts, ['/repo.wt/c'])).toEqual([
      checkout('/repo.wt/c'),
      checkout('/repo'),
      checkout('/repo.wt/a'),
      checkout('/repo.wt/b'),
    ])
    expect(orderPinnedWorktrees(checkouts, ['/repo.wt/b/', '/repo'])).toEqual([
      checkout('/repo.wt/b'),
      checkout('/repo'),
      checkout('/repo.wt/a'),
      checkout('/repo.wt/c'),
    ])
    expect(orderPinnedWorktrees(checkouts, ['/repo.wt/a'])).toEqual([
      checkout('/repo.wt/a'),
      checkout('/repo'),
      checkout('/repo.wt/b'),
      checkout('/repo.wt/c'),
    ])
  })

  it('prunes worktrees that no longer exist and keeps the array reference when unchanged', () => {
    const checkouts = [checkout('/repo'), checkout('/repo.wt/a')]
    const kept = ['/repo', '/repo.wt/a']
    expect(prunePinnedWorktrees(kept, checkouts)).toBe(kept)
    expect(prunePinnedWorktrees(['/repo.wt/gone', '/repo.wt/a'], checkouts)).toEqual(['/repo.wt/a'])
    expect(prunePinnedWorktrees([], checkouts)).toEqual([])
  })

  it('always treats the main checkout as pinned, orders it first, and prunes legacy main entries', () => {
    const main = { path: '/repo', isMain: true }
    const wtA = { path: '/repo.wt/a', isMain: false }
    const wtB = { path: '/repo.wt/b', isMain: false }

    expect(isWorktreePinned([], main)).toBe(true)
    expect(isWorktreePinned([], wtA)).toBe(false)
    expect(isWorktreePinned(['/repo.wt/a'], wtA)).toBe(true)

    expect(orderPinnedWorktrees([wtA, main, wtB], [])).toEqual([main, wtA, wtB])
    expect(orderPinnedWorktrees([wtA, main, wtB], ['/repo.wt/b'])).toEqual([main, wtB, wtA])
    expect(orderPinnedWorktrees([wtA, main, wtB], ['/repo.wt/b', '/repo'])).toEqual([main, wtB, wtA])

    const kept = ['/repo.wt/a']
    expect(prunePinnedWorktrees(kept, [main, wtA])).toBe(kept)
    expect(prunePinnedWorktrees(['/repo', '/repo.wt/a'], [main, wtA])).toEqual(['/repo.wt/a'])
  })

  it('persists and loads pinned worktrees by normalized repository key', () => {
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

    expect(loadPinnedWorktrees('/repo/.git')).toEqual([])

    savePinnedWorktrees('/repo/.git/', ['/repo.wt/b', '/repo'])
    expect(loadPinnedWorktrees('/repo/.git')).toEqual(['/repo.wt/b', '/repo'])
    expect(loadPinnedWorktrees('C:\\repo\\.git\\')).toEqual([])

    // Deduplicates and filters malformed entries when reading.
    store.set('opengit.pinned-worktrees:/repo/.git', JSON.stringify(['/repo.wt/a/', '', 42, null, '/repo.wt/a']))
    expect(loadPinnedWorktrees('/repo/.git')).toEqual(['/repo.wt/a'])

    // Saving empty list clears the storage key.
    savePinnedWorktrees('/repo/.git', [])
    expect(store.has('opengit.pinned-worktrees:/repo/.git')).toBe(false)
  })

  it('handles corrupted or throwing localStorage gracefully', () => {
    const store = new Map<string, string>([['opengit.pinned-worktrees:/repo/.git', '{not-json']])
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: () => {
        throw new Error('quota exceeded')
      },
      removeItem: () => {
        throw new Error('denied')
      },
    })

    expect(loadPinnedWorktrees('/repo/.git')).toEqual([])
    expect(() => savePinnedWorktrees('/repo/.git', ['/repo'])).not.toThrow()
    expect(() => savePinnedWorktrees('/repo/.git', [])).not.toThrow()

    store.set('opengit.pinned-worktrees:/repo/.git', JSON.stringify({ path: '/repo' }))
    expect(loadPinnedWorktrees('/repo/.git')).toEqual([])
  })
})
