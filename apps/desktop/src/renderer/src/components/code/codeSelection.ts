export interface TextPoint {
  line: number
  column: number
}

export interface TextSelection {
  anchor: TextPoint
  focus: TextPoint
}

export interface LineSelectionSlice {
  start: number
  end: number
  /** True when the line's trailing newline is also part of the selection. */
  fullLine: boolean
}

export function clampPoint(point: TextPoint, lines: readonly string[]): TextPoint {
  if (lines.length === 0) return { line: 0, column: 0 }
  const line = Math.max(0, Math.min(lines.length - 1, Math.floor(point.line)))
  const column = Math.max(0, Math.min(lines[line]!.length, Math.floor(point.column)))
  return { line, column }
}

export function clampSelection(selection: TextSelection, lines: readonly string[]): TextSelection {
  return {
    anchor: clampPoint(selection.anchor, lines),
    focus: clampPoint(selection.focus, lines),
  }
}

export function comparePoints(a: TextPoint, b: TextPoint): number {
  if (a.line !== b.line) return a.line - b.line
  return a.column - b.column
}

export function normalizeSelection(selection: TextSelection): { start: TextPoint; end: TextPoint } {
  return comparePoints(selection.anchor, selection.focus) <= 0
    ? { start: selection.anchor, end: selection.focus }
    : { start: selection.focus, end: selection.anchor }
}

export function isSelectionEmpty(selection: TextSelection | null | undefined): boolean {
  if (!selection) return true
  return selection.anchor.line === selection.focus.line && selection.anchor.column === selection.focus.column
}

export function selectAllRange(lines: readonly string[]): TextSelection | null {
  if (lines.length === 0) return null
  const last = lines.length - 1
  return {
    anchor: { line: 0, column: 0 },
    focus: { line: last, column: lines[last]!.length },
  }
}

function charClass(ch: string): 'word' | 'space' | 'punct' {
  if (/[\p{L}\p{N}_$]/u.test(ch)) return 'word'
  if (/\s/.test(ch)) return 'space'
  return 'punct'
}

export function wordSelectionAt(lines: readonly string[], point: TextPoint): TextSelection | null {
  if (lines.length === 0) return null
  const clamped = clampPoint(point, lines)
  const text = lines[clamped.line]!
  if (text.length === 0) {
    return { anchor: { line: clamped.line, column: 0 }, focus: { line: clamped.line, column: 0 } }
  }
  const idx = Math.min(clamped.column, text.length - 1)
  const cls = charClass(text[idx]!)
  let start = idx
  while (start > 0 && charClass(text[start - 1]!) === cls) start--
  let end = idx + 1
  while (end < text.length && charClass(text[end]!) === cls) end++
  return {
    anchor: { line: clamped.line, column: start },
    focus: { line: clamped.line, column: end },
  }
}

export function lineSelectionAt(lines: readonly string[], line: number): TextSelection | null {
  if (lines.length === 0) return null
  const clamped = Math.max(0, Math.min(lines.length - 1, Math.floor(line)))
  if (clamped < lines.length - 1) {
    return {
      anchor: { line: clamped, column: 0 },
      focus: { line: clamped + 1, column: 0 },
    }
  }
  return {
    anchor: { line: clamped, column: 0 },
    focus: { line: clamped, column: lines[clamped]!.length },
  }
}

export function extractSelectedText(lines: readonly string[], selection: TextSelection | null | undefined): string {
  if (lines.length === 0 || !selection) return ''
  const clamped = clampSelection(selection, lines)
  if (isSelectionEmpty(clamped)) return ''
  const { start, end } = normalizeSelection(clamped)
  if (start.line === end.line) {
    return lines[start.line]!.slice(start.column, end.column)
  }
  const parts: string[] = [lines[start.line]!.slice(start.column)]
  for (let i = start.line + 1; i < end.line; i++) {
    parts.push(lines[i]!)
  }
  parts.push(lines[end.line]!.slice(0, end.column))
  return parts.join('\n')
}

export function selectionRangeForLine(
  lineIndex: number,
  lineLength: number,
  selection: TextSelection | null | undefined,
): LineSelectionSlice | null {
  if (!selection || isSelectionEmpty(selection)) return null
  const { start, end } = normalizeSelection(selection)
  if (lineIndex < start.line || lineIndex > end.line) return null
  if (start.line === end.line) {
    const s = Math.max(0, Math.min(lineLength, start.column))
    const e = Math.max(s, Math.min(lineLength, end.column))
    if (s === e) return null
    return { start: s, end: e, fullLine: false }
  }
  if (lineIndex === start.line) {
    const s = Math.max(0, Math.min(lineLength, start.column))
    return { start: s, end: lineLength, fullLine: true }
  }
  if (lineIndex < end.line) {
    return { start: 0, end: lineLength, fullLine: true }
  }
  const e = Math.max(0, Math.min(lineLength, end.column))
  if (e === 0) return null
  return { start: 0, end: e, fullLine: false }
}

export function isPlatformModKey(
  event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  os: string,
): boolean {
  return os === 'darwin'
    ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
    : event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
}
