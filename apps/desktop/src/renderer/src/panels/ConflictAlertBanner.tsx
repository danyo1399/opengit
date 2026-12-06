/**
 * Proactive conflict and overlap banners shown above the repository workspace
 * when no operation is in progress: warns when the target branch has
 * conflicting changes, or when sibling worktrees / active branches touch
 * overlapping files and line ranges.
 */
import { useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, FolderGit2, GitBranch, GitMerge, X } from 'lucide-react'
import { mergeDialog } from '@renderer/state/actions/merge'
import { startRebase } from '@renderer/state/actions/drop'
import { openWorktree } from '@renderer/state/actions/worktrees'
import { useApp } from '@renderer/state/appStore'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { Banner } from '@renderer/ui/Misc'
import { countLabel } from '@renderer/util/format'

function formatLineRanges(ranges: readonly { start: number; end: number }[]): string {
  if (ranges.length === 0) return ''
  return ranges.map((r) => (r.start === r.end ? `L${r.start}` : `L${r.start}–${r.end}`)).join(', ')
}

export function ConflictAlertBanner() {
  const store = useRepoStore()
  const predictTargetConflicts = useApp((state) => state.settings.predictTargetConflicts)
  const overlappingLinesWarning = useApp((state) => state.settings.previewFeatures.overlappingLinesWarning)
  const operation = useRepo((state) => state.operation)
  const targetConflicts = useRepo((state) => state.targetConflicts)
  const overlaps = useRepo((state) => state.overlaps)
  const worktrees = useRepo((state) => state.worktrees)
  const dismissedConflictKey = useRepo((state) => state.dismissedConflictKey)
  const dismissedOverlapKey = useRepo((state) => state.dismissedOverlapKey)

  const [conflictsExpanded, setConflictsExpanded] = useState(false)
  const [overlapsExpanded, setOverlapsExpanded] = useState(false)

  if ((!predictTargetConflicts && !overlappingLinesWarning) || operation !== null) return null

  const conflictKey = targetConflicts ? `${targetConflicts.targetRef}\0${targetConflicts.conflicted.join('\0')}` : null
  const showConflict =
    predictTargetConflicts &&
    targetConflicts !== null &&
    targetConflicts.conflicted.length > 0 &&
    conflictKey !== dismissedConflictKey

  const overlapKey = overlaps
    ? overlaps.overlaps.map((o) => `${o.refOrPath}:${o.files.map((f) => f.path).join(',')}`).join('\0')
    : null
  const showOverlap =
    overlappingLinesWarning &&
    overlaps !== null &&
    overlaps.overlaps.length > 0 &&
    overlapKey !== dismissedOverlapKey

  if (!showConflict && !showOverlap) return null

  const hasExactLineOverlap =
    showOverlap && overlaps.overlaps.some((o) => o.files.some((f) => f.lineOverlaps.length > 0))

  return (
    <>
      {showConflict && (
        <Banner
          tone="warning"
          icon={AlertTriangle}
          className="og-operation og-conflict-alert"
          testId="target-conflict-banner"
        >
          <div className="og-conflict-alert__content">
            <div className="og-conflict-alert__summary">
              <strong>
                {countLabel(targetConflicts.conflicted.length, 'conflict')} ahead with{' '}
                <span className="mono">{targetConflicts.targetName}</span>.
              </strong>{' '}
              <span className="og-muted">
                {targetConflicts.behind > 0
                  ? `${countLabel(targetConflicts.behind, 'new commit')} on ${targetConflicts.targetName} conflict with your branch: `
                  : 'Incoming changes conflict with your branch: '}
                <span className="mono">{targetConflicts.conflicted.slice(0, 3).join(', ')}</span>
                {targetConflicts.conflicted.length > 3 && ` +${targetConflicts.conflicted.length - 3} more`}
              </span>
              {targetConflicts.conflicted.length > 1 && (
                <button
                  type="button"
                  className="og-conflict-alert__toggle"
                  onClick={() => setConflictsExpanded((v) => !v)}
                >
                  {conflictsExpanded ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
                  {conflictsExpanded ? 'Hide files' : 'Show files'}
                </button>
              )}
            </div>
            {conflictsExpanded && (
              <ul className="og-conflict-alert__files">
                {targetConflicts.conflicted.map((file) => (
                  <li key={file} className="mono selectable">
                    {file}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <span className="og-operation__actions">
            <Button
              size="sm"
              variant="primary"
              icon={GitMerge}
              data-testid="target-conflict-merge"
              onClick={() => void mergeDialog(store, targetConflicts.targetName)}
            >
              Merge {targetConflicts.targetName}
            </Button>
            <Button
              size="sm"
              data-testid="target-conflict-rebase"
              onClick={() => void startRebase(store, targetConflicts.targetRef)}
            >
              Rebase
            </Button>
            <IconButton
              icon={X}
              label="Dismiss target-branch conflict alert"
              size="sm"
              onClick={() => store.getState().dismissTargetConflicts()}
            />
          </span>
        </Banner>
      )}

      {showOverlap && (
        <Banner
          tone={hasExactLineOverlap ? 'warning' : 'info'}
          icon={GitBranch}
          className="og-operation og-conflict-alert"
          testId="overlap-alert-banner"
        >
          <div className="og-conflict-alert__content">
            <div className="og-conflict-alert__summary">
              <strong>
                {hasExactLineOverlap ? 'Overlapping lines' : 'Overlapping files'} in{' '}
                {countLabel(overlaps.overlaps.length, 'other branch or worktree')}.
              </strong>{' '}
              <span className="og-muted">
                {overlaps.overlaps
                  .slice(0, 2)
                  .map((o) => `${o.name} (${countLabel(o.files.length, 'file')})`)
                  .join(', ')}
                {overlaps.overlaps.length > 2 && ` +${overlaps.overlaps.length - 2} more`}
              </span>
              <button
                type="button"
                className="og-conflict-alert__toggle"
                data-testid="overlap-toggle-details"
                onClick={() => setOverlapsExpanded((v) => !v)}
              >
                {overlapsExpanded ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
                {overlapsExpanded ? 'Hide details' : 'Details'}
              </button>
            </div>
            {overlapsExpanded && (
              <ul className="og-conflict-alert__overlaps">
                {overlaps.overlaps.map((item) => {
                  const wt = item.source === 'worktree' ? worktrees.find((w) => w.path === item.refOrPath) : undefined
                  return (
                    <li key={item.refOrPath} className="og-conflict-alert__overlap-item">
                      <span className="og-conflict-alert__overlap-head">
                        {item.source === 'worktree' ? <FolderGit2 aria-hidden /> : <GitBranch aria-hidden />}
                        <strong className="mono">{item.name}</strong>
                        {item.author && <span className="og-muted">by {item.author}</span>}
                        {wt && (
                          <Button size="sm" onClick={() => openWorktree(wt)}>
                            Open worktree
                          </Button>
                        )}
                        {item.source !== 'worktree' && (
                          <Button
                            size="sm"
                            onClick={() =>
                              store.getState().openView({
                                kind: 'diff',
                                target: {
                                  kind: 'range',
                                  from: 'HEAD',
                                  to: item.refOrPath,
                                  title: `HEAD vs ${item.name}`,
                                },
                              })
                            }
                          >
                            Compare
                          </Button>
                        )}
                      </span>
                      <span className="og-conflict-alert__overlap-files mono">
                        {item.files
                          .map((f) =>
                            f.lineOverlaps.length > 0 ? `${f.path} (${formatLineRanges(f.lineOverlaps)})` : f.path,
                          )
                          .join(', ')}
                      </span>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
          <span className="og-operation__actions">
            <IconButton
              icon={X}
              label="Dismiss overlap alert"
              size="sm"
              onClick={() => store.getState().dismissOverlaps()}
            />
          </span>
        </Banner>
      )}
    </>
  )
}
