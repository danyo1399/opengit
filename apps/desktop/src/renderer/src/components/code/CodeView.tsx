import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'
import { highlightLines, subscribeHighlighting, type SyntaxToken } from '@renderer/components/diff/highlight'
import { cx } from '@renderer/util/cx'
import './CodeView.css'

export const CODE_LINE_HEIGHT = 20
const CHUNK = 200
const OVERSCAN = 20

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
  /** Width of the gutter when it holds more than a line number, e.g. blame information. */
  gutterWidth?: string
  className?: string
}

/**
 * A fast, read-only view of a text file. Only the visible lines are rendered
 * and highlighted, so files with hundreds of thousands of lines stay smooth.
 */
export function CodeView({ lines, language, gutter, lineClass, focusLine, gutterWidth, className }: CodeViewProps) {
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
  }, [focusLine, lines])

  if (lines.length === 0) {
    return <div className={cx('og-code og-code--empty', className)}>Empty file</div>
  }

  const width = gutterWidth ?? `${String(lines.length).length + 1}ch`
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
                  {renderTokens(text, tokens)}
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
