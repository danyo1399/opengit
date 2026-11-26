/**
 * What each line of the output is: plain, a part of a conflict, or a conflict
 * marker left over from a block that was edited by hand.
 */
import type { ConflictBlock } from '@opengit/core'

const START = 1
const OURS = 2
const BASE_MARKER = 3
const BASE = 4
const SEPARATOR = 5
const THEIRS = 6
const END = 7
const STRAY = 8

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
export function markLines(lines: readonly string[], blocks: readonly ConflictBlock[]): Uint8Array {
  const marks = new Uint8Array(lines.length)
  for (const block of blocks) {
    marks[block.start] = START
    let i = block.start + 1
    for (let end = i + block.ours.length; i < end; i++) marks[i] = OURS
    if (block.base) {
      marks[i++] = BASE_MARKER
      for (let end = i + block.base.length; i < end; i++) marks[i] = BASE
    }
    marks[i++] = SEPARATOR
    for (; i < block.end; i++) marks[i] = THEIRS
    marks[block.end] = END
  }
  // Markers outside every block are what an incomplete one left behind.
  for (let i = 0; i < lines.length; i++) {
    if (marks[i] === 0 && MARKER.test(lines[i]!)) marks[i] = STRAY
  }
  return marks
}
