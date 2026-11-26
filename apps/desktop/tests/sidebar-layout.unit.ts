import { describe, expect, it } from 'vitest'
import {
  computeSectionHeights,
  loadSectionHeights,
  loadSectionOpen,
  MIN_OPEN_BODY_HEIGHT,
  saveSectionHeights,
  saveSectionOpen,
  SECTION_HEADER_HEIGHT,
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
      3 * SECTION_HEADER_HEIGHT + 120,
    )
    expect(shrunk.overflow).toBe(false)
    expect(shrunk.heights.remote).toBe(MIN_OPEN_BODY_HEIGHT)
    expect(shrunk.heights.local).toBe(120 - MIN_OPEN_BODY_HEIGHT)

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
      saveSectionOpen('/repo', { local: true, remote: false })
      expect(loadSectionOpen('/repo')).toEqual({ local: true, remote: false })
      saveSectionOpen('/repo', {})
      expect(loadSectionOpen('/repo')).toEqual({})

      saveSectionHeights('/repo', { local: 180, remote: 140 })
      expect(loadSectionHeights('/repo')).toEqual({ local: 180, remote: 140 })
      store.set('opengit.left-section-heights:/repo', JSON.stringify({ local: 20, remote: 'bad', ok: 100 }))
      expect(loadSectionHeights('/repo')).toEqual({ ok: 100 })
      saveSectionHeights('/repo', {})
      expect(loadSectionHeights('/repo')).toEqual({})
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalStorage })
    }
  })
})
