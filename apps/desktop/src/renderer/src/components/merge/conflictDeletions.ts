/**
 * Summarizes which base lines were deleted on each side of a conflict block,
 * so the Output editor can distinguish intentional deletions from empty additions.
 */
import { diffArrays } from 'diff'
import type { ConflictBlock } from '@opengit/core'

const DIFF_TIMEOUT_MS = 50

export interface SideDeletionInfo {
  /** Whether this side of the conflict block has zero lines. */
  empty: boolean
  /** Base lines deleted by this side within the conflict block. */
  deletedLines: string[]
}

export interface ConflictDeletionInfo {
  ours: SideDeletionInfo
  theirs: SideDeletionInfo
}

function collectKeptBaseIndices(base: readonly string[], other: readonly string[]): Set<number> {
  const kept = new Set<number>()
  const parts = diffArrays([...base], [...other], { timeout: DIFF_TIMEOUT_MS })
  if (!parts) return kept
  let bIdx = 0
  for (const part of parts) {
    if (!part.added && !part.removed) {
      for (let k = 0; k < part.value.length; k++) {
        kept.add(bIdx + k)
      }
      bIdx += part.value.length
    } else if (part.removed) {
      bIdx += part.value.length
    }
  }
  return kept
}

/**
 * Summarize lines present in `base` that were deleted on `side`.
 * A 1:1 replacement in `side` is treated as a modification rather than a deletion;
 * when `side` replaces a longer base run with fewer lines, any extra base lines
 * kept by `other` are reported as deleted.
 */
export function summarizeSideDeletions(
  base: readonly string[] | null,
  side: readonly string[],
  other: readonly string[],
): SideDeletionInfo {
  if (!base || base.length === 0) {
    return { empty: side.length === 0, deletedLines: [] }
  }
  if (side.length === 0) {
    return { empty: true, deletedLines: [...base] }
  }

  const parts = diffArrays([...base], [...side], { timeout: DIFF_TIMEOUT_MS })
  if (!parts) {
    return { empty: false, deletedLines: [] }
  }

  const deletedLines: string[] = []
  let otherKept: Set<number> | null = null
  let bIdx = 0

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    if (!part.added && !part.removed) {
      bIdx += part.value.length
      continue
    }
    if (part.added) continue

    const next = parts[i + 1]
    if (next?.added) {
      if (part.value.length > next.value.length) {
        otherKept ??= collectKeptBaseIndices(base, other)
        for (let k = 0; k < part.value.length; k++) {
          if (otherKept.has(bIdx + k)) {
            deletedLines.push(part.value[k]!)
          }
        }
      }
      bIdx += part.value.length
      i++
      continue
    }

    for (const line of part.value) {
      deletedLines.push(line)
    }
    bIdx += part.value.length
  }

  return { empty: false, deletedLines }
}

/** Summarize deleted base lines for both sides of a conflict block. */
export function summarizeConflictDeletions(
  block: ConflictBlock,
  base: readonly string[] | null,
): ConflictDeletionInfo {
  const effectiveBase = block.base ?? base
  return {
    ours: summarizeSideDeletions(effectiveBase, block.ours, block.theirs),
    theirs: summarizeSideDeletions(effectiveBase, block.theirs, block.ours),
  }
}
