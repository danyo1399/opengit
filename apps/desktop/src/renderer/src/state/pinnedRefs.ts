/**
 * Branches pinned to the left edge of the commit graph, kept per repository in
 * the order they were pinned. Each pinned branch reserves the next leftmost
 * lane for its first-parent lineage.
 */
import type { Ref } from '@opengit/core'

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

const key = (repoPath: string): string => `opengit.pinned-refs:${repoPath}`

/** Read the repository's pinned refs from storage; empty when nothing was kept or storage is unreadable. */
export function loadPinnedRefs(repoPath: string): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key(repoPath)) ?? 'null')
    if (!Array.isArray(stored)) return []
    return [...new Set(stored.filter((item): item is string => typeof item === 'string' && item.length > 0))]
  } catch {
    return []
  }
}

export function savePinnedRefs(repoPath: string, pinned: readonly string[]): void {
  try {
    if (pinned.length === 0) localStorage.removeItem(key(repoPath))
    else localStorage.setItem(key(repoPath), JSON.stringify(pinned))
  } catch {
    // Storage that is full or refused costs the choice its persistence, nothing else.
  }
}
