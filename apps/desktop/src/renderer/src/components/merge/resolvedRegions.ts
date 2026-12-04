/**
 * Locates where each resolved conflict block now sits in the output text,
 * so the editor can keep highlighting reviewed regions even after markers leave.
 */
import { diffArrays } from 'diff'
import type { ConflictBlock, ConflictParse } from '@opengit/core'

export interface ResolvedRegion {
  /** Original 0-based conflict slot index. */
  slot: number
  /** First line of the resolved region in the current output (inclusive). */
  start: number
  /** Line after the resolved region in the current output (exclusive). Equals `start` when resolved to 0 lines. */
  end: number
}

/**
 * Align the original parsed file (with conflict blocks replaced by sentinel symbols
 * for resolved slots) against the current output text to find the line span of each
 * resolved conflict.
 */
export function locateResolvedRegions(
  original: ConflictParse,
  currentText: string,
  currentBlocks: readonly ConflictBlock[],
  blockSlots: readonly number[],
): ResolvedRegion[] {
  const total = original.conflicts.length
  if (total === 0) return []

  const unresolvedBySlot = new Map<number, ConflictBlock>()
  for (let i = 0; i < currentBlocks.length; i++) {
    const slot = blockSlots[i]
    if (slot !== undefined && slot >= 0 && slot < total) {
      unresolvedBySlot.set(slot, currentBlocks[i]!)
    }
  }
  if (unresolvedBySlot.size === total) return []

  const split = currentText.split('\n')
  const contentLines = currentText === '' ? [] : currentText.endsWith('\n') ? split.slice(0, -1) : split

  const origSeq: Array<string | symbol> = []
  const sentinelToSlot = new Map<symbol, number>()
  let cursor = 0

  for (let slot = 0; slot < total; slot++) {
    const origBlock = original.conflicts[slot]!
    for (let i = cursor; i < origBlock.start; i++) {
      origSeq.push(original.lines[i]!)
    }
    const curBlock = unresolvedBySlot.get(slot)
    if (curBlock) {
      for (let i = curBlock.start; i <= curBlock.end; i++) {
        origSeq.push(contentLines[i]!)
      }
    } else {
      const sym = Symbol(String(slot))
      sentinelToSlot.set(sym, slot)
      origSeq.push(sym)
    }
    cursor = origBlock.end + 1
  }
  for (let i = cursor; i < original.lines.length; i++) {
    origSeq.push(original.lines[i]!)
  }

  const parts = diffArrays<string | symbol>(origSeq, contentLines)
  const regions: ResolvedRegion[] = []
  const pending: Array<{ slot: number; start: number }> = []
  let curIdx = 0
  let lastMatchedCur = -1

  for (const part of parts) {
    if (!part.added && !part.removed) {
      for (const item of pending) {
        regions.push({ slot: item.slot, start: item.start, end: curIdx })
      }
      pending.length = 0
      curIdx += part.value.length
      lastMatchedCur = curIdx - 1
    } else if (part.removed) {
      for (const item of part.value) {
        if (typeof item === 'symbol') {
          pending.push({ slot: sentinelToSlot.get(item)!, start: lastMatchedCur + 1 })
        }
      }
    } else {
      curIdx += part.value.length
    }
  }

  for (const item of pending) {
    regions.push({ slot: item.slot, start: item.start, end: contentLines.length })
  }

  const maxLine = contentLines.length
  return regions
    .map((region) => {
      const start = Math.max(0, Math.min(region.start, maxLine))
      const end = Math.max(start, Math.min(region.end, maxLine))
      return { slot: region.slot, start, end }
    })
    .sort((a, b) => a.slot - b.slot)
}
