import { describe, expect, it } from 'vitest'
import { parseConflicts, type ConflictBlock } from '@opengit/core'
import { anchorsFor, anchorsForAlignedTop, mapLine, scrollEcho } from '../src/renderer/src/components/merge/scrollSync'
import { alignSides, rangeToAlignedRows } from '../src/renderer/src/components/merge/sideAlignment'
import { locateSections } from '../src/renderer/src/components/merge/sideRanges'
import { computeConflictWordSpans, createSideWordDiffCache } from '../src/renderer/src/components/merge/wordDiff'

const block = (start: number, end: number): ConflictBlock =>
  ({ index: 0, start, end, ours: [], base: null, theirs: [], oursLabel: '', baseLabel: '', theirsLabel: '' }) as ConflictBlock

describe('merge scroll sync', () => {
  // Output: 10 plain lines, a conflict on lines 10–16, then 20 plain lines (37 lines).
  // The side has the same 10 lines, its 2-line section at 10–11, then the same 20 lines (32 lines).
  const anchors = anchorsFor([block(10, 16)], [{ start: 10, end: 12 }], 37, 32)

  it('lines up the conflict with its section in the side', () => {
    expect(mapLine(anchors, 10, 0)).toBe(10)
    expect(mapLine(anchors, 17, 0)).toBe(12)
    expect(mapLine(anchors, 12, 1)).toBe(17)
  })

  it('keeps the lines after the conflict in step', () => {
    expect(mapLine(anchors, 27, 0)).toBe(22)
    expect(mapLine(anchors, 22, 1)).toBe(27)
    expect(mapLine(anchors, 5.5, 0)).toBe(5.5)
  })

  it('maps inside the conflict proportionally', () => {
    expect(mapLine(anchors, 13.5, 0)).toBeCloseTo(11)
  })

  it('clamps past the end including zero-span final segments', () => {
    expect(mapLine(anchors, 100, 0)).toBe(32)
    const zeroTail = [
      [0, 0],
      [10, 10],
      [10, 25],
    ] as const
    expect(mapLine(zeroTail, 15, 0)).toBe(25)
    expect(mapLine(zeroTail, 10, 0)).toBe(10)
  })
})

describe('alignSides', () => {
  it('aligns identical files 1:1 without phantom rows', () => {
    const lines = ['a', 'b', 'c']
    const aligned = alignSides(lines, lines)
    expect(aligned.rowCount).toBe(3)
    expect(Array.from(aligned.oursRowToLine)).toEqual([0, 1, 2])
    expect(Array.from(aligned.theirsRowToLine)).toEqual([0, 1, 2])
    expect(Array.from(aligned.oursLineToRow)).toEqual([0, 1, 2])
    expect(Array.from(aligned.theirsLineToRow)).toEqual([0, 1, 2])
  })

  it('inserts phantom rows for header additions and lopsided conflicts', () => {
    const shared = Array.from({ length: 10 }, (_, i) => `shared ${i}`)
    const oursOnly = Array.from({ length: 300 }, (_, i) => `ours ${i}`)
    const theirsOnly = ['theirs 0', 'theirs 1']
    const ours = ['import ConflictError', ...shared, ...oursOnly]
    const theirs = [...shared, ...theirsOnly]

    const aligned = alignSides(ours, theirs)
    expect(aligned.rowCount).toBe(1 + 10 + 300)
    // Header line in Ours aligns with phantom (-1) in Theirs; shared lines align row-for-row.
    expect(aligned.oursRowToLine[0]).toBe(0)
    expect(aligned.theirsRowToLine[0]).toBe(-1)
    expect(aligned.oursLineToRow[1]).toBe(1)
    expect(aligned.theirsLineToRow[0]).toBe(1)
    // First 2 rows of the conflict pair Ours and Theirs; the remaining 298 rows pad Theirs with -1.
    expect(aligned.theirsRowToLine[11]).toBe(10)
    expect(aligned.theirsRowToLine[12]).toBe(11)
    expect(aligned.theirsRowToLine[13]).toBe(-1)
    expect(aligned.theirsRowToLine[aligned.rowCount - 1]).toBe(-1)
    expect(aligned.oursRowToLine[aligned.rowCount - 1]).toBe(ours.length - 1)
  })

  it('handles deleted sides and empty files', () => {
    const onlyOurs = alignSides(['a', 'b'], null)
    expect(onlyOurs.rowCount).toBe(2)
    expect(Array.from(onlyOurs.oursRowToLine)).toEqual([0, 1])
    expect(Array.from(onlyOurs.theirsRowToLine)).toEqual([-1, -1])

    const bothNull = alignSides(null, null)
    expect(bothNull.rowCount).toBe(0)

    const empty = alignSides([], [])
    expect(empty.rowCount).toBe(0)
  })

  it('maps side line ranges into aligned row ranges', () => {
    const aligned = alignSides(['extra', 'a', 'b'], ['a', 'b'])
    expect(rangeToAlignedRows({ start: 1, end: 3 }, aligned.oursLineToRow, aligned.rowCount)).toEqual({ start: 1, end: 3 })
    expect(rangeToAlignedRows({ start: 0, end: 2 }, aligned.theirsLineToRow, aligned.rowCount)).toEqual({ start: 1, end: 3 })
    expect(rangeToAlignedRows({ start: 2, end: 2 }, aligned.theirsLineToRow, aligned.rowCount)).toEqual({ start: 3, end: 3 })
  })

  it('tracks deleted base lines separately from pure additions in 3-way alignment', () => {
    const base = ['<div', '  onScroll={onScroll}', '  onClick={onPick ? onPickLine : undefined}', '>']
    const ours = ['<div', '  onScroll={onScroll}', '  onClick={onPick ? onPickLine : undefined}', '  onContextMenu={onContextMenu}', '>']
    const theirs = ['<div', '  onScroll={onScroll}', '>']

    const aligned = alignSides(ours, theirs, base)
    expect(aligned.rowCount).toBe(5)
    expect(Array.from(aligned.oursRowToLine)).toEqual([0, 1, 2, 3, 4])
    expect(Array.from(aligned.theirsRowToLine)).toEqual([0, 1, -1, -1, 2])
    // Row 2 is Base line 2 deleted by Theirs; Row 3 is an addition by Ours (phantom spacer in Theirs).
    expect(Array.from(aligned.theirsDeletedBaseLine)).toEqual([-1, -1, 2, -1, -1])
    expect(Array.from(aligned.oursDeletedBaseLine)).toEqual([-1, -1, -1, -1, -1])
  })

  it('marks deleted base lines when one side deletes lines the other side modified', () => {
    const oneToOne = alignSides(['top', 'ours mod', 'bot'], ['top', 'bot'], ['top', 'base line', 'bot'])
    expect(Array.from(oneToOne.oursRowToLine)).toEqual([0, 1, 2])
    expect(Array.from(oneToOne.theirsRowToLine)).toEqual([0, -1, 1])
    expect(Array.from(oneToOne.theirsDeletedBaseLine)).toEqual([-1, 1, -1])

    const twoToOne = alignSides(['top', 'ours mod', 'bot'], ['top', 'bot'], ['top', 'base 1', 'base 2', 'bot'])
    expect(twoToOne.rowCount).toBe(4)
    expect(Array.from(twoToOne.oursRowToLine)).toEqual([0, 1, -1, 2])
    expect(Array.from(twoToOne.theirsRowToLine)).toEqual([0, -1, -1, 1])
    expect(Array.from(twoToOne.theirsDeletedBaseLine)).toEqual([-1, 1, 2, -1])
    expect(Array.from(twoToOne.oursDeletedBaseLine)).toEqual([-1, -1, -1, -1])
  })

  it('handles symmetric deletions on ours, mutual modifications, mutual deletions, cross deletions, and pure additions', () => {
    // Symmetric deletion on Ours.
    const oursDel = alignSides(['top', 'bot'], ['top', 'kept', 'bot'], ['top', 'kept', 'bot'])
    expect(Array.from(oursDel.oursRowToLine)).toEqual([0, -1, 1])
    expect(Array.from(oursDel.theirsRowToLine)).toEqual([0, 1, 2])
    expect(Array.from(oursDel.oursDeletedBaseLine)).toEqual([-1, 1, -1])
    expect(Array.from(oursDel.theirsDeletedBaseLine)).toEqual([-1, -1, -1])

    // Both sides modify the same base line differently: neither is a deletion.
    const bothMod = alignSides(['top', 'ours v', 'bot'], ['top', 'theirs v', 'bot'], ['top', 'base v', 'bot'])
    expect(Array.from(bothMod.oursRowToLine)).toEqual([0, 1, 2])
    expect(Array.from(bothMod.theirsRowToLine)).toEqual([0, 1, 2])
    expect(Array.from(bothMod.oursDeletedBaseLine)).toEqual([-1, -1, -1])
    expect(Array.from(bothMod.theirsDeletedBaseLine)).toEqual([-1, -1, -1])

    // Both sides delete the same base line identically: 0 rows emitted for the deleted line.
    const bothDel = alignSides(['top', 'bot'], ['top', 'bot'], ['top', 'gone', 'bot'])
    expect(bothDel.rowCount).toBe(2)
    expect(Array.from(bothDel.oursRowToLine)).toEqual([0, 1])
    expect(Array.from(bothDel.theirsRowToLine)).toEqual([0, 1])

    // Cross deletions: Ours keeps B1 and deletes B2; Theirs deletes B1 and keeps B2.
    const cross = alignSides(['top', 'B1', 'bot'], ['top', 'B2', 'bot'], ['top', 'B1', 'B2', 'bot'])
    expect(cross.rowCount).toBe(4)
    expect(Array.from(cross.oursRowToLine)).toEqual([0, 1, -1, 2])
    expect(Array.from(cross.theirsRowToLine)).toEqual([0, -1, 1, 2])
    expect(Array.from(cross.oursDeletedBaseLine)).toEqual([-1, -1, 2, -1])
    expect(Array.from(cross.theirsDeletedBaseLine)).toEqual([-1, 1, -1, -1])

    // Pure additions stay phantom rows (-1), never deleted.
    const pureAdd = alignSides(['top', 'added', 'bot'], ['top', 'bot'], ['top', 'bot'])
    expect(Array.from(pureAdd.theirsRowToLine)).toEqual([0, -1, 1])
    expect(Array.from(pureAdd.theirsDeletedBaseLine)).toEqual([-1, -1, -1])

    // LineToRow mappings stay strictly monotone for live lines.
    for (const check of [
      { aligned: cross, oursLen: 3, theirsLen: 3 },
      { aligned: oursDel, oursLen: 2, theirsLen: 3 },
    ]) {
      for (let i = 1; i < check.oursLen; i++) {
        expect(check.aligned.oursLineToRow[i]!).toBeGreaterThan(check.aligned.oursLineToRow[i - 1]!)
      }
      for (let i = 1; i < check.theirsLen; i++) {
        expect(check.aligned.theirsLineToRow[i]!).toBeGreaterThan(check.aligned.theirsLineToRow[i - 1]!)
      }
    }
  })
})

describe('anchorsForAlignedTop', () => {
  it('keeps matching lines 1:1 inside a partially kept resolved lopsided conflict', () => {
    const prefix = Array.from({ length: 478 }, (_, i) => `prefix ${i}`)
    const oursTail = Array.from({ length: 958 }, (_, i) => `ours ${i}`)
    const theirsTail = ['theirs 0', 'theirs 1']
    const oursLines = [...prefix, ...oursTail]
    const theirsLines = [...prefix, ...theirsTail]
    const alignment = alignSides(oursLines, theirsLines)

    // User resolved the conflict by keeping the first 82 lines of Ours and dropping the rest.
    const outputLines = [...prefix, ...oursTail.slice(0, 82)]
    const anchors = anchorsForAlignedTop(outputLines, alignment, oursLines, theirsLines, [], [], [])

    // Every matching line from 0..560 maps 1:1 instead of warping ~11x across 478..1436.
    expect(mapLine(anchors, 478, 0)).toBe(478)
    expect(mapLine(anchors, 488, 0)).toBe(488)
    expect(mapLine(anchors, 520, 0)).toBe(520)
    expect(mapLine(anchors, 560, 0)).toBe(560)
    // Scrolling through the extra lines of Ours holds Output at the insertion seam (560).
    expect(mapLine(anchors, 700, 1)).toBe(560)
    expect(mapLine(anchors, alignment.rowCount, 1)).toBe(outputLines.length)
  })

  it('aligns non-conflicting diffs before an unresolved conflict and maps resolved-to-theirs and resolved-to-both', () => {
    const oursLines = ['only-ours-header', 'ctx 1', 'ctx 2', 'ours A', 'ctx 3', 'ours B', 'ctx 4']
    const theirsLines = ['ctx 1', 'ctx 2', 'theirs A', 'ctx 3', 'theirs B', 'ctx 4']
    const alignment = alignSides(oursLines, theirsLines)

    // Unresolved conflict 2 only; conflict 1 resolved to theirs; conflict 0-like header diff from ours.
    const outputText = ['only-ours-header', 'ctx 1', 'ctx 2', 'theirs A', 'ctx 3', '<<<<<<< HEAD', 'ours B', '=======', 'theirs B', '>>>>>>> topic', 'ctx 4'].join('\n')
    const parse = parseConflicts(outputText)
    const oursRanges = locateSections(oursLines, parse.lines, parse.conflicts, (b) => b.ours)
    const theirsRanges = locateSections(theirsLines, parse.lines, parse.conflicts, (b) => b.theirs)

    const anchors = anchorsForAlignedTop(parse.lines, alignment, oursLines, theirsLines, parse.conflicts, oursRanges, theirsRanges)
    // Header + ctx 1..2 + theirs A + ctx 3 match 1:1 with aligned top rows 0..4.
    expect(mapLine(anchors, 3, 0)).toBe(3)
    expect(mapLine(anchors, 5, 0)).toBe(5)
    // Trailing ctx 4 after conflict block maps back 1:1.
    expect(mapLine(anchors, 10, 0)).toBe(6)
    expect(mapLine(anchors, 6, 1)).toBe(10)

    // Resolved-to-both where output keeps ours then theirs.
    const bothOut = ['only-ours-header', 'ctx 1', 'ctx 2', 'ours A', 'theirs A', 'ctx 3', 'ours B', 'ctx 4']
    const bothAnchors = anchorsForAlignedTop(bothOut, alignment, oursLines, theirsLines, [], [], [])
    expect(mapLine(bothAnchors, 5, 0)).toBe(4)
  })
})

describe('scrollEcho', () => {
  it('preserves a pending follow offset across repeated clamped follow calls', () => {
    const echo = scrollEcho()
    const el = { scrollTop: 0 } as unknown as HTMLElement

    // First follow moves scrollTop from 0 to 100.
    echo.follow(el, 100)
    expect(el.scrollTop).toBe(100)

    // Second follow in the same frame hits the clamp at 100 (scrollTop === before).
    echo.follow(el, 120)

    // The pending scroll event from the first follow must still be recognized as an echo.
    expect(echo.isOwn(el)).toBe(false)
    // Subsequent user scroll is reported as own.
    el.scrollTop = 140
    expect(echo.isOwn(el)).toBe(true)
  })

  it('tracks horizontal scrollLeft echoes independently', () => {
    const echoX = scrollEcho('scrollLeft')
    const el = { scrollLeft: 0 } as unknown as HTMLElement

    echoX.follow(el, 180)
    expect(el.scrollLeft).toBe(180)
    echoX.follow(el, 220)
    expect(echoX.isOwn(el)).toBe(false)

    el.scrollLeft = 90
    expect(echoX.isOwn(el)).toBe(true)
  })
})

describe('wordDiff', () => {
  it('computes memoized per-row word spans for aligned Ours and Theirs lines', () => {
    const ours = ['const same = 1', 'import { a, openProposal } from "actions/github"', 'oursOnly']
    const theirs = ['const same = 1', 'import { a, terminalCommand } from "actions"']
    const alignment = alignSides(ours, theirs)
    const cache = createSideWordDiffCache(ours, theirs, alignment)

    expect(cache.ours(0)).toBeUndefined()
    expect(cache.theirs(0)).toBeUndefined()
    expect(cache.ours(2)).toBeUndefined()
    expect(cache.theirs(2)).toBeUndefined()

    const oursRow1 = cache.ours(1)
    const theirsRow1 = cache.theirs(1)
    expect(oursRow1).toBeDefined()
    expect(theirsRow1).toBeDefined()
    expect(oursRow1!.map((span) => ours[1]!.slice(span.start, span.end))).toEqual(['openProposal', '/github'])
    expect(theirsRow1!.map((span) => theirs[1]!.slice(span.start, span.end))).toEqual(['terminalCommand'])
    expect(oursRow1!.every((span) => span.side === 'ours')).toBe(true)
    expect(theirsRow1!.every((span) => span.side === 'theirs')).toBe(true)

    // Repeated lookups return the same memoized array reference.
    expect(cache.ours(1)).toBe(oursRow1)
    expect(cache.theirs(1)).toBe(theirsRow1)
  })

  it('computes word spans for unresolved 2-way and diff3 conflict blocks', () => {
    const text = [
      'header',
      '<<<<<<< main',
      'const value = oursValue',
      '||||||| base',
      'const value = baseValue',
      '=======',
      'const value = theirsValue',
      '>>>>>>> topic',
      'footer',
    ].join('\n')
    const blocks = parseConflicts(text).conflicts
    const spans = computeConflictWordSpans(blocks)

    expect(spans.get(0)).toBeUndefined()
    expect(spans.get(1)).toBeUndefined()
    expect(spans.get(3)).toBeUndefined()
    expect(spans.get(4)).toBeUndefined()
    expect(spans.get(2)?.map((s) => ({ text: 'const value = oursValue'.slice(s.start, s.end), side: s.side }))).toEqual([
      { text: 'oursValue', side: 'ours' },
    ])
    expect(spans.get(6)?.map((s) => ({ text: 'const value = theirsValue'.slice(s.start, s.end), side: s.side }))).toEqual([
      { text: 'theirsValue', side: 'theirs' },
    ])
  })
})
