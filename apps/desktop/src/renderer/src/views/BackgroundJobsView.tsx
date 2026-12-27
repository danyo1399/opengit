/**
 * Background jobs view: live list of running, queued, and recent retained
 * durable background jobs with filter chips and cancel/retry actions.
 */
import { useEffect, useState } from 'react'
import { AlertTriangle, Clock, Layers, RefreshCw, RotateCcw, XCircle } from 'lucide-react'
import {
  isTerminalJobState,
  normalizeJobCreatedBy,
  type JobCreatedByKind,
  type JobSummary,
  type JobWaitingReason,
} from '@shared/jobs'
import { useJobs, type JobFilterChip } from '@renderer/state/jobsStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { Toggle } from '@renderer/ui/Field'
import { Banner, EmptyState } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { formatDuration, fullDateTime, relativeTime } from '@renderer/util/format'
import '../styles/jobs.css'

const FILTER_CHIPS: ReadonlyArray<{ id: JobFilterChip; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'queued', label: 'Queued' },
  { id: 'running', label: 'Running' },
  { id: 'failed', label: 'Failed' },
]

function formatScheduleTime(timestamp: number): string {
  const date = new Date(timestamp)
  const hhmm = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })
  const now = new Date()
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return hhmm
  }
  const day = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  return `${day} ${hhmm}`
}

function formatWaitingReason(reason: JobWaitingReason | null): string | null {
  if (!reason) return null
  switch (reason.type) {
    case 'scheduled':
      return `scheduled for ${formatScheduleTime(reason.runAt)}`
    case 'mutex':
      return `waiting on ${reason.mutexKey}`
    case 'scheduler':
      return `waiting on ${reason.schedulerKey}`
    case 'concurrency':
      return `waiting on ${reason.key} (${reason.limit} running)`
    case 'unknown-kind':
      return `unregistered kind (${reason.kind})`
  }
}

function formatCreatorDisplay(createdBy: JobSummary['createdBy']): {
  text: string
  tip: string
  kind: JobCreatedByKind
  botId?: string
} {
  const actor = normalizeJobCreatedBy(createdBy)
  switch (actor.kind) {
    case 'bot': {
      const displayName = actor.botName || actor.botId
      const text = `Created by ${displayName}`
      const tip =
        actor.botName && actor.botName !== actor.botId ? `Created by ${actor.botName} (${actor.botId})` : text
      return { text, tip, kind: 'bot', botId: actor.botId }
    }
    case 'user':
      return { text: 'Created by you', tip: 'Created by you', kind: 'user' }
    case 'system': {
      const text = 'Created by system'
      const tip = actor.source ? `Created by system (${actor.source})` : text
      return { text, tip, kind: 'system' }
    }
  }
}

function formatStateLabel(state: JobSummary['state']): string {
  switch (state) {
    case 'running':
      return 'Running'
    case 'queued':
      return 'Queued'
    case 'done':
      return 'Done'
    case 'failed':
      return 'Failed'
    case 'cancelled':
      return 'Cancelled'
  }
}

function formatTiming(job: JobSummary, now: number): { text: string; tip: string } {
  if (job.state === 'running' && job.startedAt !== null) {
    const elapsed = Math.max(0, now - job.startedAt)
    return {
      text: `Started ${relativeTime(job.startedAt, now)} (${formatDuration(elapsed)})`,
      tip: `Started ${fullDateTime(job.startedAt)}`,
    }
  }
  if (job.state === 'queued') {
    return {
      text: `Queued ${relativeTime(job.createdAt, now)}`,
      tip: `Created ${fullDateTime(job.createdAt)} · Run at ${fullDateTime(job.runAt)}`,
    }
  }
  if (job.finishedAt !== null) {
    const dur = job.startedAt !== null ? Math.max(0, job.finishedAt - job.startedAt) : null
    const durPart = dur !== null ? ` (${formatDuration(dur)})` : ''
    return {
      text: `Finished ${relativeTime(job.finishedAt, now)}${durPart}`,
      tip: `${job.startedAt !== null ? `Started ${fullDateTime(job.startedAt)} · ` : ''}Finished ${fullDateTime(job.finishedAt)}`,
    }
  }
  return {
    text: `Updated ${relativeTime(job.updatedAt, now)}`,
    tip: `Updated ${fullDateTime(job.updatedAt)}`,
  }
}

function JobRow({
  job,
  now,
  busy,
  onCancel,
  onRetry,
}: {
  job: JobSummary
  now: number
  busy: 'cancelling' | 'retrying' | undefined
  onCancel: (id: string) => void
  onRetry: (id: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const waitingText = job.state === 'queued' ? formatWaitingReason(job.waitingReason) : null
  const timing = formatTiming(job, now)
  const creator = formatCreatorDisplay(job.createdBy)
  const canCancel = job.state === 'queued' || job.state === 'running'
  const canRetry = isTerminalJobState(job.state)
  const hasDetail = Boolean(job.lastError || job.resultSummary)
  const resultTone = job.resultTone ?? 'default'
  const hasAlertResult = job.state === 'done' && (resultTone === 'warning' || resultTone === 'danger')
  const badgeToneClass = hasAlertResult ? `og-jobs__badge--${resultTone}` : `og-jobs__badge--${job.state}`
  const badgeTip = hasAlertResult
    ? 'Job completed, but the workflow run failed. Inspect or retry the run in the Workflows view.'
    : undefined

  return (
    <div
      className={cx('og-jobs__row', `og-jobs__row--${job.state}`, hasDetail && 'og-jobs__row--expandable')}
      data-testid="job-row"
      data-job-id={job.id}
      data-job-state={job.state}
      data-job-kind={job.kind}
      data-job-internal={job.internal ? 'true' : 'false'}
      data-job-result-tone={resultTone}
      data-job-created-by-kind={creator.kind}
      data-job-created-by-bot-id={creator.botId}
    >
      <div
        className="og-jobs__row-main"
        onClick={() => {
          if (hasDetail) setExpanded((v) => !v)
        }}
      >
        <span
          className={cx('og-jobs__badge', badgeToneClass)}
          data-testid="job-state-badge"
          data-tone={hasAlertResult ? resultTone : job.state}
          data-tip={badgeTip}
        >
          {job.state === 'running' && <span className="og-spinner og-jobs__spinner" aria-hidden />}
          {hasAlertResult && <AlertTriangle className="og-jobs__badge-icon" aria-hidden />}
          {formatStateLabel(job.state)}
        </span>

        <div className="og-jobs__identity">
          <div className="og-jobs__title-line">
            <span className="og-jobs__label" data-testid="job-label">
              {job.label}
            </span>
            {job.target && (
              <span className="og-jobs__target og-truncate" data-testid="job-target" data-tip={job.target}>
                {job.target}
              </span>
            )}
          </div>
          {job.description && (
            <div
              className="og-jobs__description og-truncate"
              data-testid="job-description"
              data-tip={job.description}
            >
              {job.description}
            </div>
          )}
          <div className="og-jobs__meta-line">
            <span
              className={cx('og-jobs__creator og-truncate', `og-jobs__creator--${creator.kind}`)}
              data-testid="job-created-by"
              data-created-by-kind={creator.kind}
              data-tip={creator.tip}
            >
              {creator.text}
            </span>
            <span className="og-jobs__attempts mono" data-testid="job-attempts">
              Attempt {job.attempts}/{job.maxAttempts}
            </span>
            <span className="og-jobs__timing" data-testid="job-timing" data-tip={timing.tip}>
              {timing.text}
            </span>
            {waitingText && (
              <span className="og-jobs__waiting" data-testid="job-waiting">
                <Clock className="og-jobs__waiting-icon" aria-hidden />
                {waitingText}
              </span>
            )}
            {!expanded && job.resultSummary && (
              <span
                className={cx(
                  'og-jobs__result og-truncate',
                  resultTone !== 'default' && `og-jobs__result--${resultTone}`,
                )}
                data-testid="job-result"
                data-tone={resultTone}
                data-tip={job.resultSummary}
              >
                {job.resultSummary}
              </span>
            )}
            {!expanded && job.lastError && (
              <span className="og-jobs__error og-truncate" data-testid="job-error" data-tip={job.lastError}>
                {job.lastError}
              </span>
            )}
          </div>
        </div>

        <div
          className="og-jobs__actions"
          onClick={(event) => event.stopPropagation()}
        >
          {canCancel && (
            <Button
              size="sm"
              variant="default"
              disabled={Boolean(busy)}
              onClick={() => onCancel(job.id)}
              data-testid="job-cancel"
            >
              <XCircle className="og-btn__icon" aria-hidden />
              {busy === 'cancelling' ? 'Cancelling…' : 'Cancel'}
            </Button>
          )}
          {canRetry && (
            <Button
              size="sm"
              variant="default"
              disabled={Boolean(busy)}
              onClick={() => onRetry(job.id)}
              data-testid="job-retry"
            >
              <RotateCcw className="og-btn__icon" aria-hidden />
              {busy === 'retrying' ? 'Retrying…' : 'Retry'}
            </Button>
          )}
        </div>
      </div>

      {expanded && hasDetail && (
        <div className="og-jobs__details">
          <div className="og-jobs__detail-meta selectable" data-testid="job-created-by-detail">
            {creator.tip}
          </div>
          {job.resultSummary && (
            <pre
              className={cx(
                'og-jobs__detail-box selectable',
                resultTone !== 'default' && `og-jobs__detail-box--${resultTone}`,
              )}
              data-testid="job-result-full"
            >
              {job.resultSummary}
            </pre>
          )}
          {job.lastError && (
            <pre className="og-jobs__error-box selectable" data-testid="job-error-full">
              {job.lastError}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}

function JobSection({
  id,
  title,
  jobs,
  now,
  busyIds,
  onCancel,
  onRetry,
}: {
  id: string
  title: string
  jobs: readonly JobSummary[]
  now: number
  busyIds: Record<string, 'cancelling' | 'retrying' | undefined>
  onCancel: (id: string) => void
  onRetry: (id: string) => void
}) {
  if (jobs.length === 0) return null
  return (
    <section className="og-jobs__section" data-testid={`jobs-section-${id}`}>
      <header className="og-jobs__section-header">
        <span className="og-jobs__section-title">{title}</span>
        <span className="og-jobs__section-count mono">{jobs.length}</span>
      </header>
      <div className="og-jobs__section-list">
        {jobs.map((job) => (
          <JobRow
            key={job.id}
            job={job}
            now={now}
            busy={busyIds[job.id]}
            onCancel={onCancel}
            onRetry={onRetry}
          />
        ))}
      </div>
    </section>
  )
}

export function BackgroundJobsView() {
  const jobs = useJobs((state) => state.jobs)
  const showInternal = useJobs((state) => state.showInternal)
  const hasHiddenInternal = useJobs((state) => state.hasHiddenInternal)
  const loaded = useJobs((state) => state.loaded)
  const loading = useJobs((state) => state.loading)
  const error = useJobs((state) => state.error)
  const busyIds = useJobs((state) => state.busyIds)
  const load = useJobs((state) => state.load)
  const setShowInternal = useJobs((state) => state.setShowInternal)
  const resetView = useJobs((state) => state.resetView)
  const cancel = useJobs((state) => state.cancel)
  const retry = useJobs((state) => state.retry)

  const [filter, setFilter] = useState<JobFilterChip>('all')
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    resetView()
    void load(false)
    return () => resetView()
  }, [load, resetView])

  const hasActive = jobs.some((job) => job.state === 'running' || job.state === 'queued')
  useEffect(() => {
    if (!hasActive) return
    const timer = setInterval(() => setNow(Date.now()), 5_000)
    return () => clearInterval(timer)
  }, [hasActive])

  const runningAll = jobs.filter((job) => job.state === 'running')
  const queuedAll = jobs.filter((job) => job.state === 'queued')
  const failedAll = jobs.filter((job) => job.state === 'failed')
  const recentAll = jobs.filter((job) => isTerminalJobState(job.state))

  const chipCounts: Record<JobFilterChip, number> = {
    all: jobs.length,
    queued: queuedAll.length,
    running: runningAll.length,
    failed: failedAll.length,
  }

  const shownRunning = filter === 'all' || filter === 'running' ? runningAll : []
  const shownQueued = filter === 'all' || filter === 'queued' ? queuedAll : []
  const shownRecent = filter === 'all' ? recentAll : filter === 'failed' ? failedAll : []
  const totalShown = shownRunning.length + shownQueued.length + shownRecent.length

  return (
    <div className="og-jobs" data-testid="jobs-view">
      <div className="og-jobs__bar">
        <div className="og-jobs__chips" role="tablist" aria-label="Filter background jobs">
          {FILTER_CHIPS.map((chip) => {
            const active = filter === chip.id
            return (
              <button
                key={chip.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={cx('og-jobs__chip', active && 'og-jobs__chip--active')}
                data-testid={`jobs-filter-${chip.id}`}
                onClick={() => setFilter(chip.id)}
              >
                <span>{chip.label}</span>
                <span className="og-jobs__chip-count mono">{chipCounts[chip.id]}</span>
              </button>
            )
          })}
        </div>
        <div className="og-jobs__controls">
          <label className="og-jobs__toggle">
            <Toggle
              checked={showInternal}
              onChange={(next) => void setShowInternal(next)}
              label="Show internal jobs"
              testId="jobs-show-internal"
            />
            <span className="og-jobs__toggle-label">Show internal jobs</span>
          </label>
          <span className="og-faint og-jobs__summary" data-testid="jobs-summary">
            {runningAll.length > 0 ? `${runningAll.length} running` : 'Idle'}
            {queuedAll.length > 0 ? ` · ${queuedAll.length} queued` : ''}
          </span>
          <IconButton
            icon={RefreshCw}
            label="Refresh background jobs"
            tip="Refresh background jobs"
            size="sm"
            disabled={loading}
            onClick={() => void load()}
            data-testid="jobs-refresh"
          />
        </div>
      </div>

      {error && (
        <Banner tone="danger" testId="jobs-error-banner">
          Could not load background jobs: {error}
        </Banner>
      )}

      <div className="og-jobs__body" data-testid="jobs-list">
        {loaded && jobs.length === 0 && !error && !showInternal && hasHiddenInternal && (
          <div data-testid="jobs-empty-hidden-internal">
            <EmptyState
              icon={Layers}
              title="Internal workflow jobs are hidden"
              actions={
                <Button size="sm" onClick={() => void setShowInternal(true)}>
                  Show internal jobs
                </Button>
              }
            >
              No user-facing background jobs to show. Turn on <strong>Show internal jobs</strong> to inspect hidden internal workflow runs.
            </EmptyState>
          </div>
        )}
        {loaded && jobs.length === 0 && !error && (showInternal || !hasHiddenInternal) && (
          <EmptyState icon={Layers} title="No background jobs yet">
            Durable background tasks will appear here as they run.
          </EmptyState>
        )}
        {loaded && jobs.length > 0 && totalShown === 0 && (
          <EmptyState icon={Layers} title={`No ${filter} jobs`}>
            Switch to All to see other background jobs.
          </EmptyState>
        )}

        <JobSection
          id="running"
          title="Running"
          jobs={shownRunning}
          now={now}
          busyIds={busyIds}
          onCancel={(id) => void cancel(id)}
          onRetry={(id) => void retry(id)}
        />
        <JobSection
          id="queued"
          title="Queued"
          jobs={shownQueued}
          now={now}
          busyIds={busyIds}
          onCancel={(id) => void cancel(id)}
          onRetry={(id) => void retry(id)}
        />
        <JobSection
          id="recent"
          title={filter === 'failed' ? 'Failed' : 'Recent'}
          jobs={shownRecent}
          now={now}
          busyIds={busyIds}
          onCancel={(id) => void cancel(id)}
          onRetry={(id) => void retry(id)}
        />
      </div>
    </div>
  )
}
