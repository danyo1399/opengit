/**
 * Keeps the three panes of the merge tool scrolled to the same place. Ours and
 * Theirs share one phantom-padded visual row space, and Output maps to that
 * aligned top row space through diff anchors and unresolved conflict blocks.
 */
import { diffArrays } from 'diff'
import type { ConflictBlock } from '@opengit/core'
import { rangeToAlignedRows, type SideAlignment } from './sideAlignment'
import type { LineRange } from './sideRanges'

const MAX_SEGMENT_DIFF_LINES = 12000
const SEGMENT_DIFF_TIMEOUT_MS = 50

/** Matching lines in the output and one side's file (or aligned top rows), in order. */
export type Anchors = ReadonlyArray<readonly [output: number, side: number]>

export function anchorsForSpans(
  outputSpans: readonly LineRange[],
  sideRanges: readonly LineRange[],
  outputLength: number,
  sideLength: number,
): Anchors {
  const anchors: Array<readonly [number, number]> = [[0, 0]]
  const push = (output: number, side: number) => {
    const [lastOutput, lastSide] = anchors[anchors.length - 1]!
    anchors.push([Math.max(output, lastOutput), Math.max(side, lastSide)])
  }
  outputSpans.forEach((span, i) => {
    const range = sideRanges[i]
    if (!range) return
    push(span.start, range.start)
    push(span.end, range.end)
  })
  push(outputLength, sideLength)
  return anchors
}

export function anchorsFor(
  blocks: readonly ConflictBlock[],
  ranges: readonly LineRange[],
  outputLength: number,
  sideLength: number,
): Anchors {
  return anchorsForSpans(
    blocks.map((block) => ({ start: block.start, end: block.end + 1 })),
    ranges,
    outputLength,
    sideLength,
  )
}

type DiffItem =
  | { kind: 'out'; text: string }
  | { kind: 'top'; ours: string | null; theirs: string | null }

function matchItem(a: DiffItem, b: DiffItem): boolean {
  if (a.kind === 'out' && b.kind === 'top') {
    return (b.ours !== null && a.text === b.ours) || (b.theirs !== null && a.text === b.theirs)
  }
  if (a.kind === 'top' && b.kind === 'out') {
    return (a.ours !== null && b.text === a.ours) || (a.theirs !== null && b.text === a.theirs)
  }
  if (a.kind === 'out' && b.kind === 'out') return a.text === b.text
  if (a.kind === 'top' && b.kind === 'top') return a.ours === b.ours && a.theirs === b.theirs
  return false
}

/**
 * Build anchors between Output line indices (col 0) and aligned top row indices (col 1).
 * Unresolved conflicts map their conflict span to the union of the sides' aligned spans;
 * segments outside unresolved conflicts (including resolved conflicts) are diff-anchored
 * so matching lines stay 1:1.
 */
export function anchorsForAlignedTop(
  outputLines: readonly string[],
  alignment: SideAlignment,
  oursLines: readonly string[] | null,
  theirsLines: readonly string[] | null,
  blocks: readonly ConflictBlock[],
  oursRanges: readonly LineRange[],
  theirsRanges: readonly LineRange[],
): Anchors {
  if (alignment.rowCount === 0 || outputLines.length === 0) {
    return [
      [0, 0],
      [outputLines.length, alignment.rowCount],
    ]
  }

  const anchors: Array<readonly [number, number]> = [[0, 0]]
  const push = (output: number, top: number) => {
    const [lastOutput, lastTop] = anchors[anchors.length - 1]!
    const nextOutput = Math.max(output, lastOutput)
    const nextTop = Math.max(top, lastTop)
    if (nextOutput === lastOutput && nextTop === lastTop) return
    anchors.push([nextOutput, nextTop])
  }

  const addSegmentAnchors = (segOutStart: number, segOutEnd: number, segTopStart: number, segTopEnd: number) => {
    const outLen = segOutEnd - segOutStart
    const topLen = segTopEnd - segTopStart
    if (outLen <= 0 || topLen <= 0 || outLen + topLen > MAX_SEGMENT_DIFF_LINES) return

    const outItems: DiffItem[] = []
    for (let i = segOutStart; i < segOutEnd; i++) {
      outItems.push({ kind: 'out', text: outputLines[i]! })
    }
    const topItems: DiffItem[] = []
    for (let row = segTopStart; row < segTopEnd; row++) {
      const oursIdx = alignment.oursRowToLine[row]!
      const theirsIdx = alignment.theirsRowToLine[row]!
      topItems.push({
        kind: 'top',
        ours: oursIdx >= 0 && oursLines ? oursLines[oursIdx]! : null,
        theirs: theirsIdx >= 0 && theirsLines ? theirsLines[theirsIdx]! : null,
      })
    }

    const parts = diffArrays<DiffItem>(outItems, topItems, {
      comparator: matchItem,
      timeout: SEGMENT_DIFF_TIMEOUT_MS,
    })
    if (!parts) return

    let oCursor = segOutStart
    let tCursor = segTopStart
    for (const part of parts) {
      const len = part.value.length
      if (!part.added && !part.removed) {
        push(oCursor, tCursor)
        oCursor += len
        tCursor += len
        push(oCursor, tCursor)
      } else if (part.removed) {
        oCursor += len
      } else {
        tCursor += len
      }
    }
  }

  let prevOut = 0
  let prevTop = 0

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!
    const oursAligned =
      oursLines && oursRanges[i]
        ? rangeToAlignedRows(oursRanges[i]!, alignment.oursLineToRow, alignment.rowCount)
        : null
    const theirsAligned =
      theirsLines && theirsRanges[i]
        ? rangeToAlignedRows(theirsRanges[i]!, alignment.theirsLineToRow, alignment.rowCount)
        : null

    const hasOurs = oursAligned !== null && oursAligned.end > oursAligned.start
    const hasTheirs = theirsAligned !== null && theirsAligned.end > theirsAligned.start

    let topStart: number
    let topEnd: number
    if (hasOurs && hasTheirs) {
      topStart = Math.min(oursAligned!.start, theirsAligned!.start)
      topEnd = Math.max(oursAligned!.end, theirsAligned!.end)
    } else if (hasOurs) {
      topStart = oursAligned!.start
      topEnd = oursAligned!.end
    } else if (hasTheirs) {
      topStart = theirsAligned!.start
      topEnd = theirsAligned!.end
    } else {
      topStart = topEnd = oursAligned?.start ?? theirsAligned?.start ?? prevTop
    }

    topStart = Math.max(topStart, prevTop)
    topEnd = Math.max(topEnd, topStart)

    addSegmentAnchors(prevOut, block.start, prevTop, topStart)
    push(block.start, topStart)
    push(block.end + 1, topEnd)

    prevOut = block.end + 1
    prevTop = topEnd
  }

  addSegmentAnchors(prevOut, outputLines.length, prevTop, alignment.rowCount)
  push(outputLines.length, alignment.rowCount)

  return anchors
}

/** Where a (fractional) line of one file falls in the other, given their anchors. */
export function mapLine(anchors: Anchors, line: number, from: 0 | 1): number {
  const to = from === 0 ? 1 : 0
  for (let k = 0; k < anchors.length - 1; k++) {
    const a = anchors[k]!
    const b = anchors[k + 1]!
    if (line > b[from] && k < anchors.length - 2) continue
    const span = b[from] - a[from]
    if (span <= 0) return line > b[from] ? b[to] : a[to]
    const t = Math.min(1, Math.max(0, (line - a[from]) / span))
    return a[to] + t * (b[to] - a[to])
  }
  return line
}

/** A pane that can report and follow the line at the top of its viewport. */
export interface ScrollLineHandle {
  /** Scroll so that the (fractional) line sits at the top, without reporting it back. */
  setScrollLine(line: number): void
}

/**
 * Tells a pane's own scrolling from scrolling set by `follow`, which must not
 * be reported back or the panes would chase one another.
 */
export function scrollEcho(axis: 'scrollTop' | 'scrollLeft' = 'scrollTop') {
  let expected: number | null = null
  return {
    /** Set the scroll position and remember it as one to ignore. */
    follow(el: HTMLElement, value: number) {
      const before = el[axis]
      el[axis] = value
      // Reading back gives the clamped value the scroll event will carry; no change, no event.
      if (el[axis] !== before) expected = el[axis]
    },
    /** Whether a scroll event is the user's (or another caller's) rather than an echo of `follow`. */
    isOwn(el: HTMLElement): boolean {
      if (expected !== null && Math.abs(el[axis] - expected) < 1) {
        expected = null
        return false
      }
      expected = null
      return true
    },
  }
}
