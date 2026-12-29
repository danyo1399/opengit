/** The recent runs of the repository's GitHub Actions workflows, in the left panel. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkflowRun } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { copyText } from '@renderer/state/actions/repository'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { openContextMenu, type MenuItem } from '@renderer/state/uiStore'
import { SegmentedControl, Spinner } from '@renderer/ui/Misc'
import { SidePreview } from '@renderer/ui/SidePreview'
import { TooltipContent } from '@renderer/ui/Tooltip'
import { cx } from '@renderer/util/cx'
import { openExternalUrl } from '@renderer/util/externalLinks'
import { compactRelativeTime, shortSha } from '@renderer/util/format'
import { runDuration, runStateOf, workflowRunLabel, workflowRunTooltip } from '@renderer/util/workflowRuns'

type Load =
  | { status: 'loading' }
  | { status: 'unavailable'; reason: string }
  | { status: 'ready'; runs: WorkflowRun[]; slug: string; branch: string }

function WorkflowRunRow({
  run,
  active,
  onOpen,
  onContextMenu,
  onHoverStart,
  onHoverUpdate,
  onHoverEnd,
}: {
  run: WorkflowRun
  active: boolean
  onOpen: (run: WorkflowRun) => void
  onContextMenu: (event: React.MouseEvent, run: WorkflowRun) => void
  onHoverStart: (run: WorkflowRun, el: HTMLElement) => void
  onHoverUpdate: (run: WorkflowRun, el: HTMLElement) => void
  onHoverEnd: (el: HTMLElement) => void
}) {
  const rowRef = useRef<HTMLDivElement>(null)
  const state = runStateOf(run.status, run.conclusion)
  const Icon = state.icon
  const duration = runDuration(run)
  const timestamp = run.updatedAt || run.createdAt

  useEffect(() => {
    const el = rowRef.current
    return () => {
      if (el) onHoverEnd(el)
    }
  }, [onHoverEnd])

  useEffect(() => {
    if (rowRef.current) onHoverUpdate(run, rowRef.current)
  }, [run, onHoverUpdate])

  return (
    <div
      ref={rowRef}
      className={cx('og-row og-run', active && 'og-row--active')}
      data-testid={`workflow-run-${run.id}`}
      data-state={state.stateKey}
      role="button"
      tabIndex={0}
      onMouseEnter={(event) => onHoverStart(run, event.currentTarget)}
      onMouseLeave={(event) => onHoverEnd(event.currentTarget)}
      onClick={() => onOpen(run)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen(run)
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        onContextMenu(event, run)
      }}
    >
      <Icon
        className={state.tone === 'running' ? 'og-run__icon og-run__icon--spin' : 'og-run__icon'}
        data-tone={state.tone}
        aria-label={state.label}
      />
      <div className="og-run__body">
        <div className="og-run__top">
          <span className="og-run__title og-truncate">{run.title || run.name}</span>
          <span className="og-run__time">{compactRelativeTime(timestamp)}</span>
        </div>
        <div className="og-run__meta">
          <span className="og-run__workflow og-truncate">{workflowRunLabel(run)}</span>
          {run.branch && <span className="og-run__ref og-truncate">{run.branch}</span>}
          {run.sha && <span className="og-run__sha">{shortSha(run.sha)}</span>}
          {duration && <span className="og-run__duration">{duration}</span>}
        </div>
      </div>
    </div>
  )
}

export function ActionsSection({ refreshKey = 0 }: { refreshKey?: number } = {}) {
  const store = useRepoStore()
  const path = useRepo((state) => state.path)
  const head = useRepo((state) => state.status?.head)
  const activeRunId = useRepo((state) => (state.view?.kind === 'workflowRun' ? state.view.runId : null))
  // Without a branch, as on a detached HEAD, the runs of every branch are listed.
  const branch = head && (head.type === 'branch' || head.type === 'unborn') ? head.name : ''
  const headSha = head && head.type !== 'unborn' ? head.sha : ''
  const [scope, setScope] = useState<'all' | 'branch'>('all')
  const [load, setLoad] = useState<Load>({ status: 'loading' })
  const [hoveredRun, setHoveredRun] = useState<{ run: WorkflowRun; el: HTMLElement } | null>(null)

  const handleRunHoverStart = useCallback((run: WorkflowRun, el: HTMLElement) => {
    setHoveredRun({ run, el })
  }, [])

  const handleRunHoverUpdate = useCallback((run: WorkflowRun, el: HTMLElement) => {
    setHoveredRun((current) => (current && current.el === el && current.run !== run ? { run, el } : current))
  }, [])

  const handleRunHoverEnd = useCallback((el: HTMLElement) => {
    setHoveredRun((current) => (current && current.el === el ? null : current))
  }, [])

  const effectiveBranch = scope === 'branch' && branch ? branch : ''

  useEffect(() => {
    let cancelled = false
    setLoad({ status: 'loading' })
    void (async () => {
      try {
        const connection = await api.github.connection(path)
        if (cancelled) return
        if (!connection.slug) {
          setLoad({ status: 'unavailable', reason: 'Available for repositories on GitHub.' })
          return
        }
        if (!connection.ready) {
          setLoad({ status: 'unavailable', reason: connection.reason })
          return
        }
        const runs = await api.github.listWorkflowRuns(path, effectiveBranch || undefined)
        if (!cancelled) setLoad({ status: 'ready', runs, slug: connection.slug, branch: effectiveBranch })
      } catch (error) {
        if (!cancelled) setLoad({ status: 'unavailable', reason: errorMessage(error) })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [path, effectiveBranch, headSha, refreshKey])

  const openRun = (run: WorkflowRun): void => store.getState().openView({ kind: 'workflowRun', runId: run.id, initialRun: run })

  const menu = (run: WorkflowRun): MenuItem[] => [
    { label: 'Open details', onSelect: () => openRun(run) },
    { label: 'Open on GitHub', onSelect: () => void openExternalUrl(run.url, 'Could not open on GitHub') },
    ...(run.sha ? [{ label: `Show commit ${shortSha(run.sha)}`, onSelect: () => store.getState().showCommit(run.sha) }] : []),
    { label: 'Copy link', onSelect: () => void copyText(run.url, 'Link') },
  ]

  const hoveredTip = load.status === 'ready' && hoveredRun ? workflowRunTooltip(hoveredRun.run) : ''

  return (
    <div className="og-side__section-content" data-testid="actions-section">
      {branch && load.status !== 'unavailable' && (
        <div className="og-side__controls">
          <SegmentedControl
            label="Workflow runs to show"
            className="og-actions__scope"
            value={scope}
            onChange={setScope}
            options={[
              { value: 'all', label: 'All' },
              { value: 'branch', label: 'This branch', tip: `Only runs on ${branch}` },
            ]}
          />
        </div>
      )}
      {load.status === 'loading' && (
        <div className="og-side__note">
          <Spinner />
          Looking up workflow runs…
        </div>
      )}
      {load.status === 'unavailable' && <div className="og-side__note">{load.reason}</div>}
      {load.status === 'ready' && load.runs.length === 0 && (
        <div className="og-side__note">No workflow runs{load.branch ? ` on ${load.branch}` : ''} yet.</div>
      )}
      {load.status === 'ready' &&
        load.runs.map((run) => (
          <WorkflowRunRow
            key={run.id}
            run={run}
            active={activeRunId === run.id}
            onOpen={openRun}
            onContextMenu={(event, target) => openContextMenu(event, menu(target))}
            onHoverStart={handleRunHoverStart}
            onHoverUpdate={handleRunHoverUpdate}
            onHoverEnd={handleRunHoverEnd}
          />
        ))}
      {load.status === 'ready' && (
        <div className="og-side__foot">
          <span className="og-truncate og-faint">
            {load.slug}
            {load.branch ? ` · ${load.branch}` : ''}
          </span>
        </div>
      )}
      <SidePreview side="left" anchorEl={hoveredTip ? hoveredRun?.el ?? null : null}>
        {hoveredTip ? <TooltipContent text={hoveredTip} /> : null}
      </SidePreview>
    </div>
  )
}
