/** One line of code drawn from its tokens, shared by the three panes. */
import { memo, type ReactNode } from 'react'
import type { SyntaxToken } from '@renderer/components/diff/highlight'
import { cx } from '@renderer/util/cx'

/**
 * A line as coloured runs. Tokens that reach past the line are clipped: they
 * can lag one edit behind the text.
 */
export function renderTokens(line: string, tokens: readonly SyntaxToken[] | undefined): ReactNode {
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

interface TokenRowProps {
  line: string
  tokens: readonly SyntaxToken[] | undefined
  /** 0-based position in the file, for handlers that delegate clicks. */
  index?: number
  /** 1-based line number. */
  number: number
  className?: string
  onClick?: () => void
}

/** Memoised on its text and tokens, so scrolling and typing leave untouched rows alone. */
export const TokenRow = memo(function TokenRow({ line, tokens, index, number, className, onClick }: TokenRowProps) {
  return (
    <div className={cx('og-merge-row', className)} data-line={index} onClick={onClick}>
      <span className="og-merge-row__number">{number}</span>
      <span className="og-merge-row__text">{renderTokens(line, tokens)}</span>
    </div>
  )
})
