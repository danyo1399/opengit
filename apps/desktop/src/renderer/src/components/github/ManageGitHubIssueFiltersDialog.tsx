import { useEffect, useId, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDown, ArrowUp, Pencil, Plus, SlidersHorizontal, Trash2, X } from 'lucide-react'
import { useUi } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import type { GitHubIssueFilter } from '@shared/githubIssueFilters'

export interface ManageGitHubIssueFiltersDialogProps {
  slug: string
  filters: readonly GitHubIssueFilter[]
  onCreate: () => void
  onEdit: (filter: GitHubIssueFilter) => void
  onDelete: (filter: GitHubIssueFilter) => Promise<void>
  onReorder: (ids: string[]) => Promise<void>
  onClose: () => void
}

export function ManageGitHubIssueFiltersDialog({
  slug,
  filters,
  onCreate,
  onEdit,
  onDelete,
  onReorder,
  onClose,
}: ManageGitHubIssueFiltersDialogProps) {
  const titleId = useId()
  const [busyId, setBusyId] = useState<string | null>(null)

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

  const move = async (index: number, delta: -1 | 1): Promise<void> => {
    const target = index + delta
    if (target < 0 || target >= filters.length) return
    const next = filters.map((item) => item.id)
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved)
    setBusyId(moved)
    try {
      await onReorder(next)
    } finally {
      setBusyId(null)
    }
  }

  const remove = async (filter: GitHubIssueFilter): Promise<void> => {
    setBusyId(filter.id)
    try {
      await onDelete(filter)
    } finally {
      setBusyId(null)
    }
  }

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
        data-testid="manage-github-filters-dialog"
      >
        <div className="og-issue-filter-dialog__header">
          <div className="og-issue-filter-dialog__title-wrap">
            <SlidersHorizontal className="og-issue-filter-dialog__icon" aria-hidden />
            <div>
              <h2 id={titleId} className="og-dialog__title">
                Manage GitHub Filters
              </h2>
              <div className="og-hint">Saved for {slug || 'this repository'} across all worktrees and profiles.</div>
            </div>
          </div>
          <IconButton icon={X} label="Close" size="sm" onClick={onClose} />
        </div>

        <div className="og-issue-filter-dialog__body">
          {filters.length === 0 ? (
            <div className="og-manage-filters__empty">
              <div className="og-hint">No saved issue filters for {slug || 'this repository'} yet.</div>
              <Button variant="primary" onClick={onCreate}>
                <Plus className="og-btn__icon" aria-hidden />
                Create Filter
              </Button>
            </div>
          ) : (
            <div className="og-manage-filters__list" data-testid="manage-issue-filters-list">
              {filters.map((filter, index) => {
                const disabled = busyId === filter.id
                return (
                  <div
                    key={filter.id}
                    className="og-manage-filters__row"
                    data-testid={`manage-filter-row-${filter.id}`}
                  >
                    <div className="og-manage-filters__meta">
                      <div className="og-manage-filters__name og-truncate">{filter.name}</div>
                      <div className="og-manage-filters__query og-truncate">
                        {filter.query.trim() ? filter.query : 'All open issues'}
                      </div>
                    </div>
                    <div className="og-manage-filters__actions">
                      <IconButton
                        icon={ArrowUp}
                        label={`Move ${filter.name} up`}
                        size="sm"
                        disabled={disabled || index === 0}
                        onClick={() => void move(index, -1)}
                      />
                      <IconButton
                        icon={ArrowDown}
                        label={`Move ${filter.name} down`}
                        size="sm"
                        disabled={disabled || index === filters.length - 1}
                        onClick={() => void move(index, 1)}
                      />
                      <IconButton
                        icon={Pencil}
                        label={`Edit ${filter.name}`}
                        size="sm"
                        disabled={disabled}
                        onClick={() => onEdit(filter)}
                      />
                      <IconButton
                        icon={Trash2}
                        label={`Delete ${filter.name}`}
                        size="sm"
                        disabled={disabled}
                        onClick={() => void remove(filter)}
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className="og-dialog__footer">
          <div className="og-dialog__actions">
            <Button onClick={onCreate}>
              <Plus className="og-btn__icon" aria-hidden />
              Create Filter
            </Button>
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
