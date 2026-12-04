/**
 * Keeps the three panes of the merge tool scrolled to the same place. The
 * files differ in length, so positions are mapped through the conflicts: each
 * conflict's lines in the output line up with its section in a side's file,
 * and the lines between conflicts are spread evenly.
 */
import type { ConflictBlock } from '@opengit/core'
import type { LineRange } from './sideRanges'

/** Matching lines in the output and one side's file, in order. */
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

/** Where a (fractional) line of one file falls in the other, given their anchors. */
export function mapLine(anchors: Anchors, line: number, from: 0 | 1): number {
  const to = from === 0 ? 1 : 0
  for (let k = 0; k < anchors.length - 1; k++) {
    const a = anchors[k]!
    const b = anchors[k + 1]!
    if (line > b[from] && k < anchors.length - 2) continue
    const span = b[from] - a[from]
    const t = span > 0 ? Math.min(1, Math.max(0, (line - a[from]) / span)) : 0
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
export function scrollEcho() {
  let expected: number | null = null
  return {
    /** Set the scroll position and remember it as one to ignore. */
    follow(el: HTMLElement, top: number) {
      const before = el.scrollTop
      el.scrollTop = top
      // Reading back gives the clamped value the scroll event will carry; no change, no event.
      expected = el.scrollTop === before ? null : el.scrollTop
    },
    /** Whether a scroll event is the user's (or another caller's) rather than an echo of `follow`. */
    isOwn(el: HTMLElement): boolean {
      if (expected !== null && Math.abs(el.scrollTop - expected) < 1) {
        expected = null
        return false
      }
      expected = null
      return true
    },
  }
}
