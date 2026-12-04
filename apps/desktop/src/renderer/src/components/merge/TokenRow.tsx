/** One line of code drawn from its tokens, shared by the three panes. */
import { memo, type ReactNode } from 'react'
import type { SyntaxToken } from '@renderer/components/diff/highlight'
import { cx } from '@renderer/util/cx'
import type { LineMatch } from './outputSearch'

function renderPlainTokens(line: string, tokens: readonly SyntaxToken[] | undefined): ReactNode {
  if (!tokens?.length) return line
  const parts: ReactNode[] = []
  let cursor = 0
  for (const [i, token] of tokens.entries()) {
    const start = Math.max(token.offset, cursor)
    const end = Math.min(token.offset + token.length, line.length)
    if (end <= start) continue
    if (start > cursor) parts.push(line.slice(cursor, start))
    parts.push(
      <span
        key={i}
        className={token.style && `og-merge-token--${token.style}`}
        style={token.color ? { color: token.color } : undefined}
      >
        {line.slice(start, end)}
      </span>,
    )
    cursor = end
  }
  if (cursor < line.length) parts.push(line.slice(cursor))
  return parts
}

/**
 * A line as coloured runs. Tokens that reach past the line are clipped: they
 * can lag one edit behind the text.
 */
export function renderTokens(
  line: string,
  tokens: readonly SyntaxToken[] | undefined,
  matches?: readonly LineMatch[],
): ReactNode {
  if (!matches?.length) return renderPlainTokens(line, tokens)

  const cuts = new Set<number>([0, line.length])
  if (tokens) {
    for (const token of tokens) {
      const start = Math.max(0, Math.min(token.offset, line.length))
      const end = Math.max(start, Math.min(token.offset + token.length, line.length))
      cuts.add(start)
      cuts.add(end)
    }
  }
  for (const match of matches) {
    const start = Math.max(0, Math.min(match.start, line.length))
    const end = Math.max(start, Math.min(match.end, line.length))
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

    while (tokens && tokenIdx < tokens.length && tokens[tokenIdx]!.offset + tokens[tokenIdx]!.length <= start) {
      tokenIdx++
    }
    while (matchIdx < matches.length && matches[matchIdx]!.end <= start) {
      matchIdx++
    }

    const token = tokens?.[tokenIdx]
    const activeToken = token && token.offset <= start && token.offset + token.length >= end ? token : undefined
    const match = matches[matchIdx]
    const activeMatch = match && match.start <= start && match.end >= end ? match : undefined

    const slice = line.slice(start, end)
    const content = activeToken ? (
      <span
        key={`t-${p}`}
        className={activeToken.style && `og-merge-token--${activeToken.style}`}
        style={activeToken.color ? { color: activeToken.color } : undefined}
      >
        {slice}
      </span>
    ) : (
      slice
    )

    if (activeMatch) {
      parts.push(
        <mark key={`m-${p}`} className={cx('og-merge-match', activeMatch.active && 'og-merge-match--current')}>
          {content}
        </mark>,
      )
    } else {
      parts.push(content)
    }
  }

  return parts
}

interface TokenRowProps {
  line: string
  tokens: readonly SyntaxToken[] | undefined
  /** 0-based position in the file, for handlers that delegate clicks. */
  index?: number
  /** 1-based line number; omitted on synthetic chrome rows. */
  number?: number
  matches?: readonly LineMatch[]
  className?: string
  onClick?: () => void
}

/** Memoised on its text, tokens, and matches, so scrolling and typing leave untouched rows alone. */
export const TokenRow = memo(function TokenRow({ line, tokens, index, number, matches, className, onClick }: TokenRowProps) {
  return (
    <div className={cx('og-merge-row', className)} data-line={index} onClick={onClick}>
      <span className="og-merge-row__number">{number ?? ''}</span>
      <span className="og-merge-row__text">{renderTokens(line, tokens, matches)}</span>
    </div>
  )
})
