/**
 * Syntax highlighting for the editable output. Highlighting a whole file costs
 * tens of milliseconds once it has a few thousand lines, so it runs a moment
 * after typing stops; until then the previous tokens are carried over to the
 * lines that did not change.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { highlightLines, subscribeHighlighting, type SyntaxToken } from '@renderer/components/diff/highlight'

/** Tokens for each line of a file. */
export type TokenLines = readonly (readonly SyntaxToken[])[]

const NO_LINES: string[] = []
const NO_TOKENS: TokenLines = []
const NO_LINE_TOKENS: readonly SyntaxToken[] = []
/** How long typing must rest before the file is highlighted again. */
const IDLE_MS = 150

/** Move a line's tokens over an edit made at `from`, of `by` characters. */
function shiftLine(tokens: readonly SyntaxToken[], from: number, by: number): SyntaxToken[] {
  return tokens.map((token) => {
    const end = token.offset + token.length
    if (end <= from) return token
    if (token.offset >= from - Math.min(by, 0)) return { ...token, offset: token.offset + by }
    // The edit falls inside the token: it grows, or loses the deleted part.
    return { ...token, length: by > 0 ? token.length + by : Math.max(from - token.offset, 0) }
  })
}

/** The tokens of `from` carried over to `to`, one edit away, whose caret is at `caret`. */
export function carryOver(
  from: readonly string[],
  tokens: TokenLines,
  to: readonly string[],
  caret: number,
): TokenLines {
  let caretLine = 0
  let offset = 0
  while (caretLine < to.length - 1 && offset + to[caretLine]!.length < caret) {
    offset += to[caretLine]!.length + 1
    caretLine++
  }
  const column = caret - offset
  const delta = to.length - from.length
  const added = Math.max(delta, 0)
  // Enter splits a line in two: both halves start from its tokens.
  const split = delta === 1 && column === 0
  return to.map((line, i) => {
    const source = i < caretLine - added || (split && i === caretLine - 1) ? i : i - delta
    const old = from[source]
    if (old === line) return tokens[source] ?? NO_LINE_TOKENS
    if (split && i === caretLine - 1) return tokens[i] ?? NO_LINE_TOKENS
    if (i !== caretLine) return NO_LINE_TOKENS
    if (delta === 0 && old) {
      const by = line.length - old.length
      return shiftLine(tokens[source] ?? NO_LINE_TOKENS, by > 0 ? column - by : column, by)
    }
    // A joined line keeps the tokens of its first part.
    return column > 0 ? (tokens[i] ?? NO_LINE_TOKENS) : NO_LINE_TOKENS
  })
}

/** Counts up when highlighting becomes ready or its theme changes. */
function useHighlightTick(): number {
  const [tick, setTick] = useState(0)
  useEffect(() => subscribeHighlighting(() => setTick((value) => value + 1)), [])
  return tick
}

/** Tokens for the whole of `lines`, soon after they change. */
export function useHighlight(language: string | null, lines: readonly string[]): TokenLines {
  const [tokens, setTokens] = useState<TokenLines>(NO_TOKENS)
  const tick = useHighlightTick()
  useEffect(() => {
    const timer = setTimeout(() => setTokens(highlightLines(lines, language)), 0)
    return () => clearTimeout(timer)
  }, [lines, language, tick])
  return tokens.length === lines.length ? tokens : NO_TOKENS
}

/** Tokens for lines that are being edited. */
export function useOutputHighlight(language: string | null, lines: readonly string[], caret: number): TokenLines {
  const done = useRef<{ lines: readonly string[]; tokens: TokenLines }>({ lines: NO_LINES, tokens: NO_TOKENS })
  const [version, setVersion] = useState(0)
  const tick = useHighlightTick()
  const tokens = useMemo(() => {
    const last = done.current
    return last.lines === lines ? last.tokens : carryOver(last.lines, last.tokens, lines, caret)
  }, [lines, caret, tick, version])
  useEffect(() => {
    // The first highlight, a new theme or an unchanged file runs at once.
    const wait = done.current.lines === lines || done.current.tokens.length === 0 ? 0 : IDLE_MS
    const timer = setTimeout(() => {
      done.current = { lines, tokens: highlightLines(lines, language) }
      setVersion((value) => value + 1)
    }, wait)
    return () => clearTimeout(timer)
  }, [lines, language, tick])
  return tokens
}
