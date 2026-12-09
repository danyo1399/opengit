/** Sticky split-pane height allocator and persistence for the left panel sections. */
import { MIN_LEFT_PANEL_SECTION_HEIGHT } from '@shared/settings'
import { pathKey } from '@renderer/util/paths'

export const SECTION_HEADER_HEIGHT = 27
export const MIN_OPEN_BODY_HEIGHT = MIN_LEFT_PANEL_SECTION_HEIGHT
export const MIN_FILTER_SECTION_HEIGHT = 116
export const MIN_ISSUES_SECTION_HEIGHT = 148
export const MIN_ACTIONS_SECTION_HEIGHT = 132

export interface SidebarSectionInput {
  id: string
  open: boolean
  /** Measured natural height of the section's inner items container. */
  contentHeight: number
  /** Per-section minimum body height (defaults to `MIN_OPEN_BODY_HEIGHT`). */
  minHeight?: number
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
    const sectionMin = Math.max(0, Math.round(section.minHeight ?? MIN_OPEN_BODY_HEIGHT))
    const min = Math.min(natural, sectionMin)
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

function loadBooleanRecord(prefix: string, repoKey: string): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(keyFor(prefix, repoKey))
    if (raw === null) return {}
    return parseBooleanRecord(JSON.parse(raw))
  } catch {
    return {}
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

export function loadExpandedRemotes(repoKey: string): Record<string, boolean> {
  return loadBooleanRecord(REMOTES_PREFIX, repoKey)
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

/** Order `sections` according to `savedOrder`, appending any new or unlisted sections in their original order. */
export function orderSections<T extends { id: string }>(sections: readonly T[], savedOrder: readonly string[]): T[] {
  if (savedOrder.length === 0) return [...sections]
  const byId = new Map<string, T>()
  for (const section of sections) byId.set(section.id, section)
  const seen = new Set<string>()
  const ordered: T[] = []
  for (const id of savedOrder) {
    if (seen.has(id)) continue
    const section = byId.get(id)
    if (!section) continue
    seen.add(id)
    ordered.push(section)
  }
  for (const section of sections) {
    if (!seen.has(section.id)) ordered.push(section)
  }
  return ordered
}

/** Filter out `hiddenSections` while guaranteeing at least one section remains visible when `orderedSections` is non-empty. */
export function visibleSections<T extends { id: string }>(orderedSections: readonly T[], hiddenSections: readonly string[]): T[] {
  if (hiddenSections.length === 0) return [...orderedSections]
  const hidden = new Set(hiddenSections)
  const visible = orderedSections.filter((section) => !hidden.has(section.id))
  if (visible.length === 0 && orderedSections.length > 0) {
    return [orderedSections.find((section) => section.id === 'local') ?? orderedSections[0]]
  }
  return visible
}

/** Toggle `id` in `hiddenSections`, refusing to hide the last visible section. */
export function toggleHiddenSection(hiddenSections: readonly string[], id: string, visibleIds: readonly string[]): string[] {
  if (hiddenSections.includes(id)) {
    return hiddenSections.filter((item) => item !== id)
  }
  if (visibleIds.length <= 1 && visibleIds.includes(id)) {
    return [...hiddenSections]
  }
  return [...hiddenSections, id]
}

/**
 * Move `fromId` before or after `toId` within the saved section ordering while preserving
 * positions of sections absent in the current repository. Returns `null` when the move is
 * invalid or a visual no-op.
 */
export function reorderSectionOrder(
  savedOrder: readonly string[],
  allOrderedIds: readonly string[],
  visibleIds: readonly string[],
  fromId: string,
  toId: string,
  position: 'before' | 'after',
): string[] | null {
  if (fromId === toId) return null
  const seen = new Set<string>()
  const base: string[] = []
  for (const id of savedOrder) {
    if (!seen.has(id)) {
      seen.add(id)
      base.push(id)
    }
  }
  for (const id of allOrderedIds) {
    if (!seen.has(id)) {
      seen.add(id)
      base.push(id)
    }
  }
  if (!base.includes(fromId) || !base.includes(toId)) return null

  const withoutFrom = base.filter((id) => id !== fromId)
  const targetIndex = withoutFrom.indexOf(toId)
  const insertAt = position === 'before' ? targetIndex : targetIndex + 1
  const next = [...withoutFrom.slice(0, insertAt), fromId, ...withoutFrom.slice(insertAt)]

  const nextIndex = new Map<string, number>()
  next.forEach((id, idx) => nextIndex.set(id, idx))
  const afterVisible = [...visibleIds].sort((a, b) => (nextIndex.get(a) ?? 0) - (nextIndex.get(b) ?? 0))
  if (afterVisible.every((id, idx) => id === visibleIds[idx])) return null

  return next
}
