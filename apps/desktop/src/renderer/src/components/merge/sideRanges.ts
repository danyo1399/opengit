/**
 * Where a conflict's lines sit in one side's own file, so the side pane can
 * highlight and scroll to them.
 */
import type { ConflictBlock } from '@opengit/core'

/** Half-open range of lines; empty when a side has nothing in the conflict. */
export interface LineRange {
  start: number
  end: number
}

function startsWith(list: readonly string[], at: number, want: readonly string[]): boolean {
  if (at + want.length > list.length) return false
  for (let i = 0; i < want.length; i++) if (list[at + i] !== want[i]) return false
  return true
}

/**
 * The output's ordinary lines are in both files, so walking them keeps a
 * cursor in step with the side file; each section is then looked up from that
 * cursor. A section that cannot be found yields an empty range where it should
 * be, which still gives the pane somewhere to scroll to.
 */
export function locateSections(
  side: readonly string[],
  lines: readonly string[],
  blocks: readonly ConflictBlock[],
  section: (block: ConflictBlock) => readonly string[],
): LineRange[] {
  const ranges: LineRange[] = []
  let cursor = 0
  let walked = -1
  for (const block of blocks) {
    for (let i = walked + 1; i < block.start; i++) if (side[cursor] === lines[i]) cursor++
    walked = block.end
    const want = section(block)
    let at = startsWith(side, cursor, want) ? cursor : -1
    for (let i = cursor + 1; at < 0 && i + want.length <= side.length; i++) {
      if (startsWith(side, i, want)) at = i
    }
    if (at < 0) ranges.push({ start: cursor, end: cursor })
    else {
      ranges.push({ start: at, end: at + want.length })
      cursor = at + want.length
    }
  }
  return ranges
}
