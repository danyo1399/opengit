/**
 * Worktrees pinned to the top of the Agents view, kept per repository in the
 * order they were pinned.
 */
import { pathKey } from '@renderer/util/paths'

/** Whether a worktree checkout or path is pinned. The main checkout is always pinned. */
export const isWorktreePinned = (pinned: readonly string[], worktree: string | { path: string; isMain?: boolean }): boolean => {
  if (typeof worktree !== 'string' && worktree.isMain) return true
  const worktreePath = typeof worktree === 'string' ? worktree : worktree.path
  return pinned.includes(pathKey(worktreePath))
}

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

/** Drop pinned worktrees that no longer exist or are the always-pinned main checkout. Returns the same array when nothing changed. */
export function prunePinnedWorktrees<T extends { path: string; isMain?: boolean }>(pinned: readonly string[], checkouts: readonly T[]): readonly string[] {
  if (pinned.length === 0) return pinned
  const live = new Set(checkouts.filter((checkout) => !checkout.isMain).map((checkout) => pathKey(checkout.path)))
  const kept = pinned.filter((item) => live.has(item))
  return kept.length === pinned.length ? pinned : kept
}

/** Order `checkouts` with the main checkout first, then user-pinned items in pin order, followed by unpinned items in original order. */
export function orderPinnedWorktrees<T extends { path: string; isMain?: boolean }>(checkouts: readonly T[], pinned: readonly string[]): T[] {
  const byPath = new Map(checkouts.map((checkout) => [pathKey(checkout.path), checkout]))
  const placed = new Set<string>()
  const result: T[] = []
  for (const checkout of checkouts) {
    if (!checkout.isMain) continue
    const key = pathKey(checkout.path)
    if (placed.has(key)) continue
    placed.add(key)
    result.push(checkout)
  }
  for (const entry of pinned) {
    const key = pathKey(entry)
    if (placed.has(key)) continue
    const match = byPath.get(key)
    if (!match) continue
    placed.add(key)
    result.push(match)
  }
  for (const checkout of checkouts) {
    if (!placed.has(pathKey(checkout.path))) result.push(checkout)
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
