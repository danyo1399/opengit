import { describe, expect, it } from 'vitest'
import type { DiffLine, FileDiff } from '@opengit/core'
import {
  hoveredLineAt,
  resolveContextTarget,
  sameSelection,
  selectedLinesText,
  selectionToLineSelections,
} from '../src/renderer/src/components/diff/diffActions'
import { buildModel } from '../src/renderer/src/components/diff/diffModel'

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

describe('diffActions helpers', () => {
  const sample = makeFile([
    {
      oldStart: 1,
      oldLines: 4,
      newStart: 1,
      newLines: 5,
      lines: [
        line('context', 'ctx1', 1, 1),
        line('delete', 'oldA', 2, null),
        line('insert', 'newA', null, 2),
        line('insert', 'newB', null, 3),
        line('context', 'ctx2', 3, 4),
      ],
    },
    {
      oldStart: 20,
      oldLines: 2,
      newStart: 21,
      newLines: 2,
      lines: [line('context', 'ctx20', 20, 21), line('delete', 'old21', 21, null), line('insert', 'new21', null, 22)],
    },
  ])

  it('resolves hoveredLineAt differently for split and inline layouts', () => {
    const split = buildModel(sample, 'split')
    const hunk0Split = split.hunks[0]
    // Row 0: context on both sides
    expect(hoveredLineAt(hunk0Split, 0, 'old', 'split')).toBeNull()
    expect(hoveredLineAt(hunk0Split, 0, 'new', 'split')).toBeNull()
    // Row 1: paired delete/insert -> side decides
    expect(hoveredLineAt(hunk0Split, 1, 'old', 'split')).toEqual({ hunk: 0, line: 1, side: 'old' })
    expect(hoveredLineAt(hunk0Split, 1, 'new', 'split')).toEqual({ hunk: 0, line: 2, side: 'new' })
    // Row 2: insert-only -> old side is vacant (null), new side matches
    expect(hoveredLineAt(hunk0Split, 2, 'old', 'split')).toBeNull()
    expect(hoveredLineAt(hunk0Split, 2, 'new', 'split')).toEqual({ hunk: 0, line: 3, side: 'new' })

    const inline = buildModel(sample, 'inline')
    const hunk0Inline = inline.hunks[0]
    // Row 1: delete line -> both gutters ('old' and 'new') resolve to that delete
    expect(hoveredLineAt(hunk0Inline, 1, 'old', 'inline')).toEqual({ hunk: 0, line: 1, side: 'old' })
    expect(hoveredLineAt(hunk0Inline, 1, 'new', 'inline')).toEqual({ hunk: 0, line: 1, side: 'old' })
    // Row 2: insert line -> both gutters ('old' and 'new') resolve to that insert
    expect(hoveredLineAt(hunk0Inline, 2, 'old', 'inline')).toEqual({ hunk: 0, line: 2, side: 'new' })
    expect(hoveredLineAt(hunk0Inline, 2, 'new', 'inline')).toEqual({ hunk: 0, line: 2, side: 'new' })
  })

  it('ignores unchanged inter-hunk segments (source === -1) in whole-file mode', () => {
    const lines: DiffLine[] = []
    for (let i = 1; i <= 30; i++) {
      if (i === 5) {
        lines.push(line('delete', 'old5', 5, null), line('insert', 'new5', null, 5))
      } else if (i === 25) {
        lines.push(line('insert', 'new25', null, 25))
      } else {
        lines.push(line('context', `line ${i}`, i, i))
      }
    }
    const whole = makeFile([{ oldStart: 1, oldLines: 29, newStart: 1, newLines: 30, lines }])
    const model = buildModel(whole, 'inline', { wholeFileContext: 2, wholeFileBars: true })
    // model.hunks[0] is unchanged leading segment (source: -1), [1] is source 0, [2] is unchanged middle (source: -1), [3] is source 1
    expect(model.hunks[0].source).toBe(-1)
    expect(hoveredLineAt(model.hunks[0], 0, 'old', 'inline')).toBeNull()
    expect(model.hunks[1].source).toBe(0)
    expect(model.hunks[3].source).toBe(1)

    const selection = new Map<number, Set<number>>([
      [0, new Set([0])], // unchanged segment -> ignored
      [3, new Set([2])],
      [1, new Set([3, 2])],
    ])
    expect(selectionToLineSelections(model, selection)).toEqual([
      { hunk: 0, lines: [2, 3] },
      { hunk: 1, lines: [2] },
    ])
  })

  it('collects selectedLinesText in display order', () => {
    const model = buildModel(sample, 'split')
    const selection = new Map<number, Set<number>>([
      [1, new Set([2, 1])],
      [0, new Set([3, 1])],
    ])
    expect(selectedLinesText(model, selection)).toBe('oldA\nnewB\nold21\nnew21')
  })

  it('resolves context menu targets for single line, multi-line selection, context line, and inter-hunk', () => {
    const model = buildModel(sample, 'split')
    const selection = new Map<number, Set<number>>([
      [0, new Set([1, 3])],
      [1, new Set([2])],
    ])

    // Right-clicking a line that IS in the selection targets all selected lines across hunks.
    expect(resolveContextTarget(model, selection, model.hunks[0], 1, 'old', 'split')).toEqual({
      kind: 'selection',
      lineSelections: [
        { hunk: 0, lines: [1, 3] },
        { hunk: 1, lines: [2] },
      ],
      lineCount: 3,
      highlightLine: null,
      hunkSource: 0,
      copyText: 'oldA\nnewB\nnew21',
    })

    // Right-clicking an unselected changed line targets just that single line and highlights it.
    expect(resolveContextTarget(model, selection, model.hunks[0], 1, 'new', 'split')).toEqual({
      kind: 'line',
      lineSelections: [{ hunk: 0, lines: [2] }],
      lineCount: 1,
      highlightLine: { hunk: 0, line: 2, side: 'new' },
      hunkSource: 0,
      copyText: 'newA',
    })

    // Right-clicking a context line targets the hunk only and exposes the context line text for Copy.
    expect(resolveContextTarget(model, selection, model.hunks[0], 0, 'old', 'split')).toEqual({
      kind: 'hunk',
      lineSelections: [],
      lineCount: 0,
      highlightLine: null,
      hunkSource: 0,
      copyText: 'ctx1',
    })

    // Right-clicking a vacant cell targets the hunk with empty copyText.
    expect(resolveContextTarget(model, selection, model.hunks[0], 2, 'old', 'split')).toEqual({
      kind: 'hunk',
      lineSelections: [],
      lineCount: 0,
      highlightLine: null,
      hunkSource: 0,
      copyText: '',
    })
  })

  it('compares hunk->line selections structurally via sameSelection', () => {
    const a = new Map<number, Set<number>>([
      [0, new Set([1, 2])],
      [2, new Set([5])],
    ])
    const b = new Map<number, Set<number>>([
      [2, new Set([5])],
      [0, new Set([2, 1])],
    ])
    const c = new Map<number, Set<number>>([
      [0, new Set([1, 3])],
      [2, new Set([5])],
    ])
    expect(sameSelection(a, a)).toBe(true)
    expect(sameSelection(a, b)).toBe(true)
    expect(sameSelection(a, c)).toBe(false)
    expect(sameSelection(a, new Map())).toBe(false)
  })
})
