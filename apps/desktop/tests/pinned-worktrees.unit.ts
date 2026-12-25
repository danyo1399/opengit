import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isWorktreePinned,
  orderPinnedWorktrees,
  prunePinnedWorktrees,
  withoutPinnedWorktree,
  withPinnedWorktree,
} from '@renderer/state/pinnedWorktrees'
import { migrateLegacyLocalStoragePins } from '@renderer/state/repoPinsMigration'
import { createRepoPinsStore } from '../src/main/repoPins'
import type { RepoPinsChangedPayload } from '../src/shared/repoPins'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const checkout = (p: string) => ({ path: p })

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    map,
    get length() {
      return map.size
    },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v)
    },
    removeItem: (k: string) => {
      map.delete(k)
    },
  }
}

describe('pinnedWorktrees', () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true })
    }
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

  it('persists, normalizes, deduplicates, clears, and broadcasts pinned worktrees via main repoPins store', async () => {
    const dir = await makeTempDir('opengit-repo-pins-wt-')
    const broadcasts: RepoPinsChangedPayload[] = []
    const store = createRepoPinsStore({
      dataDir: () => dir,
      onChanged: (payload) => broadcasts.push(payload),
    })

    expect(await store.getPinnedWorktrees('/repo/.git')).toEqual([])

    const saved = await store.setPinnedWorktrees('/repo/.git/', ['/repo.wt/b/', 'C:\\repo.wt\\c\\', '/repo.wt/b'])
    expect(saved).toEqual(['/repo.wt/b', 'C:/repo.wt/c'])
    expect(await store.getPinnedWorktrees('/repo/.git')).toEqual(['/repo.wt/b', 'C:/repo.wt/c'])
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]).toEqual({
      kind: 'worktrees',
      repoKey: '/repo/.git',
      pins: { refs: {}, worktrees: { '/repo/.git': ['/repo.wt/b', 'C:/repo.wt/c'] } },
    })

    // Persists across restarts.
    const reloaded = createRepoPinsStore({ dataDir: () => dir })
    expect(await reloaded.getPinnedWorktrees('/repo/.git')).toEqual(['/repo.wt/b', 'C:/repo.wt/c'])

    // Clearing removes the key from disk.
    await store.setPinnedWorktrees('/repo/.git', [])
    expect(await store.getAll()).toEqual({ refs: {}, worktrees: {} })
    expect(broadcasts).toHaveLength(2)
  })

  it('migrates legacy localStorage pinned-worktrees keys and removes them after success', async () => {
    const dir = await makeTempDir('opengit-repo-pins-wt-migrate-')
    const store = createRepoPinsStore({ dataDir: () => dir })
    const storage = makeMemoryStorage({
      'opengit.pinned-worktrees:/repo/.git': JSON.stringify(['/repo.wt/a/', '', 42, null, '/repo.wt/a']),
      'opengit.pinned-worktrees:/repo.wt/feature': JSON.stringify(['/repo.wt/b', '/repo.wt/a']),
    })

    const migrated = await migrateLegacyLocalStoragePins({
      storage,
      resolveCommonDirs: async () => ({
        '/repo/.git': '/repo/.git',
        '/repo.wt/feature': '/repo/.git',
      }),
      migrate: (incoming) => store.migrate(incoming),
    })

    expect(migrated?.worktrees['/repo/.git']).toEqual(['/repo.wt/a', '/repo.wt/b'])
    expect(storage.map.size).toBe(0)
    expect(await store.getPinnedWorktrees('/repo/.git')).toEqual(['/repo.wt/a', '/repo.wt/b'])
  })
})
