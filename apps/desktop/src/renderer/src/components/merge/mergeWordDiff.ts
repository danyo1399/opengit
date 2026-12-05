/**
 * Word-level diff spans for conflicting lines between Ours and Theirs,
 * rendered in both side panes and inside unresolved Output conflict blocks.
 */
import { diffArrays } from 'diff'
import { wordChanges, type ConflictBlock } from '@opengit/core'
import type { LineRange } from './sideRanges'

export interface WordSpan {
  start: number
  end: number
  kind: 'ours' | 'theirs'
}

export interface ConflictWordDiff {
  /** Word spans keyed by 0-based line index in the Output editor. */
  output: Map<number, WordSpan[]>
  /** Word spans keyed by 0-based line index in the Ours side pane. */
  ours: Map<number, WordSpan[]>
  /** Word spans keyed by 0-based line index in the Theirs side pane. */
  theirs: Map<number, WordSpan[]>
}

const MAX_WORD_DIFF_LINE = 2000

function extractSpans(
  changes: readonly { text: string; added?: boolean; removed?: boolean }[],
  kind: 'ours' | 'theirs',
): WordSpan[] {
  const spans: WordSpan[] = []
  let offset = 0
  for (const part of changes) {
    const changed = kind === 'ours' ? Boolean(part.removed) : Boolean(part.added)
    const end = offset + part.text.length
    if (changed && end > offset) {
      const prev = spans[spans.length - 1]
      if (prev && prev.end === offset) {
        prev.end = end
      } else {
        spans.push({ start: offset, end, kind })
      }
    }
    offset = end
  }
  return spans
}

/**
 * Compute word-level diff spans for paired modified lines in every open conflict block.
 */
export function computeConflictWordSpans(
  blocks: readonly ConflictBlock[],
  oursRanges: readonly LineRange[],
  theirsRanges: readonly LineRange[],
): ConflictWordDiff {
  const output = new Map<number, WordSpan[]>()
  const ours = new Map<number, WordSpan[]>()
  const theirs = new Map<number, WordSpan[]>()

  for (let b = 0; b < blocks.length; b++) {
    const block = blocks[b]!
    if (block.ours.length === 0 || block.theirs.length === 0) continue

    const oursRange = oursRanges[b]
    const theirsRange = theirsRanges[b]
    const theirsOutputStart =
      block.start + 1 + block.ours.length + (block.base !== null ? 1 + block.base.length : 0) + 1

    const parts = diffArrays(block.ours as string[], block.theirs as string[])
    let oursOffset = 0
    let theirsOffset = 0

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      if (!part.added && !part.removed) {
        oursOffset += part.value.length
        theirsOffset += part.value.length
        continue
      }

      if (part.removed && i + 1 < parts.length && parts[i + 1]!.added) {
        const next = parts[i + 1]!
        const paired = Math.min(part.value.length, next.value.length)
        for (let k = 0; k < paired; k++) {
          const oldLine = part.value[k]!
          const newLine = next.value[k]!
          if (oldLine === newLine || oldLine.length > MAX_WORD_DIFF_LINE || newLine.length > MAX_WORD_DIFF_LINE) continue

          const diff = wordChanges(oldLine, newLine)
          const oldSpans = extractSpans(diff.old, 'ours')
          const newSpans = extractSpans(diff.new, 'theirs')

          if (oldSpans.length > 0) {
            output.set(block.start + 1 + oursOffset + k, oldSpans)
            if (oursRange && oursRange.start + oursOffset + k < oursRange.end) {
              ours.set(oursRange.start + oursOffset + k, oldSpans)
            }
          }
          if (newSpans.length > 0) {
            output.set(theirsOutputStart + theirsOffset + k, newSpans)
            if (theirsRange && theirsRange.start + theirsOffset + k < theirsRange.end) {
              theirs.set(theirsRange.start + theirsOffset + k, newSpans)
            }
          }
        }
        oursOffset += part.value.length
        theirsOffset += next.value.length
        i++
        continue
      }

      if (part.removed) oursOffset += part.value.length
      else if (part.added) theirsOffset += part.value.length
    }
  }

  return { output, ours, theirs }
}
