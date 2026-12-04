/**
 * What each line of the output is: plain, a part of a conflict, or a conflict
 * marker left over from a block that was edited by hand.
 */
import type { ConflictBlock } from '@opengit/core'
import type { ResolvedRegion } from './resolvedRegions'

export const MARK_PLAIN = 0
export const MARK_START = 1
export const MARK_OURS = 2
export const MARK_BASE_MARKER = 3
export const MARK_BASE = 4
export const MARK_SEPARATOR = 5
export const MARK_THEIRS = 6
export const MARK_END = 7
export const MARK_STRAY = 8
export const MARK_RESOLVED = 9
export const MARK_RESOLVED_CURRENT = 10

/** Whether a line's mark is one of a complete conflict block's own git markers. */
export function isBlockMarker(mark: number): boolean {
  return mark === MARK_START || mark === MARK_BASE_MARKER || mark === MARK_SEPARATOR || mark === MARK_END
}

/** A start, base or end marker in the first column; an indented one is content. */
const MARKER = /^[<>|]{7}(?![^ \t])/

/** Lines that are markers but belong to no complete conflict: they would be saved as ordinary text. */
export function countStray(lines: readonly string[], blocks: readonly ConflictBlock[]): number {
  let stray = 0
  let block = 0
  for (let i = 0; i < lines.length; i++) {
    while (blocks[block] && i > blocks[block]!.end) block++
    const inside = blocks[block] !== undefined && i >= blocks[block]!.start
    if (!inside && MARKER.test(lines[i]!)) stray++
  }
  return stray
}

/** A mark per line, to give each its tint; see the constants above. */
export function markLines(
  lines: readonly string[],
  blocks: readonly ConflictBlock[],
  resolvedRegions: readonly ResolvedRegion[] = [],
  currentSlot = -1,
): Uint8Array {
  const marks = new Uint8Array(lines.length)
  for (const block of blocks) {
    marks[block.start] = MARK_START
    let i = block.start + 1
    for (let end = i + block.ours.length; i < end; i++) marks[i] = MARK_OURS
    if (block.base) {
      marks[i++] = MARK_BASE_MARKER
      for (let end = i + block.base.length; i < end; i++) marks[i] = MARK_BASE
    }
    marks[i++] = MARK_SEPARATOR
    for (; i < block.end; i++) marks[i] = MARK_THEIRS
    marks[block.end] = MARK_END
  }
  // Markers outside every block are what an incomplete one left behind.
  for (let i = 0; i < lines.length; i++) {
    if (marks[i] === MARK_PLAIN && MARKER.test(lines[i]!)) marks[i] = MARK_STRAY
  }
  for (const region of resolvedRegions) {
    const mark = region.slot === currentSlot ? MARK_RESOLVED_CURRENT : MARK_RESOLVED
    for (let i = region.start; i < region.end && i < lines.length; i++) {
      if (marks[i] === MARK_PLAIN) marks[i] = mark
    }
  }
  return marks
}
