/**
 * Proactive overlap banner shown above the repository workspace when no
 * operation is in progress: warns when sibling worktrees / active branches
 * touch overlapping files and line ranges.
 */
import { useState } from 'react'
import { ChevronDown, ChevronRight, FolderGit2, GitBranch, X } from 'lucide-react'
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
  const overlappingLinesWarning = useApp((state) => state.settings.previewFeatures.overlappingLinesWarning)
  const operation = useRepo((state) => state.operation)
  const overlaps = useRepo((state) => state.overlaps)
  const worktrees = useRepo((state) => state.worktrees)
  const dismissedOverlapKey = useRepo((state) => state.dismissedOverlapKey)

  const [overlapsExpanded, setOverlapsExpanded] = useState(false)

  if (!overlappingLinesWarning || operation !== null) return null

  const overlapKey = overlaps
    ? overlaps.overlaps.map((o) => `${o.refOrPath}:${o.files.map((f) => f.path).join(',')}`).join('\0')
    : null
  const showOverlap =
    overlappingLinesWarning &&
    overlaps !== null &&
    overlaps.overlaps.length > 0 &&
    overlapKey !== dismissedOverlapKey

  if (!showOverlap) return null

  const hasExactLineOverlap = overlaps.overlaps.some((o) => o.files.some((f) => f.lineOverlaps.length > 0))

  return (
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
  )
}
