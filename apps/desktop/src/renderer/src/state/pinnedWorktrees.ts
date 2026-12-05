/**
 * Worktrees pinned to the top of the Agents view, kept per repository in the
 * order they were pinned.
 */
import { pathKey } from '@renderer/util/paths'

/** Whether a worktree path is pinned. */
export const isWorktreePinned = (pinned: readonly string[], worktreePath: string): boolean => pinned.includes(pathKey(worktreePath))

/** Pin `worktreePath` to the top (keeping existing order and ignoring duplicates). */
export const withPinnedWorktree = (pinned: readonly string[], worktreePath: string): string[] => {
  const key = pathKey(worktreePath)
  return pinned.includes(key) ? [...pinned] : [...pinned, key]
}

/** Unpin `worktreePath`. */
export const withoutPinnedWorktree = (pinned: readonly string[], worktreePath: string): string[] => {
  const key = pathKey(worktreePath)
  return pinned.filter((item) => item !== key)
}

/** Drop pinned worktrees that no longer exist in `checkouts`. Returns the same array when nothing changed. */
export function prunePinnedWorktrees<T extends { path: string }>(pinned: readonly string[], checkouts: readonly T[]): readonly string[] {
  if (pinned.length === 0) return pinned
  const live = new Set(checkouts.map((checkout) => pathKey(checkout.path)))
  const kept = pinned.filter((item) => live.has(item))
  return kept.length === pinned.length ? pinned : kept
}

/** Order `checkouts` with pinned items first (in pin order), followed by unpinned items in original order. */
export function orderPinnedWorktrees<T extends { path: string }>(checkouts: readonly T[], pinned: readonly string[]): T[] {
  if (pinned.length === 0) return [...checkouts]
  const byPath = new Map(checkouts.map((checkout) => [pathKey(checkout.path), checkout]))
  const pinnedSet = new Set<string>()
  const result: T[] = []
  for (const entry of pinned) {
    const key = pathKey(entry)
    if (pinnedSet.has(key)) continue
    const match = byPath.get(key)
    if (!match) continue
    pinnedSet.add(key)
    result.push(match)
  }
  for (const checkout of checkouts) {
    if (!pinnedSet.has(pathKey(checkout.path))) result.push(checkout)
  }
  return result
}

const key = (repoKey: string): string => `opengit.pinned-worktrees:${pathKey(repoKey)}`

/** Read the repository's pinned worktrees from storage; empty when nothing was kept or storage is unreadable. */
export function loadPinnedWorktrees(repoKey: string): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key(repoKey)) ?? 'null')
    if (!Array.isArray(stored)) return []
    return [...new Set(stored.filter((item): item is string => typeof item === 'string' && item.length > 0).map(pathKey))]
  } catch {
    return []
  }
}

export function savePinnedWorktrees(repoKey: string, pinned: readonly string[]): void {
  try {
    if (pinned.length === 0) localStorage.removeItem(key(repoKey))
    else localStorage.setItem(key(repoKey), JSON.stringify(pinned))
  } catch {
    // Storage that is full or refused costs the choice its persistence, nothing else.
  }
}
