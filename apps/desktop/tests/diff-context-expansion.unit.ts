import { describe, expect, it } from 'vitest'
import type { DiffLine, FileDiff, Hunk } from '@opengit/core'
import { hoveredLineAt, selectionToLineSelections } from '../src/renderer/src/components/diff/diffActions'
import {
  applyGapExpansion,
  buildModel,
  changeBlocks,
  changeMarkers,
  computeGaps,
  EXPAND_STEP,
  splitContextLines,
  type GapExpansion,
} from '../src/renderer/src/components/diff/diffModel'

const line = (type: DiffLine['type'], text: string, oldLineNumber: number | null, newLineNumber: number | null): DiffLine => ({
  type,
  text,
  oldLineNumber,
  newLineNumber,
  noNewline: false,
})

function makeFile(hunks: FileDiff['hunks'], overrides: Partial<FileDiff> = {}): FileDiff {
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
    ...overrides,
  }
}

function makeHunk(
  oldStart: number,
  newStart: number,
  entries: readonly { type: DiffLine['type']; text: string }[],
): Hunk {
  let oldNum = oldStart
  let newNum = newStart
  let oldLines = 0
  let newLines = 0
  const lines: DiffLine[] = entries.map((entry) => {
    if (entry.type === 'context') {
      oldLines++
      newLines++
      return line('context', entry.text, oldNum++, newNum++)
    }
    if (entry.type === 'delete') {
      oldLines++
      return line('delete', entry.text, oldNum++, null)
    }
    newLines++
    return line('insert', entry.text, null, newNum++)
  })
  return { oldStart, oldLines, newStart, newLines, lines }
}

describe('splitContextLines', () => {
  it('handles empty, single-line, trailing newline, missing trailing newline, and CRLF content', () => {
    expect(splitContextLines('')).toEqual({ lines: [], noNewlineAtEnd: false })
    expect(splitContextLines('one\n')).toEqual({ lines: ['one'], noNewlineAtEnd: false })
    expect(splitContextLines('one')).toEqual({ lines: ['one'], noNewlineAtEnd: true })
    expect(splitContextLines('a\nb\n')).toEqual({ lines: ['a', 'b'], noNewlineAtEnd: false })
    expect(splitContextLines('a\nb')).toEqual({ lines: ['a', 'b'], noNewlineAtEnd: true })
    expect(splitContextLines('a\r\nb\r\n')).toEqual({ lines: ['a\r', 'b\r'], noNewlineAtEnd: false })
  })
})

describe('computeGaps', () => {
  it('computes top, middle, and bottom gaps across shifted line numbers', () => {
    // 100-line old file; hunk 0 replaces 1 line with 3 (+2 net shift) at line 25 (ctx 22..28),
    // hunk 1 modifies line 80 (old ctx 77..83 -> new 79..85).
    const hunk0 = makeHunk(22, 22, [
      { type: 'context', text: 'l22' },
      { type: 'context', text: 'l23' },
      { type: 'context', text: 'l24' },
      { type: 'delete', text: 'l25' },
      { type: 'insert', text: 'l25a' },
      { type: 'insert', text: 'l25b' },
      { type: 'insert', text: 'l25c' },
      { type: 'context', text: 'l26' },
      { type: 'context', text: 'l27' },
      { type: 'context', text: 'l28' },
    ])
    const hunk1 = makeHunk(77, 79, [
      { type: 'context', text: 'l77' },
      { type: 'context', text: 'l78' },
      { type: 'context', text: 'l79' },
      { type: 'delete', text: 'l80' },
      { type: 'insert', text: 'l80!' },
      { type: 'context', text: 'l81' },
      { type: 'context', text: 'l82' },
      { type: 'context', text: 'l83' },
    ])

    expect(computeGaps([hunk0, hunk1], 100)).toEqual([
      { gap: 0, oldStart: 1, oldEnd: 21, newStart: 1, newEnd: 21, count: 21, canDown: false, canUp: true },
      { gap: 1, oldStart: 29, oldEnd: 76, newStart: 31, newEnd: 78, count: 48, canDown: true, canUp: true },
      { gap: 2, oldStart: 84, oldEnd: 100, newStart: 86, newEnd: 102, count: 17, canDown: true, canUp: false },
    ])
  })

  it('handles -U0 pure insert and pure delete hunks and hunks touching file boundaries', () => {
    // Pure insert after old line 5 (oldStart: 5, oldLines: 0, newStart: 6, newLines: 1)
    // Pure delete at old line 15 (oldStart: 15, oldLines: 1, newStart: 15, newLines: 0)
    const insertHunk: Hunk = {
      oldStart: 5,
      oldLines: 0,
      newStart: 6,
      newLines: 1,
      lines: [line('insert', 'added', null, 6)],
    }
    const deleteHunk: Hunk = {
      oldStart: 15,
      oldLines: 1,
      newStart: 15,
      newLines: 0,
      lines: [line('delete', 'removed', 15, null)],
    }

    expect(computeGaps([insertHunk, deleteHunk], 20)).toEqual([
      { gap: 0, oldStart: 1, oldEnd: 5, newStart: 1, newEnd: 5, count: 5, canDown: false, canUp: true },
      { gap: 1, oldStart: 6, oldEnd: 14, newStart: 7, newEnd: 15, count: 9, canDown: true, canUp: true },
      { gap: 2, oldStart: 16, oldEnd: 20, newStart: 16, newEnd: 20, count: 5, canDown: true, canUp: false },
    ])

    // Hunks touching line 1 and the last line leave 0-count gaps.
    const startHunk = makeHunk(1, 1, [
      { type: 'delete', text: 'l1' },
      { type: 'insert', text: 'l1!' },
    ])
    const endHunk = makeHunk(10, 10, [
      { type: 'delete', text: 'l10' },
      { type: 'insert', text: 'l10!' },
    ])
    const boundary = computeGaps([startHunk, endHunk], 10)
    expect(boundary[0].count).toBe(0)
    expect(boundary[1].count).toBe(8)
    expect(boundary[2].count).toBe(0)
  })
})

describe('applyGapExpansion', () => {
  it('expands by EXPAND_STEP, clamps, and collapses remaining <= step to full', () => {
    const gaps = [
      { gap: 0, oldStart: 1, oldEnd: 21, newStart: 1, newEnd: 21, count: 21, canDown: false, canUp: true },
      { gap: 1, oldStart: 29, oldEnd: 76, newStart: 31, newEnd: 78, count: 48, canDown: true, canUp: true },
      { gap: 2, oldStart: 84, oldEnd: 100, newStart: 86, newEnd: 102, count: 17, canDown: true, canUp: false },
    ]

    let state: Map<number, GapExpansion> = new Map()
    // Top gap (21 lines): up 20 -> remaining 1, then up -> expands all 21.
    state = applyGapExpansion(state, gaps[0], 'up')
    expect(state.get(0)).toEqual({ down: 0, up: EXPAND_STEP })
    state = applyGapExpansion(state, gaps[0], 'up')
    expect(state.get(0)).toEqual({ down: 0, up: 21 })

    // Middle gap (48 lines): up 20, down 20, then remaining 8 -> closes via down += 8.
    state = applyGapExpansion(state, gaps[1], 'up')
    expect(state.get(1)).toEqual({ down: 0, up: 20 })
    state = applyGapExpansion(state, gaps[1], 'down')
    expect(state.get(1)).toEqual({ down: 20, up: 20 })
    state = applyGapExpansion(state, gaps[1], 'down')
    expect(state.get(1)).toEqual({ down: 28, up: 20 })

    // Bottom gap (17 lines <= 20): single down expands all 17.
    state = applyGapExpansion(state, gaps[2], 'down')
    expect(state.get(2)).toEqual({ down: 17, up: 0 })

    // Further calls on exhausted gap are a no-op.
    const unchanged = applyGapExpansion(state, gaps[2], 'down')
    expect(unchanged.get(2)).toEqual({ down: 17, up: 0 })
  })
})

describe('buildModel with hunk-view context expansion', () => {
  const fullOld = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
  const ctx = splitContextLines(fullOld)
  const hunk0 = makeHunk(22, 22, [
    { type: 'context', text: 'line 22' },
    { type: 'context', text: 'line 23' },
    { type: 'context', text: 'line 24' },
    { type: 'delete', text: 'line 25' },
    { type: 'insert', text: '25 changed' },
    { type: 'insert', text: '25 extra' },
    { type: 'context', text: 'line 26' },
    { type: 'context', text: 'line 27' },
    { type: 'context', text: 'line 28' },
  ])
  const hunk1 = makeHunk(77, 78, [
    { type: 'context', text: 'line 77' },
    { type: 'context', text: 'line 78' },
    { type: 'context', text: 'line 79' },
    { type: 'delete', text: 'line 80' },
    { type: 'insert', text: '80 changed' },
    { type: 'context', text: 'line 81' },
    { type: 'context', text: 'line 82' },
    { type: 'context', text: 'line 83' },
  ])
  const file = makeFile([hunk0, hunk1])

  it('attaches embedded gap metadata to hunks and a standalone trailing gap bar initially', () => {
    const model = buildModel(file, 'inline', { contextLines: ctx })
    expect(model.hunks).toHaveLength(3)
    expect(model.hunks[0]).toMatchObject({
      source: 0,
      bar: true,
      gap: { gap: 0, remaining: 21, canDown: false, canUp: true, standalone: false },
    })
    expect(model.hunks[1]).toMatchObject({
      source: 1,
      bar: true,
      gap: { gap: 1, remaining: 48, canDown: true, canUp: true, standalone: false },
    })
    expect(model.hunks[2]).toMatchObject({
      source: -1,
      bar: true,
      rows: [],
      gap: { gap: 2, remaining: 17, canDown: true, canUp: false, standalone: true },
    })
  })

  it('expands down, expands up with a standalone gap bar, and merges contiguous paint blocks when a gap closes', () => {
    const expansions = new Map<number, GapExpansion>([[1, { down: 10, up: 15 }]])
    const split = buildModel(file, 'inline', { contextLines: ctx, expansions })

    // Expected parts: hunk0 (embedded gap 0), down10 (source -1), standalone gap 1, up15 (source -1), hunk1 (no embedded gap), standalone gap 2
    expect(split.hunks.map((h) => [h.source, h.bar, h.gap?.standalone ?? null, h.hunk.lines.length])).toEqual([
      [0, true, false, 9],
      [-1, false, null, 10],
      [-1, true, true, 0],
      [-1, false, null, 15],
      [1, true, null, 8],
      [-1, true, true, 0],
    ])

    // Hunk 0 and down10 share one contiguous paint block; up15 and Hunk 1 share another.
    expect(split.hunks[0].paint).toBe(split.hunks[1].paint)
    expect(split.hunks[1].oldBase).toBe(7) // hunk0 has 7 old lines (6 ctx + 1 del)
    expect(split.hunks[1].newBase).toBe(8) // hunk0 has 8 new lines (6 ctx + 2 ins)
    expect(split.hunks[3].paint).toBe(split.hunks[4].paint)
    expect(split.hunks[4].oldBase).toBe(15)
    expect(split.hunks[4].newBase).toBe(15)
    expect(split.hunks[0].paint).not.toBe(split.hunks[3].paint)

    // Closing gap 1 completely removes its gap bar and merges hunk0 + gap1 + hunk1 into one paint block.
    const closed = buildModel(file, 'inline', {
      contextLines: ctx,
      expansions: new Map([[1, { down: 48, up: 0 }]]),
    })
    expect(closed.hunks.map((h) => h.source)).toEqual([0, -1, 1, -1])
    expect(closed.hunks[0].paint).toBe(closed.hunks[1].paint)
    expect(closed.hunks[1].paint).toBe(closed.hunks[2].paint)
    expect(closed.hunks[2].oldBase).toBe(7 + 48)
    expect(closed.hunks[2].newBase).toBe(8 + 48)
    expect(closed.hunks[2].gap).toBeUndefined()

    // Change navigation, overview markers, and action helpers skip expanded segments and gap bars.
    expect(changeBlocks(closed)).toHaveLength(2)
    expect(changeMarkers(closed)).toHaveLength(4)
    expect(hoveredLineAt(closed.hunks[1], 0, 'old', 'inline')).toBeNull()
    expect(
      selectionToLineSelections(
        closed,
        new Map([
          [1, new Set([0])],
          [2, new Set([3])],
        ]),
      ),
    ).toEqual([{ hunk: 1, lines: [3] }])
  })

  it('propagates noNewlineAtEnd only onto the final line of the old file', () => {
    const noNlCtx = splitContextLines(Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n'))
    const topHunk = makeHunk(1, 1, [
      { type: 'delete', text: 'line 1' },
      { type: 'insert', text: '1 changed' },
      { type: 'context', text: 'line 2' },
      { type: 'context', text: 'line 3' },
      { type: 'context', text: 'line 4' },
    ])
    const model = buildModel(makeFile([topHunk]), 'inline', {
      contextLines: noNlCtx,
      expansions: new Map([[1, { down: 16, up: 0 }]]),
    })
    const trailing = model.hunks[1].hunk.lines
    expect(trailing).toHaveLength(16)
    expect(trailing.slice(0, 15).every((l) => !l.noNewline)).toBe(true)
    expect(trailing[15].noNewline).toBe(true)
    expect(trailing[15].oldLineNumber).toBe(20)
    expect(trailing[15].newLineNumber).toBe(20)
  })

  it('ignores contextLines for truncated, added, or deleted files', () => {
    const truncated = buildModel(makeFile([hunk0], { truncated: true }), 'inline', { contextLines: ctx })
    expect(truncated.hunks).toHaveLength(1)
    expect(truncated.hunks[0].gap).toBeUndefined()

    const added = buildModel(makeFile([hunk0], { status: 'added' }), 'inline', { contextLines: ctx })
    expect(added.hunks).toHaveLength(1)
    expect(added.hunks[0].gap).toBeUndefined()

    const deleted = buildModel(makeFile([hunk0], { status: 'deleted' }), 'inline', { contextLines: ctx })
    expect(deleted.hunks).toHaveLength(1)
    expect(deleted.hunks[0].gap).toBeUndefined()
  })
})
