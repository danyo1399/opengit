/** The recent runs of the repository's GitHub Actions workflows on the current branch, in the left panel. */
import { useEffect, useState } from 'react'
import { Ban, CheckCircle2, Clock, Loader2, RefreshCw, SkipForward, XCircle } from 'lucide-react'
import type { WorkflowRun } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { useRepo } from '@renderer/state/repoStore'
import { IconButton } from '@renderer/ui/Button'
import { Spinner } from '@renderer/ui/Misc'
import { relativeTime } from '@renderer/util/format'

type Load =
  | { status: 'loading' }
  | { status: 'unavailable'; reason: string }
  | { status: 'ready'; runs: WorkflowRun[]; slug: string; branch: string }

/** The mark of a run's state, and what it is called. */
function stateOf(run: WorkflowRun): { icon: typeof Ban; label: string; tone: 'success' | 'danger' | 'running' | 'muted' } {
  if (run.status === 'in_progress') return { icon: Loader2, label: 'Running', tone: 'running' }
  if (run.status === 'queued') return { icon: Clock, label: 'Queued', tone: 'muted' }
  switch (run.conclusion) {
    case 'success':
      return { icon: CheckCircle2, label: 'Succeeded', tone: 'success' }
    case 'failure':
    case 'timed_out':
      return { icon: XCircle, label: run.conclusion === 'timed_out' ? 'Timed out' : 'Failed', tone: 'danger' }
    case 'cancelled':
      return { icon: Ban, label: 'Cancelled', tone: 'muted' }
    case 'skipped':
      return { icon: SkipForward, label: 'Skipped', tone: 'muted' }
    default:
      return { icon: XCircle, label: 'Finished', tone: 'muted' }
  }
}

export function ActionsSection() {
  const path = useRepo((state) => state.path)
  const head = useRepo((state) => state.status?.head)
  // Without a branch, as on a detached HEAD, the runs of every branch are listed.
  const branch = head && (head.type === 'branch' || head.type === 'unborn') ? head.name : ''
  const [load, setLoad] = useState<Load>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)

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
        const runs = await api.github.listWorkflowRuns(path, branch || undefined)
        if (!cancelled) setLoad({ status: 'ready', runs, slug: connection.slug, branch })
      } catch (error) {
        if (!cancelled) setLoad({ status: 'unavailable', reason: errorMessage(error) })
      }
    })()
    return () => {
      cancelled = true
    }
    // Reloaded for another branch, or when asked: pushes and pulls change what ran, and the
    // list is asked for again then by the next change of branch rather than on every keystroke.
  }, [path, branch, attempt])

  return (
    <div data-testid="actions-section">
      {load.status === 'loading' && (
        <div className="og-side__note">
          <Spinner />
          Looking up workflow runs…
        </div>
      )}
      {load.status === 'unavailable' && <div className="og-side__note">{load.reason}</div>}
      {load.status === 'ready' && load.runs.length === 0 && <div className="og-side__note">No workflow runs{load.branch ? ` on ${load.branch}` : ''} yet.</div>}
      {load.status === 'ready' &&
        load.runs.map((run) => {
          const state = stateOf(run)
          const Icon = state.icon
          return (
            <div
              key={run.id}
              className="og-row og-run"
              data-testid={`workflow-run-${run.id}`}
              data-state={state.label.toLowerCase().replace(' ', '-')}
              role="button"
              tabIndex={0}
              data-tip={`${run.title}\n${run.event} · ${relativeTime(run.updatedAt || run.createdAt)}`}
              onClick={() => void api.app.openExternal(run.url)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void api.app.openExternal(run.url)
              }}
            >
              <Icon className={state.tone === 'running' ? 'og-run__icon og-run__icon--spin' : 'og-run__icon'} data-tone={state.tone} aria-label={state.label} />
              <span className="og-row__label og-truncate">{run.name || run.title}</span>
              <span className="og-run__time">{relativeTime(run.updatedAt || run.createdAt)}</span>
            </div>
          )
        })}
      {load.status === 'ready' && (
        <div className="og-side__foot">
          <span className="og-truncate og-faint">
            {load.slug}
            {load.branch ? ` · ${load.branch}` : ''}
          </span>
          <IconButton icon={RefreshCw} label="Refresh workflow runs" size="sm" onClick={() => setAttempt((value) => value + 1)} />
        </div>
      )}
    </div>
  )
}
