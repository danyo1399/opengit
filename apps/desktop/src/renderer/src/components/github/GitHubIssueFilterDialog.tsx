import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CheckCircle2, CircleAlert, FunnelPlus, X } from 'lucide-react'
import { errorMessage } from '@renderer/api/client'
import { openOnGitHub } from '@renderer/state/actions/github'
import { useUi } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'
import {
  GITHUB_FILTER_SYNTAX_HELP_URL,
  GITHUB_FILTER_SYNTAX_OPERATORS,
  validateGitHubIssueFilterName,
  validateGitHubIssueFilterQuery,
  type GitHubIssueFilter,
  type GitHubIssueFilterInput,
} from '@shared/githubIssueFilters'

export interface GitHubIssueFilterDialogProps {
  mode: 'create' | 'edit'
  slug: string
  existingFilters: readonly GitHubIssueFilter[]
  initialName?: string
  initialQuery?: string
  editingFilter?: GitHubIssueFilter
  onSave: (input: GitHubIssueFilterInput) => Promise<void>
  onDelete?: (filter: GitHubIssueFilter) => Promise<void>
  onClose: () => void
}

export function GitHubIssueFilterDialog({
  mode,
  slug,
  existingFilters,
  initialName = '',
  initialQuery = '',
  editingFilter,
  onSave,
  onDelete,
  onClose,
}: GitHubIssueFilterDialogProps) {
  const titleId = useId()
  const nameId = useId()
  const queryId = useId()
  const nameInputRef = useRef<HTMLInputElement>(null)
  const queryInputRef = useRef<HTMLInputElement>(null)

  const [name, setName] = useState(editingFilter?.name ?? initialName)
  const [query, setQuery] = useState(editingFilter?.query ?? initialQuery)
  const [nameTouched, setNameTouched] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState('')

  const nameError = validateGitHubIssueFilterName(name, existingFilters, editingFilter?.id)
  const visibleNameError = (nameTouched || submitted) && nameError ? nameError : undefined
  const queryValidation = validateGitHubIssueFilterQuery(query)

  useEffect(() => {
    nameInputRef.current?.focus()
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (useUi.getState().dialog !== null) return
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onClose])

  const appendOperator = useCallback((example: string) => {
    setQuery((current) => {
      const trimmed = current.trimEnd()
      return trimmed ? `${trimmed} ${example}` : example
    })
    requestAnimationFrame(() => queryInputRef.current?.focus())
  }, [])

  const handleSubmit = useCallback(
    async (event?: React.FormEvent) => {
      event?.preventDefault()
      setSubmitted(true)
      setSubmitError('')
      if (nameError || !queryValidation.valid || busy) return
      setBusy(true)
      try {
        await onSave({
          ...(editingFilter ? { id: editingFilter.id } : {}),
          name: name.trim(),
          query: query.trim(),
        })
        onClose()
      } catch (error) {
        setSubmitError(errorMessage(error))
      } finally {
        setBusy(false)
      }
    },
    [busy, editingFilter, name, nameError, onClose, onSave, query, queryValidation.valid],
  )

  const handleDelete = useCallback(async () => {
    if (!editingFilter || !onDelete || busy) return
    setBusy(true)
    setSubmitError('')
    try {
      await onDelete(editingFilter)
    } catch (error) {
      setSubmitError(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }, [busy, editingFilter, onDelete])

  return createPortal(
    <div
      className="og-overlay og-issue-filter-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="og-dialog og-dialog--lg og-issue-filter-dialog"
        data-testid="github-filter-dialog"
      >
        <div className="og-issue-filter-dialog__header">
          <div className="og-issue-filter-dialog__title-wrap">
            <FunnelPlus className="og-issue-filter-dialog__icon" aria-hidden />
            <h2 id={titleId} className="og-dialog__title">
              {mode === 'edit' ? 'Edit GitHub Filter' : 'Create GitHub Filter'}
            </h2>
          </div>
          <IconButton icon={X} label="Close" size="sm" onClick={onClose} />
        </div>

        <form className="og-issue-filter-dialog__body" onSubmit={(event) => void handleSubmit(event)}>
          <div className="og-field">
            <label className="og-field__label" htmlFor={nameId}>
              Filter Name
            </label>
            <input
              ref={nameInputRef}
              id={nameId}
              type="text"
              className={cx('og-input', visibleNameError && 'og-input--invalid')}
              placeholder="Enter a name for this filter"
              data-testid="github-filter-name"
              value={name}
              aria-invalid={visibleNameError ? true : undefined}
              onChange={(event) => {
                setName(event.target.value)
                setNameTouched(true)
                setSubmitError('')
              }}
            />
            {visibleNameError && (
              <div className="og-error-text" data-testid="github-filter-name-error">
                {visibleNameError}
              </div>
            )}
          </div>

          <div className="og-field">
            <label className="og-field__label" htmlFor={queryId}>
              Filter Issues in {slug || 'repository'}
            </label>
            <div className="og-issue-filter__query-wrap">
              {queryValidation.valid ? (
                <CheckCircle2
                  className="og-issue-filter__query-icon og-issue-filter__query-icon--valid"
                  aria-label="Valid filter query"
                  data-testid="github-filter-query-valid"
                />
              ) : (
                <CircleAlert
                  className="og-issue-filter__query-icon og-issue-filter__query-icon--invalid"
                  aria-label="Invalid filter query"
                  data-testid="github-filter-query-invalid"
                />
              )}
              <input
                ref={queryInputRef}
                id={queryId}
                type="text"
                className={cx('og-input og-input--mono', !queryValidation.valid && 'og-input--invalid')}
                placeholder="Enter a query to filter issues. A blank query will return all open issues."
                data-testid="github-filter-query"
                value={query}
                aria-invalid={!queryValidation.valid ? true : undefined}
                onChange={(event) => {
                  setQuery(event.target.value)
                  setSubmitError('')
                }}
              />
            </div>
            {!queryValidation.valid && queryValidation.error && (
              <div className="og-error-text" data-testid="github-filter-query-error">
                {queryValidation.error}
              </div>
            )}
          </div>

          {submitError && (
            <div className="og-error-text" role="alert">
              {submitError}
            </div>
          )}

          <div className="og-issue-filter-dialog__actions">
            <Button
              type="submit"
              variant="primary"
              className="og-issue-filter-dialog__submit"
              data-testid="github-filter-submit"
              disabled={busy || Boolean(nameError) || !queryValidation.valid}
            >
              {busy ? 'Saving…' : mode === 'edit' ? 'Save Filter' : 'Create Filter'}
            </Button>
            {mode === 'edit' && onDelete && editingFilter && (
              <Button
                type="button"
                variant="danger"
                data-testid="github-filter-delete"
                disabled={busy}
                onClick={() => void handleDelete()}
              >
                Delete Filter
              </Button>
            )}
            <Button type="button" onClick={onClose}>
              Cancel
            </Button>
          </div>

          <div className="og-issue-filter__syntax">
            <div className="og-issue-filter__syntax-title">GitHub Filter Syntax</div>
            <div className="og-hint">
              Read more about filtering issue trackers on{' '}
              <button
                type="button"
                className="og-link"
                onClick={() => openOnGitHub(GITHUB_FILTER_SYNTAX_HELP_URL)}
              >
                GitHub Docs
              </button>
              . Saved filters apply to this repository across all worktrees and profiles.
            </div>
            <div className="og-issue-filter__syntax-heading">Common operators:</div>
            <div className="og-issue-filter__syntax-list">
              {GITHUB_FILTER_SYNTAX_OPERATORS.map((op) => (
                <div key={op.label} className="og-filter-syntax__row">
                  <span className="og-filter-syntax__label">{op.label}:</span>
                  {op.examples.map((example, index) => (
                    <span key={example} className="og-filter-syntax__item">
                      {index > 0 && <span className="og-filter-syntax__or">or</span>}
                      <button
                        type="button"
                        className="og-filter-syntax__chip"
                        onClick={() => appendOperator(example)}
                      >
                        {example}
                      </button>
                    </span>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  )
}
