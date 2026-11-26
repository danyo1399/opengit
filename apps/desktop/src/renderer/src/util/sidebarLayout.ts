/** Sticky split-pane height allocator and persistence for the left panel sections. */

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

const openKey = (repoPath: string): string => `opengit.left-sections:${repoPath}`
const heightKey = (repoPath: string): string => `opengit.left-section-heights:${repoPath}`

export function loadSectionOpen(repoPath: string): Record<string, boolean> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(openKey(repoPath)) ?? 'null')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'boolean') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function saveSectionOpen(repoPath: string, state: Record<string, boolean>): void {
  try {
    if (Object.keys(state).length === 0) localStorage.removeItem(openKey(repoPath))
    else localStorage.setItem(openKey(repoPath), JSON.stringify(state))
  } catch {
    // Storage that is full or refused costs section state persistence, nothing else.
  }
}

export function loadSectionHeights(repoPath: string): Record<string, number> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(heightKey(repoPath)) ?? 'null')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= MIN_OPEN_BODY_HEIGHT) out[k] = Math.round(v)
    }
    return out
  } catch {
    return {}
  }
}

export function saveSectionHeights(repoPath: string, heights: Record<string, number>): void {
  try {
    if (Object.keys(heights).length === 0) localStorage.removeItem(heightKey(repoPath))
    else localStorage.setItem(heightKey(repoPath), JSON.stringify(heights))
  } catch {
    // Storage that is full or refused costs height persistence, nothing else.
  }
}
