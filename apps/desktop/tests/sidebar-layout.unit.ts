import { describe, expect, it } from 'vitest'
import {
  computeSectionHeights,
  loadAgentsGroupCollapsed,
  loadExpandedRemotes,
  MIN_ACTIONS_SECTION_HEIGHT,
  MIN_FILTER_SECTION_HEIGHT,
  MIN_ISSUES_SECTION_HEIGHT,
  MIN_OPEN_BODY_HEIGHT,
  orderSections,
  reorderSectionOrder,
  saveAgentsGroupCollapsed,
  saveExpandedRemotes,
  SECTION_HEADER_HEIGHT,
  toggleHiddenSection,
  visibleSections,
} from '@renderer/util/sidebarLayout'

describe('computeSectionHeights', () => {
  it('leaves heights undefined when all open sections fit inside the sidebar', () => {
    const result = computeSectionHeights(
      [
        { id: 'local', open: true, contentHeight: 80 },
        { id: 'remote', open: true, contentHeight: 120 },
        { id: 'pull requests', open: true, contentHeight: 90 },
        { id: 'stash', open: false, contentHeight: 0 },
        { id: 'tags', open: false, contentHeight: 0 },
      ],
      600,
    )
    expect(result).toEqual({ heights: {}, overflow: false })
  })

  it('gives small sections their natural height and splits leftover space across overflowing sections', () => {
    // 5 sections -> 5 * 27 = 135 header height; container 535 -> 400 available body height.
    const containerHeight = 5 * SECTION_HEADER_HEIGHT + 400
    const result = computeSectionHeights(
      [
        { id: 'local', open: true, contentHeight: 900 },
        { id: 'remote', open: true, contentHeight: 1200 },
        { id: 'pull requests', open: true, contentHeight: 60 },
        { id: 'stash', open: true, contentHeight: 40 },
        { id: 'tags', open: false, contentHeight: 300 },
      ],
      containerHeight,
    )
    expect(result.overflow).toBe(false)
    expect(result.heights['pull requests']).toBe(60)
    expect(result.heights.stash).toBe(40)
    // Remaining 300px split equally between local and remote.
    expect(result.heights.local).toBe(150)
    expect(result.heights.remote).toBe(150)
    expect(result.heights.tags).toBeUndefined()
  })

  it('honors user preferred heights, scales them when cramped, and redistributes spare space', () => {
    const containerHeight = 3 * SECTION_HEADER_HEIGHT + 300
    const honored = computeSectionHeights(
      [
        { id: 'local', open: true, contentHeight: 800, preferredHeight: 200 },
        { id: 'remote', open: true, contentHeight: 800 },
        { id: 'stash', open: false, contentHeight: 0 },
      ],
      containerHeight,
    )
    expect(honored.overflow).toBe(false)
    expect(honored.heights.local).toBe(200)
    expect(honored.heights.remote).toBe(100)

    // When container shrinks so pinned + auto minimum exceeds available, pinned scales down while keeping auto >= min.
    const shrunk = computeSectionHeights(
      [
        { id: 'local', open: true, contentHeight: 800, preferredHeight: 260 },
        { id: 'remote', open: true, contentHeight: 800 },
        { id: 'stash', open: false, contentHeight: 0 },
      ],
      3 * SECTION_HEADER_HEIGHT + 200,
    )
    expect(shrunk.overflow).toBe(false)
    expect(shrunk.heights.remote).toBe(MIN_OPEN_BODY_HEIGHT)
    expect(shrunk.heights.local).toBe(200 - MIN_OPEN_BODY_HEIGHT)

    // When all open sections were pinned but another section collapsed leaving spare space, spare is distributed.
    const redistributed = computeSectionHeights(
      [
        { id: 'local', open: true, contentHeight: 400, preferredHeight: 120 },
        { id: 'remote', open: true, contentHeight: 400, preferredHeight: 120 },
      ],
      2 * SECTION_HEADER_HEIGHT + 300,
    )
    expect(redistributed.overflow).toBe(false)
    expect(redistributed.heights.local).toBe(150)
    expect(redistributed.heights.remote).toBe(150)
  })

  it('enables outer overflow when the container is too small for every open section minimum', () => {
    const result = computeSectionHeights(
      [
        { id: 'local', open: true, contentHeight: 300 },
        { id: 'remote', open: true, contentHeight: 300 },
        { id: 'pull requests', open: true, contentHeight: 300 },
      ],
      3 * SECTION_HEADER_HEIGHT + 80,
    )
    expect(result.overflow).toBe(true)
    expect(result.heights).toEqual({
      local: MIN_OPEN_BODY_HEIGHT,
      remote: MIN_OPEN_BODY_HEIGHT,
      'pull requests': MIN_OPEN_BODY_HEIGHT,
    })
  })

  it('respects per-section minHeight, clamps short sections to natural height, and enforces minHeight on preferredHeight', () => {
    // 5 sections -> 135px headers; 560px container -> 425px available body height.
    // Total mins: 80 (local) + 116 (pull-requests) + 148 (issues) + 52 (short actions) = 396 <= 425.
    const cramped = computeSectionHeights(
      [
        { id: 'local', open: true, contentHeight: 500, minHeight: MIN_OPEN_BODY_HEIGHT, preferredHeight: 40 },
        { id: 'pull-requests', open: true, contentHeight: 500, minHeight: MIN_FILTER_SECTION_HEIGHT },
        { id: 'issues', open: true, contentHeight: 500, minHeight: MIN_ISSUES_SECTION_HEIGHT },
        { id: 'actions', open: true, contentHeight: 52, minHeight: MIN_ACTIONS_SECTION_HEIGHT },
        { id: 'tags', open: false, contentHeight: 0 },
      ],
      5 * SECTION_HEADER_HEIGHT + 425,
    )
    expect(cramped.overflow).toBe(false)
    // Pinned preferredHeight (40) is clamped up to local's minHeight (80).
    expect(cramped.heights.local).toBe(MIN_OPEN_BODY_HEIGHT)
    // Short section only claims its natural height (52), never inflating to minHeight (132).
    expect(cramped.heights.actions).toBe(52)
    // Remaining 425 - 80 - 52 = 293 goes to pull-requests (min 116) and issues (min 148), leaving >= each section's minHeight.
    expect(cramped.heights['pull-requests']).toBeGreaterThanOrEqual(MIN_FILTER_SECTION_HEIGHT)
    expect(cramped.heights.issues).toBeGreaterThanOrEqual(MIN_ISSUES_SECTION_HEIGHT)
    expect(cramped.heights['pull-requests']! + cramped.heights.issues!).toBe(293)

    // Overflow fallback with heterogeneous per-section minimums + natural clamping.
    const overflowed = computeSectionHeights(
      [
        { id: 'local', open: true, contentHeight: 300, minHeight: MIN_OPEN_BODY_HEIGHT },
        { id: 'pull-requests', open: true, contentHeight: 300, minHeight: MIN_FILTER_SECTION_HEIGHT },
        { id: 'issues', open: true, contentHeight: 300, minHeight: MIN_ISSUES_SECTION_HEIGHT },
        { id: 'actions', open: true, contentHeight: 60, minHeight: MIN_ACTIONS_SECTION_HEIGHT },
      ],
      4 * SECTION_HEADER_HEIGHT + 250,
    )
    expect(overflowed.overflow).toBe(true)
    expect(overflowed.heights).toEqual({
      local: MIN_OPEN_BODY_HEIGHT,
      'pull-requests': MIN_FILTER_SECTION_HEIGHT,
      issues: MIN_ISSUES_SECTION_HEIGHT,
      actions: 60,
    })
  })
})

describe('sidebar section persistence', () => {
  it('round-trips section open states and preferred heights safely', () => {
    const store = new Map<string, string>()
    const originalStorage = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v)
        },
        removeItem: (k: string) => {
          store.delete(k)
        },
      },
    })
    try {
      // Remote-group expanded/collapsed state round-trips, filters bad values, and deletes when empty.
      saveExpandedRemotes('/repo/.git/', { origin: false, upstream: true })
      expect(loadExpandedRemotes('/repo/.git')).toEqual({ origin: false, upstream: true })
      store.set('opengit.left-remotes:/repo/.git', JSON.stringify({ origin: false, bad: 'yes' }))
      expect(loadExpandedRemotes('/repo/.git')).toEqual({ origin: false })
      store.set('opengit.left-remotes:/repo/.git', '{bad')
      expect(loadExpandedRemotes('/repo/.git')).toEqual({})
      saveExpandedRemotes('/repo/.git', {})
      expect(store.has('opengit.left-remotes:/repo/.git')).toBe(false)

      // Agents-panel group collapsed state defaults, round-trips, deletes when all false, and handles malformed data.
      expect(loadAgentsGroupCollapsed('/repo/.git')).toEqual({ attention: false, running: false, settled: false })
      saveAgentsGroupCollapsed('/repo/.git/', { attention: false, running: true, settled: true })
      expect(loadAgentsGroupCollapsed('/repo/.git')).toEqual({ attention: false, running: true, settled: true })
      saveAgentsGroupCollapsed('/repo/.git', { attention: false, running: false, settled: false })
      expect(store.has('opengit.agents-groups:/repo/.git')).toBe(false)
      store.set('opengit.agents-groups:/repo/.git', '{bad')
      expect(loadAgentsGroupCollapsed('/repo/.git')).toEqual({ attention: false, running: false, settled: false })
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalStorage })
    }
  })
})

describe('left panel section customization helpers', () => {
  const sample = [{ id: 'local' }, { id: 'remote' }, { id: 'stash' }, { id: 'tags' }, { id: 'worktrees' }]

  it('orders sections by savedOrder while skipping unknown ids and appending new sections', () => {
    expect(orderSections(sample, []).map((s) => s.id)).toEqual(['local', 'remote', 'stash', 'tags', 'worktrees'])
    expect(orderSections(sample, ['worktrees', 'unknown', 'tags', 'worktrees', 'local']).map((s) => s.id)).toEqual([
      'worktrees',
      'tags',
      'local',
      'remote',
      'stash',
    ])
  })

  it('filters hidden sections while keeping at least one section visible', () => {
    expect(visibleSections(sample, ['stash', 'tags']).map((s) => s.id)).toEqual(['local', 'remote', 'worktrees'])
    // Hiding every section falls back to 'local' (or first section when 'local' is absent).
    expect(visibleSections(sample, ['local', 'remote', 'stash', 'tags', 'worktrees']).map((s) => s.id)).toEqual(['local'])
    expect(visibleSections([{ id: 'remote' }, { id: 'tags' }], ['remote', 'tags']).map((s) => s.id)).toEqual(['remote'])
  })

  it('toggles visibility and refuses to hide the last remaining visible section', () => {
    expect(toggleHiddenSection([], 'tags', ['local', 'remote', 'tags'])).toEqual(['tags'])
    expect(toggleHiddenSection(['tags'], 'tags', ['local', 'remote'])).toEqual([])
    expect(toggleHiddenSection(['remote', 'tags'], 'local', ['local'])).toEqual(['remote', 'tags'])
  })

  it('reorders sections while preserving absent section positions and ignoring visual no-ops', () => {
    // Move worktrees before remote.
    expect(
      reorderSectionOrder(
        [],
        ['local', 'remote', 'stash', 'tags', 'worktrees'],
        ['local', 'remote', 'stash', 'tags', 'worktrees'],
        'worktrees',
        'remote',
        'before',
      ),
    ).toEqual(['local', 'worktrees', 'remote', 'stash', 'tags'])

    // Preserves saved positions of repo-conditional sections absent in the current repo (e.g. 'issues').
    expect(
      reorderSectionOrder(
        ['local', 'issues', 'remote', 'tags'],
        ['local', 'remote', 'tags', 'worktrees'],
        ['local', 'remote', 'tags', 'worktrees'],
        'worktrees',
        'remote',
        'before',
      ),
    ).toEqual(['local', 'issues', 'worktrees', 'remote', 'tags'])

    // Returns null for self-drops or visual no-ops (even across hidden sections).
    expect(reorderSectionOrder([], ['local', 'remote', 'tags'], ['local', 'remote', 'tags'], 'local', 'local', 'before')).toBeNull()
    expect(reorderSectionOrder([], ['local', 'remote', 'tags'], ['local', 'remote', 'tags'], 'local', 'remote', 'before')).toBeNull()
    expect(reorderSectionOrder([], ['local', 'remote', 'tags'], ['local', 'remote', 'tags'], 'remote', 'local', 'after')).toBeNull()
    expect(
      reorderSectionOrder(
        ['local', 'hidden-sec', 'remote', 'tags'],
        ['local', 'hidden-sec', 'remote', 'tags'],
        ['local', 'remote', 'tags'],
        'local',
        'remote',
        'before',
      ),
    ).toBeNull()
  })
})
