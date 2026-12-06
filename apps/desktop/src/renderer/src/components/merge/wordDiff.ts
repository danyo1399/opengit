/**
 * Word-level change ranges for aligned Ours/Theirs rows and unresolved conflict
 * blocks in the Output editor, reusing `@opengit/core`'s `wordChanges`.
 */
import { wordChanges, type ConflictBlock, type WordChange } from '@opengit/core'
import { alignSides, type SideAlignment } from './sideAlignment'

const MAX_CONFLICT_WORD_DIFF_LINES = 2000

export interface WordSpan {
  start: number
  end: number
  side: 'ours' | 'theirs'
}

export interface SideWordDiffCache {
  ours: (row: number) => readonly WordSpan[] | undefined
  theirs: (row: number) => readonly WordSpan[] | undefined
}

function spansFromChanges(changes: readonly WordChange[], side: 'ours' | 'theirs'): WordSpan[] {
  const spans: WordSpan[] = []
  let offset = 0
  for (const change of changes) {
    const end = offset + change.text.length
    if ((change.removed || change.added) && end > offset) {
      const prev = spans[spans.length - 1]
      if (prev && prev.end === offset) {
        prev.end = end
      } else {
        spans.push({ start: offset, end, side })
      }
    }
    offset = end
  }
  return spans
}

/**
 * Lazy per-row word-diff cache for aligned Ours and Theirs panes.
 * Returns stable span array references per row to preserve `TokenRow` memoization.
 */
export function createSideWordDiffCache(
  oursLines: readonly string[] | null,
  theirsLines: readonly string[] | null,
  alignment: SideAlignment,
): SideWordDiffCache {
  const cache = new Map<number, { ours?: readonly WordSpan[]; theirs?: readonly WordSpan[] }>()

  const getEntry = (row: number) => {
    let entry = cache.get(row)
    if (entry) return entry

    const o = alignment.oursRowToLine[row] ?? -1
    const t = alignment.theirsRowToLine[row] ?? -1
    if (!oursLines || !theirsLines || o < 0 || t < 0 || oursLines[o] === theirsLines[t]) {
      entry = {}
      cache.set(row, entry)
      return entry
    }

    const diff = wordChanges(oursLines[o]!, theirsLines[t]!)
    const oursSpans = spansFromChanges(diff.old, 'ours')
    const theirsSpans = spansFromChanges(diff.new, 'theirs')
    entry = {
      ours: oursSpans.length > 0 ? oursSpans : undefined,
      theirs: theirsSpans.length > 0 ? theirsSpans : undefined,
    }
    cache.set(row, entry)
    return entry
  }

  return {
    ours: (row: number) => getEntry(row).ours,
    theirs: (row: number) => getEntry(row).theirs,
  }
}

/**
 * Compute word-diff spans keyed by 0-based Output line index for all
 * unresolved conflict blocks.
 */
export function computeConflictWordSpans(blocks: readonly ConflictBlock[]): ReadonlyMap<number, readonly WordSpan[]> {
  const byLine = new Map<number, readonly WordSpan[]>()

  for (const block of blocks) {
    if (
      block.ours.length === 0 ||
      block.theirs.length === 0 ||
      block.ours.length + block.theirs.length > MAX_CONFLICT_WORD_DIFF_LINES
    ) {
      continue
    }

    const sepLine = block.start + 1 + block.ours.length + (block.base !== null ? 1 + block.base.length : 0)
    const alignment = alignSides(block.ours, block.theirs)

    for (let r = 0; r < alignment.rowCount; r++) {
      const o = alignment.oursRowToLine[r]!
      const t = alignment.theirsRowToLine[r]!
      if (o < 0 || t < 0) continue

      const oursLine = block.ours[o]!
      const theirsLine = block.theirs[t]!
      if (oursLine === theirsLine) continue

      const diff = wordChanges(oursLine, theirsLine)
      const oursSpans = spansFromChanges(diff.old, 'ours')
      const theirsSpans = spansFromChanges(diff.new, 'theirs')
      if (oursSpans.length > 0) byLine.set(block.start + 1 + o, oursSpans)
      if (theirsSpans.length > 0) byLine.set(sepLine + 1 + t, theirsSpans)
    }
  }

  return byLine
}
