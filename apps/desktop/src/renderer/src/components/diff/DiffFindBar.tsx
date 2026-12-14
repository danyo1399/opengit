/**
 * Find bar for `DiffView`: plain text, glob, and regex search with Up/Down navigation.
 */
import type { Ref } from 'react'
import { ArrowDown, ArrowUp, Asterisk, CaseSensitive, Regex, Search, WholeWord, X } from 'lucide-react'
import { IconButton } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'
import type { DiffSearchMode } from './diffSearch'
import '../code/FileFindBar.css'

export interface DiffFindBarProps {
  inputRef?: Ref<HTMLInputElement>
  query: string
  onQueryChange: (value: string) => void
  caseSensitive: boolean
  onToggleCase: () => void
  wholeWord: boolean
  onToggleWord: () => void
  mode: DiffSearchMode
  onToggleGlob: () => void
  onToggleRegex: () => void
  error?: string
  matchCount: number
  truncated?: boolean
  activeIndex: number
  onStep: (delta: 1 | -1) => void
  onClose: () => void
}

export function DiffFindBar({
  inputRef,
  query,
  onQueryChange,
  caseSensitive,
  onToggleCase,
  wholeWord,
  onToggleWord,
  mode,
  onToggleGlob,
  onToggleRegex,
  error,
  matchCount,
  truncated,
  activeIndex,
  onStep,
  onClose,
}: DiffFindBarProps) {
  const placeholder =
    mode === 'regex' ? 'Find with regex…' : mode === 'glob' ? 'Find with glob (*, ?, [a-z], {a,b})…' : 'Find in diff…'

  const countLabel = error
    ? error
    : !query
      ? ''
      : matchCount === 0
        ? 'No results'
        : `${activeIndex + 1} of ${matchCount}${truncated ? '+' : ''}`

  return (
    <div
      className="og-filefind og-diff-find"
      role="search"
      aria-label="Find in diff"
      data-testid="diff-find-bar"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          onStep(1)
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          onStep(-1)
        } else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="og-filefind__row">
        <div className={cx('og-filefind__box', error && 'og-filefind__box--error')}>
          <Search className="og-filefind__icon" aria-hidden />
          <input
            ref={inputRef}
            type="text"
            className="og-filefind__input"
            data-testid="diff-find-input"
            aria-label="Find in diff"
            placeholder={placeholder}
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter') {
                event.preventDefault()
                onStep(event.shiftKey ? -1 : 1)
              }
            }}
          />
          <button
            type="button"
            className={cx('og-filefind__toggle', caseSensitive && 'og-filefind__toggle--active')}
            data-testid="diff-find-case"
            aria-label="Match case"
            aria-pressed={caseSensitive}
            data-tip="Match case"
            onClick={onToggleCase}
          >
            <CaseSensitive aria-hidden />
          </button>
          <button
            type="button"
            className={cx('og-filefind__toggle', wholeWord && 'og-filefind__toggle--active')}
            data-testid="diff-find-word"
            aria-label="Whole word"
            aria-pressed={wholeWord}
            data-tip="Whole word"
            onClick={onToggleWord}
          >
            <WholeWord aria-hidden />
          </button>
          <button
            type="button"
            className={cx('og-filefind__toggle', mode === 'glob' && 'og-filefind__toggle--active')}
            data-testid="diff-find-glob"
            aria-label="Use glob pattern"
            aria-pressed={mode === 'glob'}
            data-tip="Use glob pattern (*, ?, [abc], {a,b})"
            onClick={onToggleGlob}
          >
            <Asterisk aria-hidden />
          </button>
          <button
            type="button"
            className={cx('og-filefind__toggle', mode === 'regex' && 'og-filefind__toggle--active')}
            data-testid="diff-find-regex"
            aria-label="Use regular expression"
            aria-pressed={mode === 'regex'}
            data-tip="Use regular expression"
            onClick={onToggleRegex}
          >
            <Regex aria-hidden />
          </button>
        </div>
        <span
          className={cx('og-filefind__count', (error || (query && matchCount === 0)) && 'og-filefind__count--empty')}
          data-testid="diff-find-count"
          aria-live="polite"
        >
          {countLabel}
        </span>
        <div className="og-filefind__actions">
          <IconButton
            icon={ArrowUp}
            label="Previous match"
            tip="Previous match (↑ or Shift+Enter)"
            size="sm"
            disabled={matchCount === 0}
            onClick={() => onStep(-1)}
            data-testid="diff-find-prev"
          />
          <IconButton
            icon={ArrowDown}
            label="Next match"
            tip="Next match (↓ or Enter)"
            size="sm"
            disabled={matchCount === 0}
            onClick={() => onStep(1)}
            data-testid="diff-find-next"
          />
          <IconButton
            icon={X}
            label="Close find"
            tip="Close (Esc)"
            size="sm"
            onClick={onClose}
            data-testid="diff-find-close"
          />
        </div>
      </div>
    </div>
  )
}
