import { describe, expect, it } from 'vitest'
import type { DiffLine, FileDiff } from '@opengit/core'
import {
  buildModel,
  changeBlocks,
  changeMarkers,
  coalesceMarkers,
  MIN_MARKER_HEIGHT,
  nearestChangeAt,
  NO_RANGE,
  scrollTopForChange,
  spacerHeights,
  stepChangeIndex,
} from '../src/renderer/src/components/diff/diffModel'

const line = (type: DiffLine['type'], text: string, oldLineNumber: number | null, newLineNumber: number | null): DiffLine => ({
  type,
  text,
  oldLineNumber,
  newLineNumber,
  noNewline: false,
})

function makeFile(hunks: FileDiff['hunks']): FileDiff {
  const all = hunks.flatMap((h) => h.lines)
  return {
    path: 'sample.ts',
    oldPath: 'sample.ts',
    status: 'modified',
    binary: false,
    additions: all.filter((l) => l.type === 'insert').length,
    deletions: all.filter((l) => l.type === 'delete').length,
    isImage: false,
    truncated: false,
    hunks,
  }
}

describe('diff change blocks and overview markers', () => {
  const sample = makeFile([
    {
      oldStart: 1,
      oldLines: 5,
      newStart: 1,
      newLines: 6,
      lines: [
        line('context', 'c1', 1, 1),
        line('delete', 'old1', 2, null),
        line('insert', 'new1', null, 2),
        line('insert', 'new2', null, 3),
        line('context', 'c2', 3, 4),
        line('insert', 'added', null, 5),
        line('context', 'c3', 4, 6),
      ],
    },
    {
      oldStart: 40,
      oldLines: 2,
      newStart: 42,
      newLines: 1,
      lines: [line('context', 'late', 40, 42), line('delete', 'gone', 41, null)],
    },
  ])

  it('groups contiguous changed rows into change blocks in both split and inline layouts', () => {
    const splitBlocks = changeBlocks(buildModel(sample, 'split'))
    expect(splitBlocks).toEqual([
      { firstItem: 2, lastItem: 3, top: 44, bottom: 84, hasDelete: true, hasInsert: true },
      { firstItem: 5, lastItem: 5, top: 104, bottom: 124, hasDelete: false, hasInsert: true },
      { firstItem: 9, lastItem: 9, top: 188, bottom: 208, hasDelete: true, hasInsert: false },
    ])

    const inlineBlocks = changeBlocks(buildModel(sample, 'inline'))
    expect(inlineBlocks).toEqual([
      { firstItem: 2, lastItem: 4, top: 44, bottom: 104, hasDelete: true, hasInsert: true },
      { firstItem: 6, lastItem: 6, top: 124, bottom: 144, hasDelete: false, hasInsert: true },
      { firstItem: 10, lastItem: 10, top: 208, bottom: 228, hasDelete: true, hasInsert: false },
    ])
  })

  it('tracks deletion and insertion markers independently per lane', () => {
    // In split layout, the modified row has both delete and insert at y=44..64, plus extra insert at y=64..84.
    expect(changeMarkers(buildModel(sample, 'split'))).toEqual([
      { kind: 'delete', top: 44, bottom: 64 },
      { kind: 'insert', top: 44, bottom: 84 },
      { kind: 'insert', top: 104, bottom: 124 },
      { kind: 'delete', top: 188, bottom: 208 },
    ])

    // In inline layout, the deletion is at y=44..64 and its replacement insertions follow at y=64..104.
    expect(changeMarkers(buildModel(sample, 'inline'))).toEqual([
      { kind: 'delete', top: 44, bottom: 64 },
      { kind: 'insert', top: 64, bottom: 104 },
      { kind: 'insert', top: 124, bottom: 144 },
      { kind: 'delete', top: 208, bottom: 228 },
    ])
  })

  it('skips unchanged inter-hunk sections in whole-file context mode', () => {
    const lines: DiffLine[] = []
    for (let i = 1; i <= 40; i++) {
      if (i === 5) {
        lines.push(line('delete', 'old5', 5, null), line('insert', 'new5', null, 5))
      } else if (i === 35) {
        lines.push(line('insert', 'extra35', null, 35))
      } else {
        lines.push(line('context', `line ${i}`, i, i))
      }
    }
    const whole = makeFile([{ oldStart: 1, oldLines: 39, newStart: 1, newLines: 40, lines }])
    const model = buildModel(whole, 'inline', { wholeFileContext: 3, wholeFileBars: true })
    const blocks = changeBlocks(model)
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toMatchObject({ hasDelete: true, hasInsert: true })
    expect(blocks[1]).toMatchObject({ hasDelete: false, hasInsert: true })
    expect(blocks[1].top).toBeGreaterThan(blocks[0].bottom + 400)
  })

  it('scales markers 1:1 for short files and proportionally with coalescing for long files', () => {
    // Short file: totalHeight (200) <= trackHeight (600) -> markers line up with document coordinates.
    expect(
      coalesceMarkers(
        [
          { kind: 'delete', top: 40, bottom: 60 },
          { kind: 'insert', top: 60, bottom: 100 },
        ],
        200,
        600,
      ),
    ).toEqual([
      { kind: 'delete', top: 40, height: 20 },
      { kind: 'insert', top: 60, height: 40 },
    ])

    // Long file with tiny 1-line change: clamped to MIN_MARKER_HEIGHT and inside track bounds.
    const longSingle = coalesceMarkers([{ kind: 'insert', top: 9980, bottom: 10000 }], 10000, 500)
    expect(longSingle).toEqual([{ kind: 'insert', top: 500 - MIN_MARKER_HEIGHT, height: MIN_MARKER_HEIGHT }])

    // Dense 1,500-hunk file merges adjacent bands per lane so DOM count stays tiny.
    const dense = Array.from({ length: 1500 }, (_, i) => [
      { kind: 'delete' as const, top: i * 200, bottom: i * 200 + 20 },
      { kind: 'insert' as const, top: i * 200, bottom: i * 200 + 20 },
    ]).flat()
    const merged = coalesceMarkers(dense, 300_000, 600)
    expect(merged).toHaveLength(2)
    expect(merged[0]).toEqual({ kind: 'delete', top: 0, height: 600 })
    expect(merged[1]).toEqual({ kind: 'insert', top: 0, height: 600 })
  })

  it('steps through changes from viewport position or active index with wrap-around', () => {
    const blocks = [
      { firstItem: 1, lastItem: 2, top: 400, bottom: 440, hasDelete: true, hasInsert: true },
      { firstItem: 10, lastItem: 11, top: 1200, bottom: 1240, hasDelete: false, hasInsert: true },
      { firstItem: 20, lastItem: 21, top: 2400, bottom: 2440, hasDelete: true, hasInsert: false },
    ]
    const viewport = 600
    const maxScroll = 2200

    // From top before any step: Next lands on first off-screen change (0), Previous wraps to last (2).
    expect(stepChangeIndex(blocks, null, 'next', 0, viewport, maxScroll)).toBe(0)
    expect(stepChangeIndex(blocks, null, 'previous', 0, viewport, maxScroll)).toBe(2)

    // Stepping cyclically from an active index advances and wraps at both ends.
    expect(stepChangeIndex(blocks, 0, 'next', 304, viewport, maxScroll)).toBe(1)
    expect(stepChangeIndex(blocks, 2, 'next', 2200, viewport, maxScroll)).toBe(0)
    expect(stepChangeIndex(blocks, 0, 'previous', 304, viewport, maxScroll)).toBe(2)

    // After manual scroll to middle of file (scrollTop=1000): Next goes to 1 (1200), Previous goes to 0 (400).
    expect(stepChangeIndex(blocks, null, 'next', 1000, viewport, maxScroll)).toBe(1)
    expect(stepChangeIndex(blocks, null, 'previous', 1000, viewport, maxScroll)).toBe(0)

    // When first change is already at the top (e.g. hunk view at y=84), Next skips straight to second change.
    const hunkBlocks = [
      { firstItem: 4, lastItem: 5, top: 84, bottom: 124, hasDelete: true, hasInsert: true },
      { firstItem: 15, lastItem: 16, top: 340, bottom: 380, hasDelete: false, hasInsert: true },
    ]
    expect(stepChangeIndex(hunkBlocks, null, 'next', 0, viewport, 500)).toBe(1)
    expect(stepChangeIndex(hunkBlocks, null, 'previous', 0, viewport, 500)).toBe(1)

    // Scroll targets leave a top margin and clamp cleanly to [0, maxScroll].
    expect(scrollTopForChange(blocks[0], viewport, maxScroll)).toBe(304)
    expect(scrollTopForChange(blocks[2], viewport, maxScroll)).toBe(2200)
    expect(scrollTopForChange(hunkBlocks[0], viewport, 500)).toBe(0)

    // Empty diff returns -1.
    expect(stepChangeIndex([], null, 'next', 0, viewport, 0)).toBe(-1)
  })

  it('finds the nearest change block clicked on the overview rail within tolerance', () => {
    const blocks = [
      { firstItem: 1, lastItem: 2, top: 200, bottom: 260, hasDelete: true, hasInsert: false },
      { firstItem: 20, lastItem: 22, top: 1800, bottom: 1860, hasDelete: false, hasInsert: true },
    ]
    // totalHeight=2000, trackHeight=400 -> scale=0.2 -> block 0 at y=40..52, block 1 at y=360..372.
    expect(nearestChangeAt(blocks, 45, 2000, 400)).toBe(0)
    expect(nearestChangeAt(blocks, 356, 2000, 400)).toBe(1)
    expect(nearestChangeAt(blocks, 200, 2000, 400)).toBe(-1)
  })

  it('keeps spacer heights consistent with model.height across all window positions', () => {
    const model = buildModel(sample, 'split')
    const last = model.tops.length - 1

    expect(spacerHeights({ hunks: [], tops: new Uint32Array(0), height: 0, columns: { digits: 1, old: 0, new: 0 } }, NO_RANGE)).toEqual({
      top: 0,
      bottom: 0,
    })
    expect(spacerHeights(model, NO_RANGE)).toEqual({ top: 0, bottom: model.height })
    expect(spacerHeights(model, { first: 0, last: 3 })).toEqual({ top: 0, bottom: model.height - model.tops[4] })
    expect(spacerHeights(model, { first: 2, last: 5 })).toEqual({ top: model.tops[2], bottom: model.height - model.tops[6] })
    expect(spacerHeights(model, { first: 4, last })).toEqual({ top: model.tops[4], bottom: 0 })
    expect(spacerHeights(model, { first: 0, last })).toEqual({ top: 0, bottom: 0 })
    expect(spacerHeights(model, { first: 500, last: 600 })).toEqual({ top: model.tops[last], bottom: 0 })
  })
})
