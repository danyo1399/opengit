/**
 * Shared types and pure normalization/lookup helpers for profile-scoped
 * repository pinned refs and pinned worktrees.
 *
 * Pure module free of Node, Electron, and DOM APIs.
 */

/** Profile-scoped pinned metadata keyed by normalized repository common dir. */
export interface RepoPinsStoreData {
  /** Ordered full ref names (e.g. `refs/heads/main`, `refs/remotes/origin/develop`) per repo key. */
  refs: Record<string, string[]>
  /** Ordered normalized worktree paths per repo key. */
  worktrees: Record<string, string[]>
}

/** Broadcast payload emitted whenever main-process repository pins change. */
export interface RepoPinsChangedPayload {
  kind: 'refs' | 'worktrees' | 'all'
  /** Normalized repository key when a single repository changed. */
  repoKey?: string
  /** Full current profile snapshot of pinned refs and worktrees. */
  pins: RepoPinsStoreData
}

export const EMPTY_REPO_PINS: RepoPinsStoreData = {
  refs: {},
  worktrees: {},
}

/** Canonical string key for a repository commonDir or worktree path. */
export function normalizeRepoPinKey(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  return trimmed.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
}

/** Normalize an ordered list of pinned full ref names (non-empty strings, order-preserving, deduplicated). */
export function normalizePinnedRefsList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const value = item.trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

/** Normalize an ordered list of pinned worktree paths (normalized keys, order-preserving, deduplicated). */
export function normalizePinnedWorktreesList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const normalized = normalizeRepoPinKey(item)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

function normalizeRecord(
  raw: unknown,
  normalizeList: (value: unknown) => string[],
): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, string[]> = {}
  for (const [rawKey, rawList] of Object.entries(raw as Record<string, unknown>)) {
    const key = normalizeRepoPinKey(rawKey)
    if (!key) continue
    const items = normalizeList(rawList)
    if (items.length === 0) continue
    const existing = result[key]
    if (!existing) {
      result[key] = items
    } else {
      const seen = new Set(existing)
      for (const item of items) {
        if (!seen.has(item)) {
          seen.add(item)
          existing.push(item)
        }
      }
    }
  }
  return result
}

/** Normalize persisted profile-scoped pinned refs and worktrees, dropping empty/invalid entries. */
export function normalizeRepoPinsData(raw: unknown): RepoPinsStoreData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { refs: {}, worktrees: {} }
  }
  const obj = raw as Record<string, unknown>
  return {
    refs: normalizeRecord(obj.refs, normalizePinnedRefsList),
    worktrees: normalizeRecord(obj.worktrees, normalizePinnedWorktreesList),
  }
}

/**
 * Merge `incoming` pins (e.g. from one-time renderer `localStorage` migration) into `existing`
 * main-store pins, preserving existing order first and appending unseen entries without duplicates.
 */
export function mergeRepoPinsData(
  existing: RepoPinsStoreData,
  incoming: Partial<RepoPinsStoreData>,
): RepoPinsStoreData {
  const base = normalizeRepoPinsData(existing)
  const patch = normalizeRepoPinsData(incoming)

  const mergeMap = (
    target: Record<string, string[]>,
    addition: Record<string, string[]>,
  ): Record<string, string[]> => {
    const next: Record<string, string[]> = {}
    for (const [key, list] of Object.entries(target)) {
      next[key] = [...list]
    }
    for (const [key, list] of Object.entries(addition)) {
      if (list.length === 0) continue
      const current = next[key]
      if (!current) {
        next[key] = [...list]
        continue
      }
      const seen = new Set(current)
      for (const item of list) {
        if (!seen.has(item)) {
          seen.add(item)
          current.push(item)
        }
      }
    }
    return next
  }

  return {
    refs: mergeMap(base.refs, patch.refs),
    worktrees: mergeMap(base.worktrees, patch.worktrees),
  }
}

/** Return true when two `RepoPinsStoreData` snapshots have identical keys and ordered lists. */
export function repoPinsEqual(a: RepoPinsStoreData, b: RepoPinsStoreData): boolean {
  const sameMap = (left: Record<string, string[]>, right: Record<string, string[]>): boolean => {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    for (const key of leftKeys) {
      const l = left[key]
      const r = right[key]
      if (!r || l.length !== r.length) return false
      for (let i = 0; i < l.length; i++) {
        if (l[i] !== r[i]) return false
      }
    }
    return true
  }
  return sameMap(a.refs, b.refs) && sameMap(a.worktrees, b.worktrees)
}

export interface RepoPinLookup {
  repoPath: string
  commonDir?: string | null
  commonDirs?: Readonly<Record<string, string>>
}

function candidateKeys(lookup: RepoPinLookup): string[] {
  const keys: string[] = []
  const seen = new Set<string>()
  const push = (raw: string | null | undefined) => {
    if (!raw) return
    const normalized = normalizeRepoPinKey(raw)
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    keys.push(normalized)
  }

  push(lookup.commonDir)
  const normalizedPath = normalizeRepoPinKey(lookup.repoPath)
  if (normalizedPath) {
    push(lookup.commonDirs?.[normalizedPath])
    const dotGit = normalizedPath === '/' ? '/.git' : `${normalizedPath}/.git`
    push(dotGit)
    push(normalizedPath)
  }
  return keys
}

/** Read ordered pinned full ref names for a repository using the commonDir -> .git -> path fallback chain. */
export function findPinnedRefsForRepo(
  pins: Pick<RepoPinsStoreData, 'refs'> | undefined | null,
  lookup: RepoPinLookup,
): string[] {
  if (!pins?.refs) return []
  for (const key of candidateKeys(lookup)) {
    const list = pins.refs[key]
    if (list && list.length > 0) return [...list]
  }
  return []
}

/** Read ordered pinned worktree paths for a repository using the commonDir -> .git -> path fallback chain. */
export function findPinnedWorktreesForRepo(
  pins: Pick<RepoPinsStoreData, 'worktrees'> | undefined | null,
  lookup: RepoPinLookup,
): string[] {
  if (!pins?.worktrees) return []
  for (const key of candidateKeys(lookup)) {
    const list = pins.worktrees[key]
    if (list && list.length > 0) return [...list]
  }
  return []
}

/** Convert a full Git ref name (e.g. `refs/heads/main`, `refs/remotes/origin/main`) to a readable short label. */
export function pinnedRefShortLabel(fullRef: string): string {
  if (fullRef.startsWith('refs/heads/')) return fullRef.slice('refs/heads/'.length)
  if (fullRef.startsWith('refs/remotes/')) return fullRef.slice('refs/remotes/'.length)
  if (fullRef.startsWith('refs/tags/')) return fullRef.slice('refs/tags/'.length)
  return fullRef
}
