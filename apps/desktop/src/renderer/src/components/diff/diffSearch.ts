/**
 * Pure search, glob/regex compilation, cell highlight indexing, and navigation
 * helpers for `DiffView`. Zero Node or DOM dependencies.
 */
import type { DiffModel, Side } from './diffModel'
import type { DiffLayout } from './diffTypes'

export type DiffSearchMode = 'plain' | 'glob' | 'regex'

export interface DiffFindState {
  open: boolean
  query: string
  caseSensitive: boolean
  wholeWord: boolean
  mode: DiffSearchMode
}

export const INITIAL_DIFF_FIND_STATE: DiffFindState = {
  open: false,
  query: '',
  caseSensitive: false,
  wholeWord: false,
  mode: 'plain',
}

export interface DiffSearchOptions {
  caseSensitive?: boolean
  wholeWord?: boolean
  mode?: DiffSearchMode
}

export interface SearchSpan {
  start: number
  end: number
  active: boolean
  id: number
}

export interface DiffSearchMatch {
  hunkIndex: number
  rowIndex: number
  item: number
  side: Side | 'both'
  lineIndex: number
  start: number
  end: number
  text: string
}

export interface DiffSearchResult {
  matches: DiffSearchMatch[]
  error?: string
  truncated: boolean
}

export interface SearchMarkerSpan {
  top: number
  bottom: number
}

export const MAX_DIFF_MATCHES = 10_000

const WORD_CHAR = /[\p{L}\p{N}_]/u
const WORD_CHAR_CLASS = '[\\p{L}\\p{N}_]'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isWordBoundary(line: string, start: number, end: number): boolean {
  if (start > 0 && WORD_CHAR.test(line[start - 1]!)) return false
  if (end < line.length && WORD_CHAR.test(line[end]!)) return false
  return true
}

function formatRegexError(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : 'Invalid regular expression'
  const stripped = raw.replace(/^Invalid regular expression:\s*\/.*\/[a-z]*:\s*/i, '').trim()
  return stripped || 'Invalid regular expression'
}

/** Find the matching closing `]` for a `[` at `openIndex`, or -1 if unclosed or empty. */
function findClosingBracket(input: string, openIndex: number): number {
  let escaped = false
  let i = openIndex + 1
  if (i < input.length && (input[i] === '!' || input[i] === '^')) i++
  if (i < input.length && input[i] === ']') i++
  for (; i < input.length; i++) {
    const ch = input[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === ']') return i
  }
  return -1
}

/** Find the matching closing `}` for a `{` at `openIndex`, supporting nested braces. */
function findClosingBrace(input: string, openIndex: number): number {
  let depth = 0
  let inClass = false
  let escaped = false
  for (let i = openIndex; i < input.length; i++) {
    const ch = input[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (!inClass && ch === '[') {
      const close = findClosingBracket(input, i)
      if (close > i + 1) {
        i = close
        continue
      }
      inClass = true
      continue
    }
    if (inClass && ch === ']') {
      inClass = false
      continue
    }
    if (inClass) continue
    if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function splitTopLevelBraceAlternatives(group: string): string[] | null {
  if (!group.startsWith('{') || !group.endsWith('}')) return null
  if (findClosingBrace(group, 0) !== group.length - 1) return null

  const inner = group.slice(1, -1)
  const parts: string[] = []
  let depth = 0
  let inClass = false
  let escaped = false
  let start = 0
  let hasComma = false

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (!inClass && ch === '[') {
      inClass = true
      continue
    }
    if (inClass && ch === ']') {
      inClass = false
      continue
    }
    if (inClass) continue
    if (ch === '{') {
      depth++
    } else if (ch === '}') {
      if (depth > 0) depth--
    } else if (ch === ',' && depth === 0) {
      hasComma = true
      parts.push(inner.slice(start, i))
      start = i + 1
    }
  }

  if (!hasComma) return null
  parts.push(inner.slice(start))
  return parts
}

function collapseUnescapedStars(glob: string): string {
  let out = ''
  let i = 0
  while (i < glob.length) {
    if (glob[i] === '\\' && i + 1 < glob.length) {
      out += glob.slice(i, i + 2)
      i += 2
      continue
    }
    if (glob[i] === '*') {
      let end = i + 1
      while (end < glob.length && glob[end] === '*') end++
      out += '*'
      i = end
      continue
    }
    out += glob[i]!
    i++
  }
  return out
}

function globClassToRegexSource(glob: string, openIndex: number): { source: string; nextIndex: number } {
  const close = findClosingBracket(glob, openIndex)
  if (close <= openIndex + 1) {
    return { source: '\\[', nextIndex: openIndex + 1 }
  }

  let i = openIndex + 1
  let source = '['
  if (glob[i] === '!' || glob[i] === '^') {
    source += '^'
    i++
  }
  if (i < close && glob[i] === ']') {
    source += '\\]'
    i++
  }
  for (; i < close; i++) {
    const ch = glob[i]!
    if (ch === '\\' && i + 1 < close) {
      const next = glob[i + 1]!
      source += next === ']' || next === '\\' || next === '-' ? `\\${next}` : escapeRegExp(next)
      i++
    } else {
      source += ch
    }
  }
  source += ']'
  return { source, nextIndex: close + 1 }
}

interface GlobConvertResult {
  source: string
  hasNonStar: boolean
}

function convertGlob(glob: string, allowLeadingIdStar: boolean, allowTrailingIdStar: boolean): GlobConvertResult {
  let source = ''
  let hasNonStar = false
  let i = 0

  while (i < glob.length) {
    const ch = glob[i]!

    if (ch === '\\') {
      hasNonStar = true
      if (i + 1 < glob.length) {
        source += escapeRegExp(glob[i + 1]!)
        i += 2
      } else {
        source += '\\\\'
        i++
      }
      continue
    }

    if (ch === '*') {
      const atStart = i === 0
      const atEnd = i === glob.length - 1
      if ((atStart && allowLeadingIdStar) || (atEnd && allowTrailingIdStar)) {
        source += `${WORD_CHAR_CLASS}*`
      } else {
        source += '.*?'
      }
      i++
      continue
    }

    if (ch === '?') {
      hasNonStar = true
      source += '.'
      i++
      continue
    }

    if (ch === '[') {
      const converted = globClassToRegexSource(glob, i)
      hasNonStar = true
      source += converted.source
      i = converted.nextIndex
      continue
    }

    if (ch === '{') {
      const close = findClosingBrace(glob, i)
      if (close > i) {
        const alts = splitTopLevelBraceAlternatives(glob.slice(i, close + 1))
        if (alts) {
          const atStart = i === 0
          const atEnd = close === glob.length - 1
          const convertedAlts = alts.map((alt) => convertGlob(alt, atStart && allowLeadingIdStar, atEnd && allowTrailingIdStar))
          if (convertedAlts.some((item) => item.hasNonStar)) hasNonStar = true
          source += `(?:${convertedAlts.map((item) => item.source).join('|')})`
          i = close + 1
          continue
        }
      }
      hasNonStar = true
      source += '\\{'
      i++
      continue
    }

    hasNonStar = true
    source += escapeRegExp(ch)
    i++
  }

  return { source, hasNonStar }
}

/**
 * Convert a glob pattern (`*`, `?`, `[...]`, `{a,b}`, `\` escapes) to a JS RegExp source string.
 * Returns `null` when the pattern is empty or consists solely of `*` wildcards.
 */
export function globToSearchRegexSource(glob: string): string | null {
  if (!glob) return null
  const collapsed = collapseUnescapedStars(glob)
  if (!collapsed) return null
  const converted = convertGlob(collapsed, true, true)
  if (!converted.hasNonStar) return null
  return converted.source
}

type CompiledSearchPattern =
  | { kind: 'empty' }
  | { kind: 'error'; error: string }
  | { kind: 'plain'; needle: string; caseSensitive: boolean; wholeWord: boolean }
  | { kind: 'regex'; regex: RegExp }

export function compileDiffSearchPattern(query: string, options: DiffSearchOptions = {}): CompiledSearchPattern {
  if (!query) return { kind: 'empty' }
  const caseSensitive = options.caseSensitive ?? false
  const wholeWord = options.wholeWord ?? false
  const mode: DiffSearchMode = options.mode ?? 'plain'

  if (mode === 'plain') {
    return {
      kind: 'plain',
      needle: caseSensitive ? query : query.toLowerCase(),
      caseSensitive,
      wholeWord,
    }
  }

  let source: string | null = query
  if (mode === 'glob') {
    source = globToSearchRegexSource(query)
    if (source === null) return { kind: 'empty' }
  }

  const wrapped = wholeWord ? `(?<!${WORD_CHAR_CLASS})(?:${source})(?!${WORD_CHAR_CLASS})` : source
  const flags = `g${caseSensitive ? '' : 'i'}u`
  try {
    return { kind: 'regex', regex: new RegExp(wrapped, flags) }
  } catch (cause) {
    return { kind: 'error', error: formatRegexError(cause) }
  }
}

function scanLineMatches(
  line: string,
  pattern: Extract<CompiledSearchPattern, { kind: 'plain' | 'regex' }>,
  onHit: (start: number, end: number, text: string) => boolean,
): boolean {
  if (pattern.kind === 'plain') {
    const { needle, caseSensitive, wholeWord } = pattern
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
      if (!onHit(at, end, line.slice(at, end))) return false
      from = end
    }
    return true
  }

  const { regex } = pattern
  regex.lastIndex = 0
  while (regex.lastIndex <= line.length) {
    const hit = regex.exec(line)
    if (!hit) break
    const matched = hit[0]
    const start = hit.index
    if (matched.length === 0) {
      const code = line.codePointAt(start)
      regex.lastIndex = start + (code !== undefined && code > 0xffff ? 2 : 1)
      continue
    }
    if (!onHit(start, start + matched.length, matched)) return false
  }
  return true
}

/** Find all visible matches in display order across `model` for `layout`. */
export function findDiffMatches(
  model: DiffModel,
  layout: DiffLayout,
  query: string,
  options: DiffSearchOptions = {},
): DiffSearchResult {
  const compiled = compileDiffSearchPattern(query, options)
  if (compiled.kind === 'empty') return { matches: [], truncated: false }
  if (compiled.kind === 'error') return { matches: [], error: compiled.error, truncated: false }

  const matches: DiffSearchMatch[] = []
  let truncated = false

  const scanCell = (hunkIndex: number, rowIndex: number, item: number, side: Side | 'both', lineIndex: number, text: string): boolean => {
    return scanLineMatches(text, compiled, (start, end, matched) => {
      if (matches.length >= MAX_DIFF_MATCHES) {
        truncated = true
        return false
      }
      matches.push({ hunkIndex, rowIndex, item, side, lineIndex, start, end, text: matched })
      return true
    })
  }

  outer: for (const hunk of model.hunks) {
    const lines = hunk.hunk.lines
    for (let rowIndex = 0; rowIndex < hunk.rows.length; rowIndex++) {
      const row = hunk.rows[rowIndex]!
      const item = hunk.rowsAt + rowIndex

      if (layout === 'split') {
        if (row.old >= 0 && row.new === row.old) {
          const line = lines[row.old]
          if (line && !scanCell(hunk.index, rowIndex, item, 'both', row.old, line.text)) break outer
        } else {
          if (row.old >= 0) {
            const line = lines[row.old]
            if (line && !scanCell(hunk.index, rowIndex, item, 'old', row.old, line.text)) break outer
          }
          if (row.new >= 0) {
            const line = lines[row.new]
            if (line && !scanCell(hunk.index, rowIndex, item, 'new', row.new, line.text)) break outer
          }
        }
      } else {
        if (row.old >= 0) {
          const line = lines[row.old]
          if (line && !scanCell(hunk.index, rowIndex, item, 'old', row.old, line.text)) break outer
        } else if (row.new >= 0) {
          const line = lines[row.new]
          if (line && !scanCell(hunk.index, rowIndex, item, 'new', row.new, line.text)) break outer
        }
      }
    }
  }

  return { matches, truncated }
}

export function diffCellMatchKey(hunkIndex: number, side: Side, lineIndex: number): string {
  return `${hunkIndex}:${side}:${lineIndex}`
}

/** Group matches by `${hunkIndex}:${side}:${lineIndex}` for O(1) lookup per rendered `<Code>` cell. */
export function diffMatchesByCell(matches: readonly DiffSearchMatch[], activeIndex: number): Map<string, SearchSpan[]> {
  const map = new Map<string, SearchSpan[]>()
  const pushSpan = (key: string, span: SearchSpan) => {
    const list = map.get(key)
    if (list) list.push(span)
    else map.set(key, [span])
  }

  for (let i = 0; i < matches.length; i++) {
    const match = matches[i]!
    const span: SearchSpan = { start: match.start, end: match.end, active: i === activeIndex, id: i }
    if (match.side === 'both') {
      pushSpan(diffCellMatchKey(match.hunkIndex, 'old', match.lineIndex), span)
      pushSpan(diffCellMatchKey(match.hunkIndex, 'new', match.lineIndex), span)
    } else {
      pushSpan(diffCellMatchKey(match.hunkIndex, match.side, match.lineIndex), span)
    }
  }
  return map
}

/** Step cyclically to the next (+1) or previous (-1) match index, returning -1 when empty. */
export function stepDiffMatchIndex(count: number, currentIndex: number, delta: 1 | -1): number {
  if (count <= 0) return -1
  const current = currentIndex >= 0 && currentIndex < count ? currentIndex : 0
  return (current + delta + count) % count
}

/** Index of the first match at or below `scrollTop`, wrapping to `0` when none follow, or `-1` when empty. */
export function nearestDiffMatchIndex(matches: readonly DiffSearchMatch[], model: DiffModel, scrollTop: number): number {
  if (matches.length === 0) return -1
  const { tops } = model
  const found = matches.findIndex((match) => (tops[match.item] ?? 0) >= scrollTop)
  return found >= 0 ? found : 0
}

/** Target `scrollTop` that keeps an already-visible match row steady or scrolls it cleanly into view. */
export function scrollTopForMatch(
  model: DiffModel,
  item: number,
  viewportHeight: number,
  maxScrollTop: number,
  currentScrollTop: number,
): number {
  if (maxScrollTop <= 0 || viewportHeight <= 0) return 0
  const { tops, height } = model
  if (item < 0 || item >= tops.length) return Math.max(0, Math.min(currentScrollTop, maxScrollTop))
  const rowTop = tops[item]!
  const rowBottom = item + 1 < tops.length ? tops[item + 1]! : height
  const margin = Math.min(48, Math.floor(viewportHeight * 0.15))
  if (rowTop >= currentScrollTop + margin && rowBottom <= currentScrollTop + viewportHeight - margin) {
    return Math.max(0, Math.min(currentScrollTop, maxScrollTop))
  }
  const desired = rowTop - Math.floor(viewportHeight * 0.35)
  return Math.max(0, Math.min(desired, maxScrollTop))
}

/** Deduplicated document vertical spans for matched rows, used by the overview rail. */
export function searchMarkerSpans(matches: readonly DiffSearchMatch[], model: DiffModel): SearchMarkerSpan[] {
  if (matches.length === 0) return []
  const { tops, height } = model
  const spans: SearchMarkerSpan[] = []
  let lastItem = -1
  for (const match of matches) {
    if (match.item === lastItem) continue
    lastItem = match.item
    const top = tops[match.item]
    if (top === undefined) continue
    const bottom = match.item + 1 < tops.length ? tops[match.item + 1]! : height
    spans.push({ top, bottom })
  }
  return spans
}
