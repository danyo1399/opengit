import { useEffect, useState } from 'react'
import type { RebaseStep } from '@opengit/core'
import { AlertTriangle, ArrowDown, ArrowUp, GripVertical } from 'lucide-react'
import { api } from '@renderer/api/client'
import { rebaseOnto } from '@renderer/state/actions'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { Banner, EmptyState } from '@renderer/ui/Misc'
import { ViewFrame } from './RepoView'
import { countLabel, shortSha } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'

type Action = RebaseStep['action']

const ACTIONS: { value: Action; label: string; hint: string }[] = [
  { value: 'pick', label: 'Pick', hint: 'Apply the commit as it is' },
  { value: 'reword', label: 'Reword', hint: 'Apply the commit with a different message' },
  { value: 'edit', label: 'Edit', hint: 'Stop here so the commit can be amended' },
  { value: 'squash', label: 'Squash', hint: 'Combine with the commit above, editing the combined message' },
  { value: 'fixup', label: 'Fixup', hint: 'Combine with the commit above, discarding this message' },
  { value: 'drop', label: 'Drop', hint: 'Leave the commit out' },
]

/** Why the plan cannot start, or undefined when it can. */
export function validateSteps(steps: readonly RebaseStep[]): string | undefined {
  // Dropping every commit is allowed: the branch then simply points at the base commit.
  const first = steps.find((step) => step.action !== 'drop')
  if (first && (first.action === 'squash' || first.action === 'fixup')) {
    return 'The first commit cannot be squashed: there is nothing before it to combine with.'
  }
  return undefined
}

/**
 * Plan an interactive rebase: reorder commits, squash or fix them up, reword,
 * stop to edit, or drop them. The branch is then replayed onto `onto`.
 */
export function RebaseView({ onto, steps }: { onto: string; steps: RebaseStep[] }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const commits = useRepo((state) => state.commits)
  // Oldest first: the order git applies them in.
  const [order, setOrder] = useState<RebaseStep[]>(steps)
  const [error, setError] = useState('')
  const [dragging, setDragging] = useState<number | null>(null)
  const [predictedConflicts, setPredictedConflicts] = useState<string[]>([])
  const base = commits.find((commit) => commit.sha === onto)

  useEffect(() => {
    let cancelled = false
    setPredictedConflicts([])
    void api.git.previewMerge(repoPath, onto).then(
      (preview) => {
        if (!cancelled && !preview.clean) setPredictedConflicts(preview.conflicted)
      },
      () => {},
    )
    return () => {
      cancelled = true
    }
  }, [repoPath, onto])

  const update = (index: number, patch: Partial<RebaseStep>) => setOrder((current) => current.map((step, at) => (at === index ? { ...step, ...patch } : step)))
  const move = (from: number, to: number) =>
    setOrder((current) => {
      const next = [...current]
      const [item] = next.splice(from, 1)
      next.splice(to, 0, item)
      return next
    })

  const start = async () => {
    const problem = validateSteps(order)
    if (problem) {
      setError(problem)
      return
    }
    const outcome = await rebaseOnto(store, onto, order)
    // Once the rebase has started the graph takes over: a run that stopped on conflicts announces
    // itself in the banner, which leads to the merge tool. One that could not start keeps the editor.
    if (outcome) store.getState().closeView()
  }

  return (
    <ViewFrame
      className="og-rebase"
      title={
        <span data-testid="rebase-title">
          Interactive rebase onto <span className="mono">{shortSha(onto)}</span>
          {base ? ` ${base.summary}` : ''}
        </span>
      }
      onBack={() => store.getState().closeView()}
      actions={
        <>
          <Button onClick={() => store.getState().closeView()}>Cancel</Button>
          <Button variant="primary" onClick={() => void start()} data-testid="start-rebase">
            Start rebase
          </Button>
        </>
      }
    >
      <div className="og-rebase__hint og-muted">Commits are applied from top to bottom. Drag to reorder, or choose what to do with each one.</div>
      {predictedConflicts.length > 0 && (
        <Banner tone="warning" icon={AlertTriangle} testId="rebase-conflict-preview">
          <strong>Rebasing onto {shortSha(onto)} is likely to conflict in {countLabel(predictedConflicts.length, 'file')}:</strong>{' '}
          <span className="mono">
            {predictedConflicts.slice(0, 4).join(', ')}
            {predictedConflicts.length > 4 ? ` +${predictedConflicts.length - 4} more` : ''}
          </span>
        </Banner>
      )}
      {error && (
        <div className="og-error-text" role="alert">
          {error}
        </div>
      )}
      {order.length === 0 && <EmptyState title="No commits to rebase">The current branch has no commits after this one.</EmptyState>}
      {order.length > 0 && order.every((step) => step.action === 'drop') && (
        <div className="og-hint og-rebase__hint">Every commit is dropped: the branch will point at the base commit.</div>
      )}
      <div className="og-rebase__list">
        {order.map((step, index) => {
          const commit = commits.find((item) => item.sha === step.sha)
          const spec = ACTIONS.find((action) => action.value === step.action)
          const needsMessage = step.action === 'squash' || step.action === 'reword'
          return (
            <div
              key={step.sha}
              className={cx('og-rebase__row', step.action === 'drop' && 'og-rebase__row--dropped', dragging === index && 'og-rebase__row--dragging')}
              draggable
              onDragStart={() => setDragging(index)}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault()
                if (dragging !== null && dragging !== index) move(dragging, index)
                setDragging(null)
              }}
              onDragEnd={() => setDragging(null)}
            >
              <GripVertical className="og-rebase__grip" aria-hidden />
              <IconButton icon={ArrowUp} label="Move up" size="sm" disabled={index === 0} onClick={() => move(index, index - 1)} />
              <IconButton icon={ArrowDown} label="Move down" size="sm" disabled={index === order.length - 1} onClick={() => move(index, index + 1)} />
              <select
                className="og-select og-rebase__action"
                aria-label={`Action for ${shortSha(step.sha)}`}
                value={step.action}
                data-tip={spec?.hint}
                onChange={(event) => update(index, { action: event.target.value as Action })}
              >
                {ACTIONS.map((action) => (
                  <option key={action.value} value={action.value}>
                    {action.label}
                  </option>
                ))}
              </select>
              <span className="og-rebase__sha mono">{shortSha(step.sha)}</span>
              {needsMessage ? (
                <textarea
                  className="og-textarea og-textarea--mono og-rebase__message selectable"
                  aria-label={`Message for ${shortSha(step.sha)}`}
                  rows={2}
                  placeholder={step.action === 'squash' ? 'Combined message. Leave empty to keep both messages.' : 'New commit message'}
                  value={step.message ?? ''}
                  onChange={(event) => update(index, { message: event.target.value })}
                />
              ) : (
                <span className="og-truncate">
                  {commit ? commit.summary : <span className="og-faint">Loading…</span>}
                  {commit && <span className="og-faint"> · {commit.author.name}</span>}
                </span>
              )}
            </div>
          )
        })}
      </div>
    </ViewFrame>
  )
}
