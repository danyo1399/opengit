/**
 * Where a conflict's lines sit in one side's own file, so the side pane can
 * highlight and scroll to them.
 */
import { diffArrays } from 'diff'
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

/**
 * Locate each conflict block's corresponding range in the common ancestor (`base`) file,
 * working whether or not git emitted `diff3` (`|||||||`) base sections in the conflict markers.
 */
export function locateBaseSections(
  baseLines: readonly string[],
  originalLines: readonly string[],
  blocks: readonly ConflictBlock[],
): LineRange[] {
  if (blocks.length === 0) return []
  if (blocks.every((block) => block.base !== null)) {
    return locateSections(baseLines, originalLines, blocks, (block) => block.base ?? [])
  }

  const origSeq: Array<string | symbol> = []
  const sentinelToIndex = new Map<symbol, number>()
  let cursor = 0
  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx]!
    for (let i = cursor; i < block.start; i++) origSeq.push(originalLines[i]!)
    const sym = Symbol(String(idx))
    sentinelToIndex.set(sym, idx)
    origSeq.push(sym)
    cursor = block.end + 1
  }
  for (let i = cursor; i < originalLines.length; i++) origSeq.push(originalLines[i]!)

  const parts = diffArrays<string | symbol>(origSeq, baseLines as string[])
  const ranges: Array<{ index: number; start: number; end: number }> = []
  const pending: Array<{ index: number; start: number }> = []
  let baseIdx = 0
  let lastMatchedBase = -1

  for (const part of parts) {
    if (!part.added && !part.removed) {
      for (const item of pending) {
        ranges.push({ index: item.index, start: item.start, end: baseIdx })
      }
      pending.length = 0
      baseIdx += part.value.length
      lastMatchedBase = baseIdx - 1
    } else if (part.removed) {
      for (const item of part.value) {
        if (typeof item === 'symbol') {
          pending.push({ index: sentinelToIndex.get(item)!, start: lastMatchedBase + 1 })
        }
      }
    } else {
      baseIdx += part.value.length
    }
  }

  for (const item of pending) {
    ranges.push({ index: item.index, start: item.start, end: baseLines.length })
  }

  return ranges
    .sort((a, b) => a.index - b.index)
    .map(({ start, end }) => ({
      start: Math.max(0, Math.min(start, baseLines.length)),
      end: Math.max(Math.max(0, Math.min(start, baseLines.length)), Math.min(end, baseLines.length)),
    }))
}
