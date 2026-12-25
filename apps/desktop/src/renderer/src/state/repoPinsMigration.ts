/**
 * One-time migration of legacy renderer `localStorage` pinned refs and pinned
 * worktrees (`opengit.pinned-refs:*`, `opengit.pinned-worktrees:*`, including
 * legacy per-worktree keys) into the profile-scoped main-process pin store.
 */
import {
  normalizePinnedRefsList,
  normalizePinnedWorktreesList,
  normalizeRepoPinKey,
  type RepoPinsStoreData,
} from '@shared/repoPins'

export const LEGACY_PINNED_REFS_PREFIX = 'opengit.pinned-refs:'
export const LEGACY_PINNED_WORKTREES_PREFIX = 'opengit.pinned-worktrees:'

interface LegacyPinEntry {
  storageKey: string
  rawRepoKey: string
  values: string[]
}

interface ScannedLegacyPins {
  refEntries: LegacyPinEntry[]
  worktreeEntries: LegacyPinEntry[]
  allStorageKeys: string[]
}

function parseLegacyArray(raw: string | null): string[] {
  if (raw === null) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string' && item.length > 0) : []
  } catch {
    return []
  }
}

function scanLegacyLocalStoragePins(storage: Pick<Storage, 'length' | 'key' | 'getItem'>): ScannedLegacyPins {
  const refEntries: LegacyPinEntry[] = []
  const worktreeEntries: LegacyPinEntry[] = []
  const allStorageKeys: string[] = []

  try {
    for (let i = 0; i < storage.length; i++) {
      const storageKey = storage.key(i)
      if (!storageKey) continue
      if (storageKey.startsWith(LEGACY_PINNED_REFS_PREFIX)) {
        allStorageKeys.push(storageKey)
        const rawRepoKey = storageKey.slice(LEGACY_PINNED_REFS_PREFIX.length)
        const values = normalizePinnedRefsList(parseLegacyArray(storage.getItem(storageKey)))
        if (rawRepoKey.trim() && values.length > 0) {
          refEntries.push({ storageKey, rawRepoKey, values })
        }
      } else if (storageKey.startsWith(LEGACY_PINNED_WORKTREES_PREFIX)) {
        allStorageKeys.push(storageKey)
        const rawRepoKey = storageKey.slice(LEGACY_PINNED_WORKTREES_PREFIX.length)
        const values = normalizePinnedWorktreesList(parseLegacyArray(storage.getItem(storageKey)))
        if (rawRepoKey.trim() && values.length > 0) {
          worktreeEntries.push({ storageKey, rawRepoKey, values })
        }
      }
    }
  } catch {
    return { refEntries: [], worktreeEntries: [], allStorageKeys: [] }
  }

  return { refEntries, worktreeEntries, allStorageKeys }
}

export interface MigrateLegacyRepoPinsOptions {
  storage?: Pick<Storage, 'length' | 'key' | 'getItem' | 'removeItem'> | null
  resolveCommonDirs: (paths: readonly string[]) => Promise<Record<string, string | null>>
  migrate: (incoming: Partial<RepoPinsStoreData>) => Promise<RepoPinsStoreData>
}

function mergeOrderedEntries(
  entries: readonly LegacyPinEntry[],
  resolvedCommonDirs: Readonly<Record<string, string | null>>,
): Record<string, string[]> {
  const canonicalFirst: Array<{ targetKey: string; isCanonical: boolean; values: string[] }> = []

  for (const entry of entries) {
    const resolved = resolvedCommonDirs[entry.rawRepoKey]
    const normalizedRaw = normalizeRepoPinKey(entry.rawRepoKey)
    const targetKey = resolved ? normalizeRepoPinKey(resolved) : normalizedRaw
    if (!targetKey) continue
    const isCanonical = normalizedRaw === targetKey || normalizedRaw.endsWith('/.git')
    canonicalFirst.push({ targetKey, isCanonical, values: entry.values })
  }

  // Canonical common-dir keys win ordering ahead of legacy per-worktree keys.
  canonicalFirst.sort((a, b) => Number(b.isCanonical) - Number(a.isCanonical))

  const result: Record<string, string[]> = {}
  for (const item of canonicalFirst) {
    const existing = result[item.targetKey]
    if (!existing) {
      result[item.targetKey] = [...item.values]
      continue
    }
    const seen = new Set(existing)
    for (const value of item.values) {
      if (!seen.has(value)) {
        seen.add(value)
        existing.push(value)
      }
    }
  }
  return result
}

/**
 * Migrate any legacy `localStorage` pinned-refs / pinned-worktrees keys into the
 * main-process store, resolving legacy per-worktree keys to their repository
 * common dir when available, and delete the legacy keys only after migration succeeds.
 *
 * Returns the updated `RepoPinsStoreData` when migration ran, or `null` when no
 * legacy keys were present.
 */
export async function migrateLegacyLocalStoragePins(
  options: MigrateLegacyRepoPinsOptions,
): Promise<RepoPinsStoreData | null> {
  const storage = options.storage !== undefined ? options.storage : typeof localStorage !== 'undefined' ? localStorage : null
  if (!storage) return null

  const scanned = scanLegacyLocalStoragePins(storage)
  if (scanned.allStorageKeys.length === 0) return null

  const uniquePaths = [
    ...new Set([
      ...scanned.refEntries.map((entry) => entry.rawRepoKey),
      ...scanned.worktreeEntries.map((entry) => entry.rawRepoKey),
    ]),
  ]

  let resolvedCommonDirs: Record<string, string | null> = {}
  if (uniquePaths.length > 0) {
    try {
      resolvedCommonDirs = await options.resolveCommonDirs(uniquePaths)
    } catch {
      resolvedCommonDirs = {}
    }
  }

  const refs = mergeOrderedEntries(scanned.refEntries, resolvedCommonDirs)
  const worktrees = mergeOrderedEntries(scanned.worktreeEntries, resolvedCommonDirs)

  const migrated = await options.migrate({ refs, worktrees })

  for (const storageKey of scanned.allStorageKeys) {
    try {
      storage.removeItem(storageKey)
    } catch {
      // Best-effort cleanup after successful persistence in main store.
    }
  }

  return migrated
}
