/** Sticky split-pane height allocator and persistence for the left panel sections. */
import { pathKey } from '@renderer/util/paths'

export const SECTION_HEADER_HEIGHT = 27
export const MIN_OPEN_BODY_HEIGHT = 48

export interface SidebarSectionInput {
  id: string
  open: boolean
  /** Measured natural height of the section's inner items container. */
  contentHeight: number
  /** User-dragged body height preference, if any. */
  preferredHeight?: number
}

export interface SidebarLayoutResult {
  heights: Record<string, number | undefined>
  overflow: boolean
}

function waterFill(capacities: readonly { id: string; cap: number }[], budget: number): Record<string, number> {
  const result: Record<string, number> = {}
  let remaining = Math.max(0, Math.floor(budget))
  let pool = capacities.filter((item) => item.cap > 0)
  for (const item of capacities) {
    if (item.cap <= 0) result[item.id] = 0
  }

  while (pool.length > 0 && remaining > 0) {
    const share = remaining / pool.length
    const satisfied = pool.filter((item) => item.cap <= share)
    if (satisfied.length === 0) break
    for (const item of satisfied) {
      result[item.id] = item.cap
      remaining -= item.cap
    }
    pool = pool.filter((item) => item.cap > share)
  }

  if (pool.length > 0) {
    const base = Math.floor(remaining / pool.length)
    const rem = remaining % pool.length
    pool.forEach((item, index) => {
      result[item.id] = Math.min(item.cap, base + (index < rem ? 1 : 0))
    })
  }
  return result
}

/**
 * Allocate heights across left-panel sections so headers stay sticky in the viewport while
 * overflowing lists scroll independently inside their own bodies.
 */
export function computeSectionHeights(sections: readonly SidebarSectionInput[], containerHeight: number): SidebarLayoutResult {
  const open = sections.filter((section) => section.open)
  if (open.length === 0 || containerHeight <= 0) {
    return { heights: {}, overflow: false }
  }

  const available = Math.max(0, Math.floor(containerHeight) - sections.length * SECTION_HEADER_HEIGHT)
  const measured = open.map((section) => {
    const natural = Math.max(0, Math.ceil(section.contentHeight))
    const min = Math.min(natural, MIN_OPEN_BODY_HEIGHT)
    return { ...section, natural, min }
  })

  const totalNatural = measured.reduce((sum, item) => sum + item.natural, 0)
  if (totalNatural <= available) {
    return { heights: {}, overflow: false }
  }

  const totalMin = measured.reduce((sum, item) => sum + item.min, 0)
  if (totalMin > available) {
    const heights: Record<string, number | undefined> = {}
    for (const item of measured) heights[item.id] = item.min
    return { heights, overflow: true }
  }

  const pinned = measured.filter((item) => item.preferredHeight !== undefined)
  const auto = measured.filter((item) => item.preferredHeight === undefined)
  const allocated = new Map<string, number>()

  for (const item of pinned) {
    const clamped = Math.max(item.min, Math.min(Math.max(item.natural, item.min), Math.round(item.preferredHeight!)))
    allocated.set(item.id, clamped)
  }

  const autoMinTotal = auto.reduce((sum, item) => sum + item.min, 0)
  const maxPinnedBudget = Math.max(0, available - autoMinTotal)
  const pinnedTotal = pinned.reduce((sum, item) => sum + (allocated.get(item.id) ?? 0), 0)

  if (pinnedTotal > maxPinnedBudget) {
    const pinnedMinTotal = pinned.reduce((sum, item) => sum + item.min, 0)
    const targetExcess = Math.max(0, maxPinnedBudget - pinnedMinTotal)
    const excesses = pinned.map((item) => ({
      id: item.id,
      min: item.min,
      excess: Math.max(0, (allocated.get(item.id) ?? item.min) - item.min),
    }))
    const totalExcess = excesses.reduce((sum, item) => sum + item.excess, 0)
    if (totalExcess > 0) {
      let assigned = 0
      const fractions = excesses.map((item) => {
        const exact = (item.excess * targetExcess) / totalExcess
        const floored = Math.floor(exact)
        assigned += floored
        return { ...item, floored, frac: exact - floored }
      })
      let leftover = targetExcess - assigned
      fractions.sort((a, b) => b.frac - a.frac)
      for (const item of fractions) {
        const bump = leftover > 0 && item.excess > item.floored ? 1 : 0
        leftover -= bump
        allocated.set(item.id, item.min + item.floored + bump)
      }
    }
  }

  const finalPinnedTotal = pinned.reduce((sum, item) => sum + (allocated.get(item.id) ?? 0), 0)
  const autoBudget = Math.max(0, available - finalPinnedTotal)
  const extraAutoBudget = Math.max(0, autoBudget - autoMinTotal)
  const autoExtra = waterFill(
    auto.map((item) => ({ id: item.id, cap: Math.max(0, item.natural - item.min) })),
    extraAutoBudget,
  )
  for (const item of auto) {
    allocated.set(item.id, item.min + (autoExtra[item.id] ?? 0))
  }

  const totalAllocated = [...allocated.values()].reduce((sum, value) => sum + value, 0)
  const spare = Math.max(0, available - totalAllocated)
  if (spare > 0) {
    const topUp = waterFill(
      measured.map((item) => ({ id: item.id, cap: Math.max(0, item.natural - (allocated.get(item.id) ?? 0)) })),
      spare,
    )
    for (const item of measured) {
      allocated.set(item.id, (allocated.get(item.id) ?? 0) + (topUp[item.id] ?? 0))
    }
  }

  const heights: Record<string, number | undefined> = {}
  for (const item of measured) heights[item.id] = allocated.get(item.id)
  return { heights, overflow: false }
}

const OPEN_PREFIX = 'opengit.left-sections:'
const HEIGHT_PREFIX = 'opengit.left-section-heights:'
const REMOTES_PREFIX = 'opengit.left-remotes:'
const AGENTS_GROUPS_PREFIX = 'opengit.agents-groups:'

function keyFor(prefix: string, repoKey: string): string {
  return `${prefix}${pathKey(repoKey)}`
}

function parseBooleanRecord(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'boolean') out[k] = v
  }
  return out
}

function parseHeightRecord(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= MIN_OPEN_BODY_HEIGHT) out[k] = Math.round(v)
  }
  return out
}

function loadRecordWithMigration<T extends Record<string, unknown>>(
  prefix: string,
  repoKey: string,
  parse: (raw: unknown) => T,
  legacyPaths?: readonly (string | null | undefined)[],
): T {
  const empty = {} as T
  try {
    const canonicalKey = keyFor(prefix, repoKey)
    const canonicalRaw = localStorage.getItem(canonicalKey)
    if (canonicalRaw !== null) {
      try {
        return parse(JSON.parse(canonicalRaw))
      } catch {
        return empty
      }
    }

    if (legacyPaths && legacyPaths.length > 0) {
      const candidates: string[] = []
      const seen = new Set<string>([canonicalKey])
      for (const legacyPath of legacyPaths) {
        if (!legacyPath) continue
        for (const candidate of [`${prefix}${legacyPath}`, keyFor(prefix, legacyPath)]) {
          if (seen.has(candidate)) continue
          seen.add(candidate)
          candidates.push(candidate)
        }
      }

      let migrated: T | null = null
      for (const candidateKey of candidates) {
        const legacyRaw = localStorage.getItem(candidateKey)
        if (legacyRaw === null) continue
        localStorage.removeItem(candidateKey)
        if (migrated !== null) continue
        try {
          const parsed = parse(JSON.parse(legacyRaw))
          if (Object.keys(parsed).length > 0) migrated = parsed
        } catch {
          // Ignore malformed legacy payload, still remove the stale key.
        }
      }
      if (migrated !== null) {
        localStorage.setItem(canonicalKey, JSON.stringify(migrated))
        return migrated
      }
    }

    return empty
  } catch {
    return empty
  }
}

function saveRecord(prefix: string, repoKey: string, state: Record<string, unknown>): void {
  try {
    const storageKey = keyFor(prefix, repoKey)
    if (Object.keys(state).length === 0) localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, JSON.stringify(state))
  } catch {
    // Storage that is full or refused costs section state persistence, nothing else.
  }
}

export function loadSectionOpen(repoKey: string, legacyPaths?: readonly (string | null | undefined)[]): Record<string, boolean> {
  return loadRecordWithMigration(OPEN_PREFIX, repoKey, parseBooleanRecord, legacyPaths)
}

export function saveSectionOpen(repoKey: string, state: Record<string, boolean>): void {
  saveRecord(OPEN_PREFIX, repoKey, state)
}

export function loadSectionHeights(repoKey: string, legacyPaths?: readonly (string | null | undefined)[]): Record<string, number> {
  return loadRecordWithMigration(HEIGHT_PREFIX, repoKey, parseHeightRecord, legacyPaths)
}

export function saveSectionHeights(repoKey: string, heights: Record<string, number>): void {
  saveRecord(HEIGHT_PREFIX, repoKey, heights)
}

export function loadExpandedRemotes(repoKey: string): Record<string, boolean> {
  return loadRecordWithMigration(REMOTES_PREFIX, repoKey, parseBooleanRecord)
}

export function saveExpandedRemotes(repoKey: string, state: Record<string, boolean>): void {
  saveRecord(REMOTES_PREFIX, repoKey, state)
}

export interface AgentsGroupCollapsed {
  attention: boolean
  running: boolean
  settled: boolean
}

export function loadAgentsGroupCollapsed(repoKey: string): AgentsGroupCollapsed {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(keyFor(AGENTS_GROUPS_PREFIX, repoKey)) ?? 'null')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { attention: false, running: false, settled: false }
    const obj = raw as Record<string, unknown>
    return {
      attention: obj.attention === true,
      running: obj.running === true,
      settled: obj.settled === true,
    }
  } catch {
    return { attention: false, running: false, settled: false }
  }
}

export function saveAgentsGroupCollapsed(repoKey: string, state: AgentsGroupCollapsed): void {
  try {
    const storageKey = keyFor(AGENTS_GROUPS_PREFIX, repoKey)
    if (!state.attention && !state.running && !state.settled) localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, JSON.stringify(state))
  } catch {
    // Storage that is full or refused costs group collapse persistence, nothing else.
  }
}
