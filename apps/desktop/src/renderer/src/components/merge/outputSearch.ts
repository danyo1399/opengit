/**
 * Search and line-jump helpers for the merge tool's Output editor.
 */
import { isBlockMarker } from './lineMarks'

export interface SearchMatch {
  /** 0-based line index. */
  line: number
  /** 0-based column start within the line (inclusive). */
  start: number
  /** 0-based column end within the line (exclusive). */
  end: number
  /** Character offset in the full `\n`-joined text. */
  offset: number
  /** Match length in characters. */
  length: number
}

export interface LineMatch {
  start: number
  end: number
  active: boolean
}

export interface SearchOptions {
  caseSensitive?: boolean
  wholeWord?: boolean
}

const MAX_MATCHES = 10_000
const WORD_CHAR = /[\p{L}\p{N}_]/u

function isWordBoundary(line: string, start: number, end: number): boolean {
  if (start > 0 && WORD_CHAR.test(line[start - 1]!)) return false
  if (end < line.length && WORD_CHAR.test(line[end]!)) return false
  return true
}

/** Find non-overlapping occurrences of `query` in `lines`, skipping hidden conflict-marker lines. */
export function findMatches(
  lines: readonly string[],
  query: string,
  options: SearchOptions = {},
  marks?: Uint8Array,
): SearchMatch[] {
  if (query.length === 0) return []
  const caseSensitive = options.caseSensitive ?? false
  const wholeWord = options.wholeWord ?? false
  const needle = caseSensitive ? query : query.toLowerCase()
  const matches: SearchMatch[] = []
  let lineOffset = 0

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!
    if (!marks || !isBlockMarker(marks[lineIdx]!)) {
      const haystack = caseSensitive ? line : line.toLowerCase()
      let from = 0
      while (from <= haystack.length - needle.length) {
        const at = haystack.indexOf(needle, from)
        if (at < 0) break
        const end = at + needle.length
        if (wholeWord && !isWordBoundary(line, at, end)) {
          from = at + 1
          continue
        }
        matches.push({
          line: lineIdx,
          start: at,
          end,
          offset: lineOffset + at,
          length: needle.length,
        })
        if (matches.length >= MAX_MATCHES) return matches
        from = end
      }
    }
    lineOffset += line.length + 1
  }

  return matches
}

/** Group matches by 0-based line index, flagging the active match. */
export function matchesByLine(matches: readonly SearchMatch[], activeIndex: number): Map<number, LineMatch[]> {
  const byLine = new Map<number, LineMatch[]>()
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i]!
    const list = byLine.get(match.line)
    const entry: LineMatch = { start: match.start, end: match.end, active: i === activeIndex }
    if (list) list.push(entry)
    else byLine.set(match.line, [entry])
  }
  return byLine
}

/** Index of the first match at or after `caretOffset`, wrapping to `0` if none. */
export function nearestMatchIndex(matches: readonly SearchMatch[], caretOffset: number): number {
  if (matches.length === 0) return -1
  const at = matches.findIndex((match) => match.offset >= caretOffset)
  return at >= 0 ? at : 0
}

/** Parse a `LINE` or `LINE:COL` (with optional leading `:`) into 0-based clamped coordinates. */
export function parseLineTarget(input: string, lineCount: number): { line: number; column: number } | null {
  const trimmed = input.trim().replace(/^:/, '')
  const match = /^(\d+)(?::(\d+))?$/.exec(trimmed)
  if (!match) return null
  const rawLine = Number(match[1])
  if (!Number.isSafeInteger(rawLine) || rawLine < 1) return null
  const rawCol = match[2] !== undefined ? Number(match[2]) : 1
  if (!Number.isSafeInteger(rawCol) || rawCol < 1) return null
  const maxLine = Math.max(0, lineCount - 1)
  return {
    line: Math.min(maxLine, rawLine - 1),
    column: Math.max(0, rawCol - 1),
  }
}

/** Character offset in `\n`-joined `lines` for a 0-based `(line, column)` position. */
export function offsetForPosition(lines: readonly string[], line: number, column = 0): number {
  if (lines.length === 0) return 0
  const clampedLine = Math.max(0, Math.min(line, lines.length - 1))
  let offset = 0
  for (let i = 0; i < clampedLine; i++) offset += lines[i]!.length + 1
  const clampedCol = Math.max(0, Math.min(column, lines[clampedLine]!.length))
  return offset + clampedCol
}
