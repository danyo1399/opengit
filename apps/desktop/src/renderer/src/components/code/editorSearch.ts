/**
 * Search, replace, and cursor/line-navigation helpers for `CodeEditor` and `CodeView`.
 */

export interface EditorSearchMatch {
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
  /** Exact matched substring. */
  text: string
}

export interface LineSearchMatch {
  start: number
  end: number
  active: boolean
}

export interface EditorSearchOptions {
  caseSensitive?: boolean
  wholeWord?: boolean
  regex?: boolean
}

const MAX_MATCHES = 10_000
const WORD_CHAR = /[\p{L}\p{N}_]/u

function isWordBoundary(line: string, start: number, end: number): boolean {
  if (start > 0 && WORD_CHAR.test(line[start - 1]!)) return false
  if (end < line.length && WORD_CHAR.test(line[end]!)) return false
  return true
}

function compileRegex(query: string, caseSensitive: boolean, global: boolean): { regex?: RegExp; error?: string } {
  const flags = `${global ? 'g' : ''}${caseSensitive ? '' : 'i'}u`
  try {
    return { regex: new RegExp(query, flags) }
  } catch (cause) {
    return { error: cause instanceof Error ? cause.message : 'Invalid regular expression' }
  }
}

/** Find all non-overlapping matches of `query` in `\n`-joined `text`. */
export function findEditorMatches(
  text: string,
  query: string,
  options: EditorSearchOptions = {},
): { matches: EditorSearchMatch[]; error?: string } {
  if (!query) return { matches: [] }
  const caseSensitive = options.caseSensitive ?? false
  const wholeWord = options.wholeWord ?? false
  const regexMode = options.regex ?? false

  let compiled: RegExp | undefined
  if (regexMode) {
    const res = compileRegex(query, caseSensitive, true)
    if (res.error || !res.regex) return { matches: [], error: res.error ?? 'Invalid regular expression' }
    compiled = res.regex
  }

  const lines = text.split('\n')
  const matches: EditorSearchMatch[] = []
  const needle = caseSensitive ? query : query.toLowerCase()
  let lineOffset = 0

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!
    if (compiled) {
      compiled.lastIndex = 0
      while (compiled.lastIndex <= line.length) {
        const hit = compiled.exec(line)
        if (!hit) break
        const matchedText = hit[0]
        const start = hit.index
        if (matchedText.length === 0) {
          compiled.lastIndex = start + 1
          continue
        }
        const end = start + matchedText.length
        if (!wholeWord || isWordBoundary(line, start, end)) {
          matches.push({
            line: lineIdx,
            start,
            end,
            offset: lineOffset + start,
            length: matchedText.length,
            text: matchedText,
          })
          if (matches.length >= MAX_MATCHES) return { matches }
        }
      }
    } else {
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
          text: line.slice(at, end),
        })
        if (matches.length >= MAX_MATCHES) return { matches }
        from = end
      }
    }
    lineOffset += line.length + 1
  }

  return { matches }
}

function replacementForMatch(
  matchText: string,
  query: string,
  replacement: string,
  options: EditorSearchOptions,
): string {
  if (!options.regex) return replacement
  const { regex } = compileRegex(query, options.caseSensitive ?? false, false)
  if (!regex) return replacement
  return matchText.replace(regex, replacement)
}

/** Replace one match inside `text`, returning the updated text and caret offset after the replacement. */
export function replaceMatch(
  text: string,
  match: EditorSearchMatch,
  replacement: string,
  query: string,
  options: EditorSearchOptions = {},
): { nextText: string; nextOffset: number; inserted: string } {
  const inserted = replacementForMatch(match.text, query, replacement, options)
  const nextText = `${text.slice(0, match.offset)}${inserted}${text.slice(match.offset + match.length)}`
  return { nextText, nextOffset: match.offset + inserted.length, inserted }
}

/** Replace all matches of `query` in `text`. */
export function replaceAllMatches(
  text: string,
  query: string,
  replacement: string,
  options: EditorSearchOptions = {},
): { nextText: string; count: number; error?: string } {
  const { matches, error } = findEditorMatches(text, query, options)
  if (error) return { nextText: text, count: 0, error }
  if (matches.length === 0) return { nextText: text, count: 0 }

  let singleRegex: RegExp | undefined
  if (options.regex) {
    singleRegex = compileRegex(query, options.caseSensitive ?? false, false).regex
  }

  const parts: string[] = []
  let cursor = 0
  for (const match of matches) {
    parts.push(text.slice(cursor, match.offset))
    parts.push(singleRegex ? match.text.replace(singleRegex, replacement) : replacement)
    cursor = match.offset + match.length
  }
  parts.push(text.slice(cursor))
  return { nextText: parts.join(''), count: matches.length }
}

/** Group matches by 0-based line index, flagging the active match. */
export function matchesByLine(matches: readonly EditorSearchMatch[], activeIndex: number): Map<number, LineSearchMatch[]> {
  const byLine = new Map<number, LineSearchMatch[]>()
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i]!
    const entry: LineSearchMatch = { start: match.start, end: match.end, active: i === activeIndex }
    const list = byLine.get(match.line)
    if (list) list.push(entry)
    else byLine.set(match.line, [entry])
  }
  return byLine
}

/** Index of the first match at or after `caretOffset`, wrapping to `0` when none follow. */
export function nearestMatchIndex(matches: readonly EditorSearchMatch[], caretOffset: number): number {
  if (matches.length === 0) return -1
  const at = matches.findIndex((match) => match.offset >= caretOffset)
  return at >= 0 ? at : 0
}

/** 1-based line and column for a character offset in `\n`-split `lines`. */
export function positionAtOffset(lines: readonly string[], offset: number): { line: number; column: number; offset: number } {
  if (lines.length === 0) return { line: 1, column: 1, offset: 0 }
  let line = 0
  let seen = 0
  while (line < lines.length - 1 && seen + lines[line]!.length < offset) {
    seen += lines[line]!.length + 1
    line++
  }
  return {
    line: line + 1,
    column: Math.max(0, offset - seen) + 1,
    offset,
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
