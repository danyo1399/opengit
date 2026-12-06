/**
 * Find, Find & Replace, and Go-to-Line bars for `FileView`.
 */
import type { Ref } from 'react'
import { CaseSensitive, ChevronDown, ChevronRight, Regex, Replace, ReplaceAll, Search, WholeWord, X } from 'lucide-react'
import { IconButton } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'
import './FileFindBar.css'

export interface FileFindBarProps {
  inputRef?: Ref<HTMLInputElement>
  replaceInputRef?: Ref<HTMLInputElement>
  query: string
  onQueryChange: (value: string) => void
  replacement: string
  onReplacementChange: (value: string) => void
  caseSensitive: boolean
  onToggleCase: () => void
  wholeWord: boolean
  onToggleWord: () => void
  regex: boolean
  onToggleRegex: () => void
  regexError?: string
  matchCount: number
  activeIndex: number
  replaceOpen: boolean
  canReplace: boolean
  onToggleReplace: () => void
  onStep: (delta: 1 | -1) => void
  onReplaceOne: () => void
  onReplaceAll: () => void
  onClose: () => void
}

export function FileFindBar({
  inputRef,
  replaceInputRef,
  query,
  onQueryChange,
  replacement,
  onReplacementChange,
  caseSensitive,
  onToggleCase,
  wholeWord,
  onToggleWord,
  regex,
  onToggleRegex,
  regexError,
  matchCount,
  activeIndex,
  replaceOpen,
  canReplace,
  onToggleReplace,
  onStep,
  onReplaceOne,
  onReplaceAll,
  onClose,
}: FileFindBarProps) {
  const countLabel = regexError
    ? regexError
    : !query
      ? ''
      : matchCount === 0
        ? 'No results'
        : `${activeIndex + 1} of ${matchCount}`

  return (
    <div className="og-filefind" role="search" aria-label="Find and replace" data-testid="file-find-bar">
      <div className="og-filefind__row">
        {canReplace && (
          <IconButton
            icon={replaceOpen ? ChevronDown : ChevronRight}
            label={replaceOpen ? 'Hide replace' : 'Show replace'}
            size="sm"
            onClick={onToggleReplace}
            data-testid="file-replace-toggle"
            aria-expanded={replaceOpen}
          />
        )}
        <div className={cx('og-filefind__box', regexError && 'og-filefind__box--error')}>
          <Search className="og-filefind__icon" aria-hidden />
          <input
            ref={inputRef}
            type="text"
            className="og-filefind__input"
            data-testid="file-find-input"
            aria-label="Find in file"
            placeholder="Find in file…"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter') {
                event.preventDefault()
                onStep(event.shiftKey ? -1 : 1)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                onClose()
              }
            }}
          />
          <button
            type="button"
            className={cx('og-filefind__toggle', caseSensitive && 'og-filefind__toggle--active')}
            data-testid="file-find-case"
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
            data-testid="file-find-word"
            aria-label="Whole word"
            aria-pressed={wholeWord}
            data-tip="Whole word"
            onClick={onToggleWord}
          >
            <WholeWord aria-hidden />
          </button>
          <button
            type="button"
            className={cx('og-filefind__toggle', regex && 'og-filefind__toggle--active')}
            data-testid="file-find-regex"
            aria-label="Use regular expression"
            aria-pressed={regex}
            data-tip="Use regular expression"
            onClick={onToggleRegex}
          >
            <Regex aria-hidden />
          </button>
        </div>
        <span
          className={cx('og-filefind__count', (regexError || (query && matchCount === 0)) && 'og-filefind__count--empty')}
          data-testid="file-find-count"
          aria-live="polite"
        >
          {countLabel}
        </span>
        <div className="og-filefind__actions">
          <button
            type="button"
            className="og-btn og-btn--sm"
            data-testid="file-find-prev"
            disabled={matchCount === 0}
            onClick={() => onStep(-1)}
            aria-label="Previous match"
            data-tip="Previous match (Shift+Enter)"
          >
            Prev
          </button>
          <button
            type="button"
            className="og-btn og-btn--sm"
            data-testid="file-find-next"
            disabled={matchCount === 0}
            onClick={() => onStep(1)}
            aria-label="Next match"
            data-tip="Next match (Enter)"
          >
            Next
          </button>
          <IconButton
            icon={X}
            label="Close find"
            tip="Close (Esc)"
            size="sm"
            onClick={onClose}
            data-testid="file-find-close"
          />
        </div>
      </div>

      {canReplace && replaceOpen && (
        <div className="og-filefind__row og-filefind__row--replace" data-testid="file-replace-row">
          <span className="og-filefind__spacer" aria-hidden />
          <div className="og-filefind__box">
            <Replace className="og-filefind__icon" aria-hidden />
            <input
              ref={replaceInputRef}
              type="text"
              className="og-filefind__input"
              data-testid="file-replace-input"
              aria-label="Replace with"
              placeholder="Replace with…"
              value={replacement}
              onChange={(event) => onReplacementChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  if (event.metaKey || event.ctrlKey) onReplaceAll()
                  else onReplaceOne()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  onClose()
                }
              }}
            />
          </div>
          <div className="og-filefind__actions">
            <button
              type="button"
              className="og-btn og-btn--sm"
              data-testid="file-replace-one"
              disabled={matchCount === 0}
              onClick={onReplaceOne}
              data-tip="Replace current match (Enter)"
            >
              <Replace className="og-btn__icon" aria-hidden />
              Replace
            </button>
            <button
              type="button"
              className="og-btn og-btn--sm"
              data-testid="file-replace-all"
              disabled={matchCount === 0}
              onClick={onReplaceAll}
              data-tip="Replace all matches"
            >
              <ReplaceAll className="og-btn__icon" aria-hidden />
              Replace All
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

export function FileGotoBar({
  inputRef,
  value,
  lineCount,
  invalid,
  onChange,
  onSubmit,
  onClose,
}: {
  inputRef?: Ref<HTMLInputElement>
  value: string
  lineCount: number
  invalid: boolean
  onChange: (value: string) => void
  onSubmit: () => void
  onClose: () => void
}) {
  return (
    <div className="og-filefind og-filefind--goto" role="region" aria-label="Go to line" data-testid="file-goto-bar">
      <div className="og-filefind__row">
        <span className="og-filefind__label">Go to line</span>
        <input
          ref={inputRef}
          type="text"
          className={cx('og-input og-filefind__goto-input', invalid && 'og-filefind__box--error')}
          data-testid="file-goto-input"
          aria-label="Line number"
          placeholder={`1–${Math.max(1, lineCount)} (or line:col)`}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter') {
              event.preventDefault()
              onSubmit()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              onClose()
            }
          }}
        />
        <button type="button" className="og-btn og-btn--sm" onClick={onSubmit} data-testid="file-goto-submit">
          Go
        </button>
        <IconButton icon={X} label="Close go to line" size="sm" onClick={onClose} data-testid="file-goto-close" />
      </div>
    </div>
  )
}
