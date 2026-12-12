import type { ConflictBlock } from '@opengit/core'
import type { LineRange } from './sideRanges'

export type MergePane = 'ours' | 'theirs' | 'base' | 'output'

/** Highlighted lines and surrounding conflict context extracted from `MergeTool` for agent chat. */
export interface MergeChatSelection {
  pane: MergePane
  startLine: number
  endLine: number
  startColumn?: number
  endColumn?: number
  selectedText: string
  surroundingDiff: string
}

const SURROUNDING_RADIUS = 12
const NEARBY_CONFLICT_MARGIN = 15
const MAX_CONFLICT_SIDE_LINES = 80

function formatSideLines(title: string, sideLines: readonly string[]): string {
  const truncated = sideLines.length > MAX_CONFLICT_SIDE_LINES
  const shown = truncated ? sideLines.slice(0, MAX_CONFLICT_SIDE_LINES) : sideLines
  const body = shown.length > 0 ? shown.join('\n') : '(empty)'
  const suffix = truncated ? `\n… (${sideLines.length - MAX_CONFLICT_SIDE_LINES} more lines)` : ''
  return `${title}:\n${body}${suffix}`
}

/** Find an unresolved conflict block overlapping or within 15 lines of `[startLine, endLine]` (1-based). */
export function findRelevantConflictBlock({
  pane,
  startLine,
  endLine,
  blocks,
  oursRanges,
  theirsRanges,
  baseRanges,
}: {
  pane: MergePane
  startLine: number
  endLine: number
  blocks: readonly ConflictBlock[]
  oursRanges?: readonly LineRange[]
  theirsRanges?: readonly LineRange[]
  baseRanges?: readonly LineRange[]
}): ConflictBlock | undefined {
  if (blocks.length === 0) return undefined
  const selStart = Math.max(0, startLine - 1)
  const selEnd = Math.max(selStart, endLine - 1)
  let best: ConflictBlock | undefined
  let bestDistance = Number.POSITIVE_INFINITY

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!
    let rangeStart: number
    let rangeEnd: number
    if (pane === 'output') {
      rangeStart = block.start
      rangeEnd = block.end
    } else {
      const range = pane === 'ours' ? oursRanges?.[i] : pane === 'theirs' ? theirsRanges?.[i] : baseRanges?.[i]
      if (!range) continue
      rangeStart = range.start
      rangeEnd = Math.max(range.start, range.end - 1)
    }

    if (rangeStart - NEARBY_CONFLICT_MARGIN <= selEnd && rangeEnd + NEARBY_CONFLICT_MARGIN >= selStart) {
      const distance = selEnd < rangeStart ? rangeStart - selEnd : selStart > rangeEnd ? selStart - rangeEnd : 0
      if (distance < bestDistance) {
        bestDistance = distance
        best = block
        if (distance === 0) break
      }
    }
  }

  return best
}

/** Build a `MergeChatSelection` with line-numbered surrounding context and optional conflict comparison. */
export function buildMergeChatSelection({
  pane,
  label,
  lines,
  startLine,
  endLine,
  startColumn,
  endColumn,
  selectedText,
  conflictBlock,
  labels,
}: {
  pane: MergePane
  label: string
  lines: readonly string[]
  startLine: number
  endLine: number
  startColumn?: number
  endColumn?: number
  selectedText: string
  conflictBlock?: ConflictBlock
  labels?: { ours: string; theirs: string }
}): MergeChatSelection {
  const hasColumns =
    startColumn !== undefined &&
    endColumn !== undefined &&
    (startLine !== endLine || startColumn <= endColumn)
  if (lines.length === 0) {
    return {
      pane,
      startLine: 1,
      endLine: 1,
      ...(hasColumns ? { startColumn, endColumn } : {}),
      selectedText,
      surroundingDiff: '',
    }
  }

  const clampedStart = Math.max(1, Math.min(startLine, lines.length))
  const clampedEnd = Math.max(clampedStart, Math.min(endLine, lines.length))
  const winStart = Math.max(1, clampedStart - SURROUNDING_RADIUS)
  const winEnd = Math.min(lines.length, clampedEnd + SURROUNDING_RADIUS)
  const width = String(winEnd).length
  const contextLines: string[] = [`${pane} (${label}) lines ${winStart}-${winEnd}:`]
  for (let lineNo = winStart; lineNo <= winEnd; lineNo++) {
    const marker = lineNo >= clampedStart && lineNo <= clampedEnd ? '>' : ' '
    contextLines.push(`${marker} ${String(lineNo).padStart(width)} | ${lines[lineNo - 1] ?? ''}`)
  }

  const sections = [contextLines.join('\n')]
  if (conflictBlock) {
    const sideBlocks = [
      formatSideLines(`Ours (${labels?.ours ?? 'ours'})`, conflictBlock.ours),
      ...(conflictBlock.base !== null ? [formatSideLines('Base', conflictBlock.base)] : []),
      formatSideLines(`Theirs (${labels?.theirs ?? 'theirs'})`, conflictBlock.theirs),
    ]
    sections.push(`Conflict comparison:\n${sideBlocks.join('\n\n')}`)
  }

  const fallbackText = lines.slice(clampedStart - 1, clampedEnd).join('\n')
  return {
    pane,
    startLine: clampedStart,
    endLine: clampedEnd,
    ...(hasColumns ? { startColumn, endColumn } : {}),
    selectedText: selectedText || fallbackText,
    surroundingDiff: sections.join('\n\n'),
  }
}
