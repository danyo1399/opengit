import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Ref } from '@opengit/core'
import { isPinned, prunePinnedRefs, withPinned, withoutPinned } from '@renderer/state/pinnedRefs'
import { migrateLegacyLocalStoragePins } from '@renderer/state/repoPinsMigration'
import { createRepoPinsStore } from '../src/main/repoPins'
import type { RepoPinsChangedPayload } from '../src/shared/repoPins'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const ref = (name: string): Ref => ({
  name,
  shortName: name,
  type: name.startsWith('refs/heads/') ? 'head' : name.startsWith('refs/tags/') ? 'tag' : 'remote',
  sha: '0'.repeat(40),
})

const refs = [ref('refs/heads/main'), ref('refs/heads/feature'), ref('refs/remotes/origin/main')]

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

  it('persists, reloads, preserves order, cleans empty lists, and broadcasts updates via main repoPins store', async () => {
    const dir = await makeTempDir('opengit-repo-pins-refs-')
    const broadcasts: RepoPinsChangedPayload[] = []
    const store = createRepoPinsStore({
      dataDir: () => dir,
      onChanged: (payload) => broadcasts.push(payload),
    })

    expect(await store.getPinnedRefs('/repo/.git')).toEqual([])

    const saved = await store.setPinnedRefs('/repo/.git/', [
      'refs/heads/develop',
      'refs/remotes/origin/staging',
      'refs/heads/develop',
      '',
    ])
    expect(saved).toEqual(['refs/heads/develop', 'refs/remotes/origin/staging'])
    expect(await store.getPinnedRefs('/repo/.git')).toEqual(['refs/heads/develop', 'refs/remotes/origin/staging'])
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]).toEqual({
      kind: 'refs',
      repoKey: '/repo/.git',
      pins: { refs: { '/repo/.git': ['refs/heads/develop', 'refs/remotes/origin/staging'] }, worktrees: {} },
    })

    // Writing identical order does not emit a redundant broadcast.
    await store.setPinnedRefs('/repo/.git', ['refs/heads/develop', 'refs/remotes/origin/staging'])
    expect(broadcasts).toHaveLength(1)

    // Reloading in a fresh store instance reads persisted pins from disk (e.g. after app restart).
    const reloaded = createRepoPinsStore({ dataDir: () => dir })
    expect(await reloaded.getPinnedRefs('/repo/.git')).toEqual(['refs/heads/develop', 'refs/remotes/origin/staging'])

    // Clearing removes the key from persisted storage and broadcasts the update.
    await store.setPinnedRefs('/repo/.git', [])
    expect(await store.getAll()).toEqual({ refs: {}, worktrees: {} })
    expect(broadcasts).toHaveLength(2)
  })

  it('migrates legacy localStorage pinned-refs and per-worktree keys once and cleans them up', async () => {
    const dir = await makeTempDir('opengit-repo-pins-migrate-')
    const broadcasts: RepoPinsChangedPayload[] = []
    const store = createRepoPinsStore({
      dataDir: () => dir,
      onChanged: (payload) => broadcasts.push(payload),
    })

    // Existing main-store pin order is preserved ahead of migrated legacy entries.
    await store.setPinnedRefs('/repo/.git', ['refs/heads/main'])

    const storage = makeMemoryStorage({
      'opengit.pinned-refs:/repo/.git': JSON.stringify(['refs/heads/develop', 'refs/remotes/origin/staging']),
      'opengit.pinned-refs:/repo.wt/feature/': JSON.stringify(['refs/heads/release', 'refs/heads/develop', '', 42, null]),
      'opengit.pinned-refs:/corrupt/.git': '{not-json',
      'opengit.other-key': 'untouched',
    })

    const migrated = await migrateLegacyLocalStoragePins({
      storage,
      resolveCommonDirs: async (paths) => ({
        '/repo/.git': '/repo/.git',
        '/repo.wt/feature/': '/repo/.git',
        ...(paths.includes('/corrupt/.git') ? { '/corrupt/.git': null } : {}),
      }),
      migrate: (incoming) => store.migrate(incoming),
    })

    expect(migrated?.refs['/repo/.git']).toEqual([
      'refs/heads/main',
      'refs/heads/develop',
      'refs/remotes/origin/staging',
      'refs/heads/release',
    ])
    expect(storage.map.has('opengit.pinned-refs:/repo/.git')).toBe(false)
    expect(storage.map.has('opengit.pinned-refs:/repo.wt/feature/')).toBe(false)
    expect(storage.map.has('opengit.pinned-refs:/corrupt/.git')).toBe(false)
    expect(storage.map.get('opengit.other-key')).toBe('untouched')
    expect(broadcasts.at(-1)?.kind).toBe('all')

    // Subsequent call is a no-op once legacy keys are removed.
    const second = await migrateLegacyLocalStoragePins({
      storage,
      resolveCommonDirs: vi.fn(async () => ({})),
      migrate: vi.fn(async () => ({ refs: {}, worktrees: {} })),
    })
    expect(second).toBeNull()
  })

  it('keeps legacy localStorage keys intact when main-store migration fails', async () => {
    const storage = makeMemoryStorage({
      'opengit.pinned-refs:/repo/.git': JSON.stringify(['refs/heads/develop']),
    })

    await expect(
      migrateLegacyLocalStoragePins({
        storage,
        resolveCommonDirs: async () => ({ '/repo/.git': '/repo/.git' }),
        migrate: async () => {
          throw new Error('disk full')
        },
      }),
    ).rejects.toThrow('disk full')

    expect(storage.map.has('opengit.pinned-refs:/repo/.git')).toBe(true)
  })
})
