/**
 * Branches pinned to the left edge of the commit graph, kept per repository in
 * the order they were pinned. Each pinned branch reserves the next leftmost
 * lane for its first-parent lineage.
 */
import type { Ref } from '@opengit/core'
import { pathKey } from '@renderer/util/paths'

export const NO_PINNED_REFS: readonly string[] = []

/** Whether a ref (by full name such as `refs/heads/main` or `refs/remotes/origin/main`) is pinned. */
export const isPinned = (pinned: readonly string[], name: string): boolean => pinned.includes(name)

/** Pin `name` to the left (keeping existing order and ignoring duplicates). */
export const withPinned = (pinned: readonly string[], name: string): string[] => (pinned.includes(name) ? [...pinned] : [...pinned, name])

/** Unpin `name`. */
export const withoutPinned = (pinned: readonly string[], name: string): string[] => pinned.filter((item) => item !== name)

/** Drop pinned refs that no longer exist in `refs`. Returns the same array when nothing changed. */
export function prunePinnedRefs(pinned: readonly string[], refs: readonly Ref[]): readonly string[] {
  if (pinned.length === 0) return pinned
  const live = new Set(refs.map((ref) => ref.name))
  const kept = pinned.filter((name) => live.has(name))
  return kept.length === pinned.length ? pinned : kept
}

const key = (repoKey: string): string => `opengit.pinned-refs:${pathKey(repoKey)}`

function parseStored(raw: string | null): string[] | null {
  if (raw === null) return null
  const stored: unknown = JSON.parse(raw)
  if (!Array.isArray(stored)) return null
  return [...new Set(stored.filter((item): item is string => typeof item === 'string' && item.length > 0))]
}

/**
 * Read the repository's pinned refs from storage, migrating any legacy per-worktree
 * entries into the shared repository key. Returns null when storage is unreadable.
 */
export function readPinnedRefs(repoKey: string, legacyPath?: string): string[] | null {
  try {
    const canonicalKey = key(repoKey)
    const canonical = parseStored(localStorage.getItem(canonicalKey))

    if (legacyPath) {
      const legacyKeys = [...new Set([`opengit.pinned-refs:${legacyPath}`, key(legacyPath)])].filter((candidate) => candidate !== canonicalKey)
      const migrated: string[] = []
      let foundLegacy = false
      for (const legacyKey of legacyKeys) {
        const raw = localStorage.getItem(legacyKey)
        if (raw === null) continue
        foundLegacy = true
        try {
          migrated.push(...(parseStored(raw) ?? []))
        } catch {
          // Ignore malformed legacy payload, still remove the stale key.
        }
        localStorage.removeItem(legacyKey)
      }
      if (foundLegacy) {
        const merged = [...new Set([...(canonical ?? []), ...migrated])]
        if (merged.length > 0) localStorage.setItem(canonicalKey, JSON.stringify(merged))
        return merged
      }
    }

    return canonical ?? []
  } catch {
    return null
  }
}

/** Read the repository's pinned refs from storage; empty when nothing was kept or storage is unreadable. */
export function loadPinnedRefs(repoKey: string, legacyPath?: string): string[] {
  return readPinnedRefs(repoKey, legacyPath) ?? []
}

export function savePinnedRefs(repoKey: string, pinned: readonly string[]): void {
  try {
    if (pinned.length === 0) localStorage.removeItem(key(repoKey))
    else localStorage.setItem(key(repoKey), JSON.stringify(pinned))
  } catch {
    // Storage that is full or refused costs the choice its persistence, nothing else.
  }
}
