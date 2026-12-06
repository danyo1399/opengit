import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import { highlightLines, subscribeHighlighting, type SyntaxToken } from '@renderer/components/diff/highlight'
import { cx } from '@renderer/util/cx'
import type { LineSearchMatch } from './editorSearch'
import './CodeView.css'

export const CODE_LINE_HEIGHT = 20
const CHUNK = 200
const OVERSCAN = 20
/** Horizontal padding (14px + 10px) and 1px right border of `.og-code__gutter` / `.og-editor__gutter`, plus 1px for subpixel rounding. */
const GUTTER_CHROME_PX = 26

/** Border-box width for a line-number gutter holding `lineCount` lines. */
export function lineNumberGutterWidth(lineCount: number): string {
  const digits = Math.max(2, String(Math.max(1, lineCount)).length)
  return `calc(${digits}ch + ${GUTTER_CHROME_PX}px)`
}

/** Turn a line's text into coloured spans. */
export function renderTokens(text: string, tokens: readonly SyntaxToken[]): ReactNode {
  if (tokens.length === 0) return text
  const parts: ReactNode[] = []
  let cursor = 0
  for (const token of tokens) {
    if (token.offset > cursor) parts.push(text.slice(cursor, token.offset))
    const content = text.slice(token.offset, token.offset + token.length)
    parts.push(
      <span key={token.offset} style={{ color: token.color, ...(token.style ? { fontStyle: token.style.includes('italic') ? 'italic' : undefined, fontWeight: token.style.includes('bold') ? 600 : undefined } : {}) }}>
        {content}
      </span>,
    )
    cursor = token.offset + token.length
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}

/** Render syntax-coloured tokens overlaid with search match highlights. */
export function renderHighlightedTokens(
  text: string,
  tokens: readonly SyntaxToken[],
  matches?: readonly LineSearchMatch[],
  matchClass = 'og-code__match',
  activeClass = 'og-code__match--current',
): ReactNode {
  if (!matches?.length) return renderTokens(text, tokens)

  const cuts = new Set<number>([0, text.length])
  for (const token of tokens) {
    const start = Math.max(0, Math.min(token.offset, text.length))
    const end = Math.max(start, Math.min(token.offset + token.length, text.length))
    cuts.add(start)
    cuts.add(end)
  }
  for (const match of matches) {
    const start = Math.max(0, Math.min(match.start, text.length))
    const end = Math.max(start, Math.min(match.end, text.length))
    cuts.add(start)
    cuts.add(end)
  }

  const points = [...cuts].sort((a, b) => a - b)
  const parts: ReactNode[] = []
  let tokenIdx = 0
  let matchIdx = 0

  for (let p = 0; p < points.length - 1; p++) {
    const start = points[p]!
    const end = points[p + 1]!
    if (end <= start) continue

    while (tokenIdx < tokens.length && tokens[tokenIdx]!.offset + tokens[tokenIdx]!.length <= start) tokenIdx++
    while (matchIdx < matches.length && matches[matchIdx]!.end <= start) matchIdx++

    const token = tokens[tokenIdx]
    const activeToken = token && token.offset <= start && token.offset + token.length >= end ? token : undefined
    const match = matches[matchIdx]
    const activeMatch = match && match.start <= start && match.end >= end ? match : undefined

    const slice = text.slice(start, end)
    let node: ReactNode = activeToken ? (
      <span
        key={`t-${p}`}
        style={{
          color: activeToken.color,
          ...(activeToken.style
            ? {
                fontStyle: activeToken.style.includes('italic') ? 'italic' : undefined,
                fontWeight: activeToken.style.includes('bold') ? 600 : undefined,
              }
            : {}),
        }}
      >
        {slice}
      </span>
    ) : (
      slice
    )

    if (activeMatch) {
      node = (
        <mark key={`m-${p}`} className={cx(matchClass, activeMatch.active && activeClass)}>
          {node}
        </mark>
      )
    }

    parts.push(node)
  }

  return parts
}

interface CodeViewProps {
  /** The file, one entry per line. */
  lines: readonly string[]
  language: string | null
  /** Content at the start of a line: its number, blame information, … */
  gutter?: (line: number) => ReactNode
  /** Extra class for a line, e.g. to tint blame groups. */
  lineClass?: (line: number) => string | undefined
  /** Zero-based line to scroll to and highlight. */
  focusLine?: number
  /** Incremented to re-scroll to `focusLine` even when its line number did not change. */
  focusNonce?: number
  /** Search match highlights keyed by 0-based line index. */
  lineMatches?: ReadonlyMap<number, readonly LineSearchMatch[]>
  /** Width of the gutter when it holds more than a line number, e.g. blame information. */
  gutterWidth?: string
  className?: string
}

/**
 * A fast, read-only view of a text file. Only the visible lines are rendered
 * and highlighted, so files with hundreds of thousands of lines stay smooth.
 */
export function CodeView({ lines, language, gutter, lineClass, focusLine, focusNonce, lineMatches, gutterWidth, className }: CodeViewProps) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [range, setRange] = useState({ start: 0, end: 100 })
  const [ready, invalidate] = useReducer((value: number) => value + 1, 0)

  // Tokens are computed one chunk at a time and kept until the text, language or theme changes.
  const cache = useMemo(() => new Map<number, SyntaxToken[][]>(), [lines, language, ready])
  const tokensFor = (line: number): SyntaxToken[][] => {
    const start = Math.floor(line / CHUNK) * CHUNK
    let chunk = cache.get(start)
    if (!chunk) {
      chunk = highlightLines(lines.slice(start, start + CHUNK), language)
      cache.set(start, chunk)
    }
    return chunk
  }

  const measure = () => {
    const element = ref.current
    if (!element) return
    const start = Math.max(0, Math.floor(element.scrollTop / CODE_LINE_HEIGHT) - OVERSCAN)
    const end = Math.min(lines.length, Math.ceil((element.scrollTop + element.clientHeight) / CODE_LINE_HEIGHT) + OVERSCAN)
    setRange((current) => (current.start === start && current.end === end ? current : { start, end }))
  }

  useEffect(() => {
    measure()
    const element = ref.current
    if (!element) return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [lines])

  // Re-colour when the highlighter becomes ready or the theme changes.
  useEffect(() => subscribeHighlighting(invalidate), [])

  useEffect(() => {
    if (focusLine === undefined || !ref.current) return
    ref.current.scrollTop = Math.max(0, (focusLine - 5) * CODE_LINE_HEIGHT)
    measure()
  }, [focusLine, focusNonce, lines])

  if (lines.length === 0) {
    return <div className={cx('og-code og-code--empty', className)}>Empty file</div>
  }

  const width = gutterWidth ?? lineNumberGutterWidth(lines.length)
  const visible = lines.slice(range.start, range.end)

  return (
    <div ref={ref} className={cx('og-code', className)} onScroll={measure} tabIndex={0} role="region" aria-label="File content">
      <div style={{ height: lines.length * CODE_LINE_HEIGHT, position: 'relative', overflow: 'hidden' }}>
        <div style={{ transform: `translateY(${range.start * CODE_LINE_HEIGHT}px)` }}>
          {visible.map((text, index) => {
            const line = range.start + index
            const tokens = tokensFor(line)[line % CHUNK] ?? []
            return (
              <div key={line} className={cx('og-code__line', lineClass?.(line), line === focusLine && 'og-code__line--focus')}>
                <span className="og-code__gutter" style={{ width }}>
                  {gutter ? gutter(line) : line + 1}
                </span>
                <span className="og-code__text selectable">
                  {renderHighlightedTokens(text, tokens, lineMatches?.get(line))}
                  {text === '' ? '\u200b' : null}
                </span>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

/** Split file content into lines, without a phantom line for the final newline. */
export function splitLines(content: string): string[] {
  const lines = content.split(/\r\n|\n|\r/)
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}
