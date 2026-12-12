import type { DiffLine, LineSelection } from '@opengit/core'
import { formatRange, type DiffModel, type HunkModel, type Side } from './diffModel'
import type { DiffLayout } from './diffTypes'

/** A changed line targeted by pointer hover or right-click; `hunk` is `HunkModel.index`. */
export interface HoveredLine {
  hunk: number
  line: number
  side: Side
}

/** Result of resolving what a right-click inside a diff row should act on. */
export interface ContextTarget {
  kind: 'selection' | 'line' | 'hunk' | 'none'
  lineSelections: LineSelection[]
  lineCount: number
  highlightLine: HoveredLine | null
  hunkSource: number
  copyText: string
}

/**
 * The changed line under the pointer on `row` of `hunk`.
 * In split layout, only the side under the pointer matches (vacant/context cells return null);
 * in inline layout, whichever changed line the row holds matches from either gutter or code cell.
 */
export function hoveredLineAt(hunk: HunkModel, row: number, side: Side | null, layout: DiffLayout): HoveredLine | null {
  if (hunk.source < 0) return null
  const model = hunk.rows[row]
  if (!model) return null
  const lines = hunk.hunk.lines
  if (layout === 'split') {
    if (side === 'old' && model.old >= 0 && lines[model.old]?.type === 'delete') {
      return { hunk: hunk.index, line: model.old, side: 'old' }
    }
    if (side === 'new' && model.new >= 0 && lines[model.new]?.type === 'insert') {
      return { hunk: hunk.index, line: model.new, side: 'new' }
    }
    return null
  }
  if (model.old >= 0 && lines[model.old]?.type === 'delete') {
    return { hunk: hunk.index, line: model.old, side: 'old' }
  }
  if (model.new >= 0 && lines[model.new]?.type === 'insert') {
    return { hunk: hunk.index, line: model.new, side: 'new' }
  }
  return null
}

/**
 * Converts a `DiffView` selection (keyed by `HunkModel.index`) into `LineSelection[]`
 * keyed by `HunkModel.source` in display order, skipping inter-hunk unchanged segments.
 */
export function selectionToLineSelections(
  model: DiffModel,
  selection: ReadonlyMap<number, ReadonlySet<number>>,
): LineSelection[] {
  const out: LineSelection[] = []
  for (const hunk of model.hunks) {
    if (hunk.source < 0) continue
    const picked = selection.get(hunk.index)
    if (!picked || picked.size === 0) continue
    const lines = [...picked].sort((a, b) => a - b)
    out.push({ hunk: hunk.source, lines })
  }
  return out
}

/** Text of all picked lines in `selection`, in display order, joined by newlines. */
export function selectedLinesText(model: DiffModel, selection: ReadonlyMap<number, ReadonlySet<number>>): string {
  const texts: string[] = []
  for (const hunk of model.hunks) {
    if (hunk.source < 0) continue
    const picked = selection.get(hunk.index)
    if (!picked || picked.size === 0) continue
    for (const index of [...picked].sort((a, b) => a - b)) {
      const line = hunk.hunk.lines[index]
      if (line) texts.push(line.text)
    }
  }
  return texts.join('\n')
}

function lineAtCell(hunk: HunkModel, row: number, side: Side | null, layout: DiffLayout): DiffLine | null {
  const model = hunk.rows[row]
  if (!model) return null
  const lines = hunk.hunk.lines
  if (layout === 'split') {
    if (side === 'old') return model.old >= 0 ? (lines[model.old] ?? null) : null
    if (side === 'new') return model.new >= 0 ? (lines[model.new] ?? null) : null
    return null
  }
  const index = model.old >= 0 ? model.old : model.new
  return index >= 0 ? (lines[index] ?? null) : null
}

/**
 * Resolves what a right-click on `(hunk, row, side)` targets:
 * - if the clicked changed line is inside the current selection, targets the whole selection;
 * - if the clicked line is an unselected changed line, targets just that single line;
 * - otherwise (context or vacant cell), targets only the hunk (if any) and copies the cell's line text.
 */
export function resolveContextTarget(
  model: DiffModel,
  selection: ReadonlyMap<number, ReadonlySet<number>>,
  hunk: HunkModel,
  row: number,
  side: Side | null,
  layout: DiffLayout,
): ContextTarget {
  const under = hoveredLineAt(hunk, row, side, layout)
  const clickedLine = lineAtCell(hunk, row, side, layout)

  if (under && selection.get(hunk.index)?.has(under.line)) {
    const lineSelections = selectionToLineSelections(model, selection)
    const lineCount = lineSelections.reduce((sum, item) => sum + item.lines.length, 0)
    return {
      kind: lineCount > 1 ? 'selection' : 'line',
      lineSelections,
      lineCount,
      highlightLine: null,
      hunkSource: hunk.source,
      copyText: selectedLinesText(model, selection),
    }
  }

  if (under) {
    return {
      kind: 'line',
      lineSelections: [{ hunk: hunk.source, lines: [under.line] }],
      lineCount: 1,
      highlightLine: under,
      hunkSource: hunk.source,
      copyText: hunk.hunk.lines[under.line]?.text ?? '',
    }
  }

  return {
    kind: hunk.source >= 0 ? 'hunk' : 'none',
    lineSelections: [],
    lineCount: 0,
    highlightLine: null,
    hunkSource: hunk.source,
    copyText: clickedLine?.text ?? '',
  }
}

// ---------------------------------------------------------------------------
// Native character-level DOM selection helpers
// ---------------------------------------------------------------------------

/** Structural equality for hunk->line-index maps, avoiding redundant React state updates. */
export function sameSelection(
  a: ReadonlyMap<number, ReadonlySet<number>>,
  b: ReadonlyMap<number, ReadonlySet<number>>,
): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const [hunk, setA] of a) {
    const setB = b.get(hunk)
    if (!setB || setA.size !== setB.size) return false
    for (const line of setA) {
      if (!setB.has(line)) return false
    }
  }
  return true
}

function contentNodeCount(cell: Element): number {
  const count = cell.childNodes.length
  return cell.lastElementChild?.classList.contains('og-diff__eof') ? count - 1 : count
}

function cellTextLength(cell: Element, limit: number): number {
  let len = 0
  for (let i = 0; i < limit; i++) {
    len += cell.childNodes[i]?.textContent?.length ?? 0
  }
  return len
}

function isInsideEofNote(node: Node): boolean {
  const el = node instanceof Element ? node : node.parentElement
  return el?.closest('.og-diff__eof') !== null
}

function codeContentRoot(cell: Element): Element {
  return cell.firstElementChild?.classList.contains('og-diff__code-inner') ? cell.firstElementChild : cell
}

/**
 * Clamps `range` to the code content of `cell` (excluding any trailing `.og-diff__eof` badge),
 * returning `null` when `range` does not meaningfully intersect `cell`'s characters.
 */
function clampedCellRange(cell: Element, range: Range): Range | null {
  const target = codeContentRoot(cell)
  if (range.collapsed || !range.intersectsNode(target)) return null
  const endChild = contentNodeCount(target)
  const startsInside = target.contains(range.startContainer)
  const endsInside = target.contains(range.endContainer)
  const sub = target.ownerDocument.createRange()

  if (startsInside) {
    if (isInsideEofNote(range.startContainer)) sub.setStart(target, endChild)
    else sub.setStart(range.startContainer, range.startOffset)
  } else {
    sub.setStart(target, 0)
  }

  if (endsInside) {
    if (isInsideEofNote(range.endContainer)) sub.setEnd(target, endChild)
    else sub.setEnd(range.endContainer, range.endOffset)
  } else {
    sub.setEnd(target, endChild)
  }

  if (!startsInside && !endsInside) return sub
  if (startsInside && endsInside) return sub.collapsed ? null : sub
  if (startsInside) return !sub.collapsed || cellTextLength(target, endChild) === 0 ? sub : null
  return !sub.collapsed ? sub : null
}

/** True when `range` spans at least one character of `cell` (or `cell` is interior to `range`). */
export function cellIntersectsRange(cell: Element, range: Range): boolean {
  return clampedCellRange(cell, range) !== null
}

function extractDomLines(
  contentEl: Element,
  range: Range,
  selectSide: Side | null,
  includeContext: boolean,
): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>()
  if (range.collapsed) return out
  for (const cell of contentEl.querySelectorAll('.og-diff__code[data-hunk][data-line]')) {
    if (!includeContext && cell.getAttribute('data-line-type') === 'context') continue
    if (selectSide !== null && cell.getAttribute('data-side') !== selectSide) continue
    if (!cellIntersectsRange(cell, range)) continue
    const hunk = Number(cell.getAttribute('data-hunk'))
    const line = Number(cell.getAttribute('data-line'))
    if (Number.isNaN(hunk) || Number.isNaN(line) || line < 0) continue
    let set = out.get(hunk)
    if (!set) {
      set = new Set<number>()
      out.set(hunk, set)
    }
    set.add(line)
  }
  return out
}

/** Changed lines (keyed by `HunkModel.index` -> `lineIndex`) touched by `range` inside `contentEl`. */
export function extractDomSelection(contentEl: Element, range: Range, selectSide: Side | null): Map<number, Set<number>> {
  return extractDomLines(contentEl, range, selectSide, false)
}

/** All lines including context (keyed by `HunkModel.index` -> `lineIndex`) touched by `range` inside `contentEl`. */
export function extractDomTouchedLines(contentEl: Element, range: Range, selectSide: Side | null): Map<number, Set<number>> {
  return extractDomLines(contentEl, range, selectSide, true)
}

/** Pure code text and optional sub-line 1-based inclusive column bounds covered by `range` inside `contentEl`. */
export interface DomSelectionDetails {
  text: string
  startColumn?: number
  endColumn?: number
}

interface CellSelectionSpan {
  startOffset: number
  endOffset: number
  fullLength: number
  partLength: number
}

/** Pure code text and partial-line column bounds covered by `range` inside `contentEl`. */
export function extractDomSelectionDetails(contentEl: Element, range: Range, selectSide: Side | null): DomSelectionDetails {
  if (range.collapsed) return { text: '' }
  const lines: string[] = []
  let first: CellSelectionSpan | null = null
  let last: CellSelectionSpan | null = null
  let cellCount = 0

  for (const cell of contentEl.querySelectorAll('.og-diff__code[data-hunk][data-line]')) {
    if (selectSide !== null && cell.getAttribute('data-side') !== selectSide) continue
    const sub = clampedCellRange(cell, range)
    if (!sub) continue
    const target = codeContentRoot(cell)
    const part = sub.toString()
    lines.push(part)

    const fullLength = cellTextLength(target, contentNodeCount(target))
    const prefix = target.ownerDocument.createRange()
    prefix.setStart(target, 0)
    prefix.setEnd(sub.startContainer, sub.startOffset)
    const startOffset = prefix.toString().length
    const span: CellSelectionSpan = {
      startOffset,
      endOffset: startOffset + part.length,
      fullLength,
      partLength: part.length,
    }
    if (!first) first = span
    last = span
    cellCount++
  }

  const text = lines.join('\n')
  if (!first || !last) return { text }

  const isPartial =
    cellCount === 1
      ? first.partLength > 0 && (first.startOffset > 0 || first.endOffset < first.fullLength)
      : last.endOffset > 0 && (first.startOffset > 0 || last.endOffset < last.fullLength)

  if (!isPartial) return { text }
  return {
    text,
    startColumn: first.startOffset + 1,
    endColumn: last.endOffset,
  }
}

/** Pure code text covered by `range` inside `contentEl`, excluding gutters, hunk headers, and opposite split side. */
export function extractDomSelectedText(contentEl: Element, range: Range, selectSide: Side | null): string {
  return extractDomSelectionDetails(contentEl, range, selectSide).text
}

/** Structured highlight + surrounding context extracted from a `DiffView` for agent chat. */
export interface DiffChatSelection {
  selectedText: string
  side: 'old' | 'new' | 'both'
  oldStartLine?: number
  oldEndLine?: number
  newStartLine?: number
  newEndLine?: number
  startColumn?: number
  endColumn?: number
  surroundingDiff: string
  section?: string
}

const DIFF_CHAT_CONTEXT_RADIUS = 12

/** Build a `DiffChatSelection` from touched lines across one or more hunks. */
export function buildDiffChatSelection(
  model: DiffModel,
  touched: ReadonlyMap<number, ReadonlySet<number>>,
  selectedText: string,
  sideFilter: Side | null,
  columns?: { startColumn?: number; endColumn?: number },
): DiffChatSelection | null {
  let oldStartLine: number | undefined
  let oldEndLine: number | undefined
  let newStartLine: number | undefined
  let newEndLine: number | undefined
  let section: string | undefined
  let sawDelete = false
  let sawInsert = false
  let sawContext = false
  let firstLine: DiffLine | undefined
  let lastLine: DiffLine | undefined
  const fallbackTexts: string[] = []
  const hunkBlocks: string[] = []
  const numWidth = Math.max(2, model.columns.digits)

  for (const hunk of model.hunks) {
    const picked = touched.get(hunk.index)
    if (!picked || picked.size === 0) continue
    const sorted = [...picked].filter((idx) => idx >= 0 && idx < hunk.hunk.lines.length).sort((a, b) => a - b)
    if (sorted.length === 0) continue

    if (!section && hunk.hunk.section) section = hunk.hunk.section

    for (const idx of sorted) {
      const line = hunk.hunk.lines[idx]!
      if (!firstLine) firstLine = line
      lastLine = line
      fallbackTexts.push(line.text)
      if (line.type === 'delete') sawDelete = true
      else if (line.type === 'insert') sawInsert = true
      else sawContext = true

      if (sideFilter !== 'new' && line.oldLineNumber !== null) {
        oldStartLine = oldStartLine === undefined ? line.oldLineNumber : Math.min(oldStartLine, line.oldLineNumber)
        oldEndLine = oldEndLine === undefined ? line.oldLineNumber : Math.max(oldEndLine, line.oldLineNumber)
      }
      if (sideFilter !== 'old' && line.newLineNumber !== null) {
        newStartLine = newStartLine === undefined ? line.newLineNumber : Math.min(newStartLine, line.newLineNumber)
        newEndLine = newEndLine === undefined ? line.newLineNumber : Math.max(newEndLine, line.newLineNumber)
      }
    }

    const minIdx = Math.max(0, sorted[0]! - DIFF_CHAT_CONTEXT_RADIUS)
    const maxIdx = Math.min(hunk.hunk.lines.length - 1, sorted[sorted.length - 1]! + DIFF_CHAT_CONTEXT_RADIUS)
    const blockLines: string[] = []
    if (hunk.source >= 0) {
      const header = `@@ -${formatRange(hunk.hunk.oldStart, hunk.hunk.oldLines)} +${formatRange(hunk.hunk.newStart, hunk.hunk.newLines)} @@`
      blockLines.push(hunk.hunk.section ? `${header} ${hunk.hunk.section}` : header)
    }
    for (let idx = minIdx; idx <= maxIdx; idx++) {
      const line = hunk.hunk.lines[idx]!
      const oldNum = line.oldLineNumber !== null ? String(line.oldLineNumber).padStart(numWidth) : ' '.repeat(numWidth)
      const newNum = line.newLineNumber !== null ? String(line.newLineNumber).padStart(numWidth) : ' '.repeat(numWidth)
      const prefix = line.type === 'insert' ? '+' : line.type === 'delete' ? '-' : ' '
      const marker = picked.has(idx) ? '>' : ' '
      blockLines.push(`${marker} ${oldNum} ${newNum} |${prefix}${line.text}`)
    }
    hunkBlocks.push(blockLines.join('\n'))
  }

  if (hunkBlocks.length === 0) return null

  const text = selectedText || fallbackTexts.join('\n')
  const side: DiffChatSelection['side'] =
    sideFilter === 'old' || sideFilter === 'new'
      ? sideFilter
      : sawDelete && !sawInsert && !sawContext
        ? 'old'
        : sawInsert && !sawDelete && !sawContext
          ? 'new'
          : oldStartLine !== undefined && newStartLine !== undefined
            ? 'both'
            : oldStartLine !== undefined
              ? 'old'
              : 'new'

  const primaryUsesNew = newStartLine !== undefined
  const primaryStartLine = primaryUsesNew ? newStartLine : oldStartLine
  const primaryEndLine = (primaryUsesNew ? newEndLine : oldEndLine) ?? primaryStartLine
  const hasConsistentEndpoints = Boolean(
    firstLine &&
      lastLine &&
      (primaryUsesNew
        ? firstLine.newLineNumber !== null && lastLine.newLineNumber !== null
        : firstLine.oldLineNumber !== null && lastLine.oldLineNumber !== null),
  )
  const includeColumns =
    columns?.startColumn !== undefined &&
    columns?.endColumn !== undefined &&
    primaryStartLine !== undefined &&
    hasConsistentEndpoints &&
    (primaryStartLine !== primaryEndLine || columns.startColumn <= columns.endColumn)

  return {
    selectedText: text,
    side,
    ...(oldStartLine !== undefined ? { oldStartLine, oldEndLine } : {}),
    ...(newStartLine !== undefined ? { newStartLine, newEndLine } : {}),
    ...(includeColumns ? { startColumn: columns!.startColumn, endColumn: columns!.endColumn } : {}),
    surroundingDiff: hunkBlocks.join('\n...\n'),
    ...(section ? { section } : {}),
  }
}

/** Resolve a single row under the pointer into touched lines for "Add to chat". */
export function resolveRowChatTarget(
  hunk: HunkModel,
  row: number,
  side: Side | null,
  layout: DiffLayout,
): { touched: Map<number, Set<number>>; selectedText: string; sideFilter: Side | null } {
  const rowModel = hunk.rows[row]
  const touched = new Map<number, Set<number>>()
  if (!rowModel) return { touched, selectedText: '', sideFilter: null }

  let lineIndex = -1
  let sideFilter: Side | null = null
  if (layout === 'split') {
    if (side === 'old' && rowModel.old >= 0) {
      lineIndex = rowModel.old
      sideFilter = 'old'
    } else if (side === 'new' && rowModel.new >= 0) {
      lineIndex = rowModel.new
      sideFilter = 'new'
    } else if (rowModel.old >= 0) {
      lineIndex = rowModel.old
      sideFilter = 'old'
    } else if (rowModel.new >= 0) {
      lineIndex = rowModel.new
      sideFilter = 'new'
    }
  } else {
    lineIndex = rowModel.old >= 0 ? rowModel.old : rowModel.new
  }

  if (lineIndex < 0) return { touched, selectedText: '', sideFilter }
  touched.set(hunk.index, new Set([lineIndex]))
  return { touched, selectedText: hunk.hunk.lines[lineIndex]?.text ?? '', sideFilter }
}
