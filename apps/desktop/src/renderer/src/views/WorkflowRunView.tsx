/**
 * A GitHub Actions workflow run read in the app: its trigger metadata,
 * timing, commit link, jobs, and individual steps.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronRight, ExternalLink, GitCommitHorizontal, Link2, RefreshCw } from 'lucide-react'
import type { WorkflowJob, WorkflowRun, WorkflowRunDetails } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { copyText } from '@renderer/state/actions/repository'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, Spinner } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { openExternalUrl } from '@renderer/util/externalLinks'
import { fullDateTime, relativeTime, shortSha } from '@renderer/util/format'
import { eventLabel, runDuration, runStateOf, stepDuration, workflowRunLabel } from '@renderer/util/workflowRuns'
import { ViewFrame } from './RepoView'
import '../styles/issues.css'
import '../styles/pull-request.css'
import '../styles/workflow-run.css'

function shouldExpandJob(job: WorkflowJob, totalJobs: number): boolean {
  if (totalJobs === 1) return true
  if (job.status === 'in_progress') return true
  return job.conclusion === 'failure' || job.conclusion === 'timed_out'
}

function jobsSummary(jobs: readonly WorkflowJob[]): string {
  const counts = { succeeded: 0, failed: 0, running: 0, queued: 0 }
  for (const job of jobs) {
    if (job.status === 'in_progress') counts.running += 1
    else if (job.status === 'queued') counts.queued += 1
    else if (job.conclusion === 'success') counts.succeeded += 1
    else if (job.conclusion === 'failure' || job.conclusion === 'timed_out') counts.failed += 1
  }
  const parts: string[] = []
  if (counts.succeeded > 0) parts.push(`${counts.succeeded} succeeded`)
  if (counts.failed > 0) parts.push(`${counts.failed} failed`)
  if (counts.running > 0) parts.push(`${counts.running} in progress`)
  if (counts.queued > 0) parts.push(`${counts.queued} queued`)
  return parts.join(', ')
}

export function WorkflowRunView({ runId, initialRun }: { runId: number; initialRun?: WorkflowRun }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const [details, setDetails] = useState<WorkflowRunDetails | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState<Record<number, boolean>>({})

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const read = await api.github.viewWorkflowRun(repoPath, runId)
      setDetails(read)
      setError('')
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setLoading(false)
    }
  }, [repoPath, runId])

  useEffect(() => {
    setDetails(null)
    setError('')
    setExpanded({})
    void load()
  }, [load])

  const run = details ?? initialRun ?? null
  const state = run ? runStateOf(run.status, run.conclusion) : null
  const StateIcon = state?.icon
  const duration = run ? runDuration(run) : ''
  const jobs = details?.jobs ?? []
  const summary = useMemo(() => jobsSummary(jobs), [jobs])

  return (
    <ViewFrame
      className="og-issue og-prview og-runview"
      title={
        run ? (
          <span data-testid="workflow-run-title">
            <span className="og-faint">{workflowRunLabel(run)}</span> {run.title || run.name}
          </span>
        ) : (
          `Workflow run #${runId}`
        )
      }
      onBack={() => store.getState().closeView()}
      actions={
        run && (
          <>
            <IconButton icon={RefreshCw} label="Refresh run" busy={loading} onClick={() => void load()} />
            {run.sha && (
              <Button size="sm" icon={GitCommitHorizontal} onClick={() => store.getState().showCommit(run.sha)} data-testid="workflow-run-commit">
                Show commit
              </Button>
            )}
            <IconButton icon={Link2} label="Copy link" onClick={() => void copyText(run.url, 'Link')} />
            <IconButton icon={ExternalLink} label="Open on GitHub" onClick={() => void openExternalUrl(run.url, 'Could not open on GitHub')} />
          </>
        )
      }
    >
      {!run && loading && <EmptyState title="Loading…" />}
      {!run && error && !loading && (
        <EmptyState title={`Workflow run #${runId} could not be read`} actions={<Button onClick={() => void load()}>Try again</Button>}>
          {error}
        </EmptyState>
      )}
      {run && state && StateIcon && (
        <article className="og-issue__article" data-testid="workflow-run-view">
          <header className="og-issue__meta">
            <span className={cx('og-badge', state.badgeTone)} data-testid="workflow-run-state">
              <StateIcon className={cx('og-runview__badge-icon', state.tone === 'running' && 'og-run__icon--spin')} aria-hidden />
              {state.label}
            </span>
            {run.actorAvatarUrl && <img className="og-prview__avatar" src={run.actorAvatarUrl} alt="" width={20} height={20} />}
            <span>
              {run.actor ? <span className="og-issue__author">{run.actor}</span> : null}
              {run.actor ? ' triggered ' : ''}
              {eventLabel(run.event)}
              {run.branch ? (
                <>
                  {' '}
                  on <code className="og-prview__ref">{run.branch}</code>
                </>
              ) : null}{' '}
              · {relativeTime(run.updatedAt || run.createdAt)}
            </span>
            {run.attempt > 1 && <span className="og-badge">Attempt #{run.attempt}</span>}
          </header>

          <dl className="og-prview__facts">
            <div>
              <dt>Workflow</dt>
              <dd>{workflowRunLabel(run)}</dd>
            </div>
            <div>
              <dt>Trigger</dt>
              <dd>
                {eventLabel(run.event)}
                {run.actor ? ` by ${run.actor}` : ''}
              </dd>
            </div>
            <div>
              <dt>Ref</dt>
              <dd>{run.branch ? <code className="og-prview__ref">{run.branch}</code> : '—'}</dd>
            </div>
            <div>
              <dt>Commit</dt>
              <dd>
                {run.sha ? (
                  <button
                    type="button"
                    className="og-runview__commit-btn"
                    data-tip={run.sha}
                    onClick={() => store.getState().showCommit(run.sha)}
                  >
                    {shortSha(run.sha)}
                  </button>
                ) : (
                  '—'
                )}
              </dd>
            </div>
            <div>
              <dt>Timing</dt>
              <dd>
                <span>Started {fullDateTime(run.startedAt || run.createdAt)}</span>
                {duration && <span className="og-badge">{duration}</span>}
              </dd>
            </div>
          </dl>

          <h2 className="og-issue__heading">
            Jobs{details ? ` (${jobs.length})` : ''}
            {summary ? <span className="og-runview__heading-summary"> · {summary}</span> : null}
          </h2>

          {loading && !details && (
            <div className="og-runview__loading">
              <Spinner />
              Loading jobs…
            </div>
          )}

          {error && details === null && (
            <div className="og-runview__error" role="alert">
              <span>{error}</span>
              <Button size="sm" onClick={() => void load()}>
                Try again
              </Button>
            </div>
          )}

          {details && jobs.length === 0 && <div className="og-runview__empty">No jobs found for this run.</div>}

          {details && jobs.length > 0 && (
            <div className="og-runview__jobs">
              {jobs.map((job) => {
                const jobState = runStateOf(job.status, job.conclusion)
                const JobIcon = jobState.icon
                const jobDur = stepDuration(job)
                const isOpen = expanded[job.id] ?? shouldExpandJob(job, jobs.length)
                return (
                  <section key={job.id} className="og-runview__job" data-testid={`workflow-job-${job.id}`}>
                    <div className="og-runview__job-bar">
                      <button
                        type="button"
                        className="og-runview__job-header"
                        aria-expanded={isOpen}
                        onClick={() => setExpanded((current) => ({ ...current, [job.id]: !isOpen }))}
                      >
                        <ChevronRight className={cx('og-side__chevron', isOpen && 'og-side__chevron--open')} aria-hidden />
                        <JobIcon
                          className={cx('og-run__icon', jobState.tone === 'running' && 'og-run__icon--spin')}
                          data-tone={jobState.tone}
                          aria-label={jobState.label}
                        />
                        <span className="og-runview__job-name og-truncate">{job.name}</span>
                        {job.runnerName && <span className="og-badge og-runview__job-runner">{job.runnerName}</span>}
                        {jobDur && <span className="og-runview__duration">{jobDur}</span>}
                      </button>
                      {job.url && (
                        <IconButton
                          icon={ExternalLink}
                          label={`Open ${job.name} on GitHub`}
                          size="sm"
                          onClick={() => void openExternalUrl(job.url, 'Could not open on GitHub')}
                        />
                      )}
                    </div>
                    {isOpen && (
                      <div className="og-runview__steps">
                        {job.steps.length === 0 ? (
                          <div className="og-runview__empty">No steps reported for this job.</div>
                        ) : (
                          job.steps.map((step) => {
                            const stepState = runStateOf(step.status, step.conclusion)
                            const StepIcon = stepState.icon
                            const stepDur = stepDuration(step)
                            const failed = step.conclusion === 'failure' || step.conclusion === 'timed_out'
                            return (
                              <div
                                key={`${job.id}:${step.number}:${step.name}`}
                                className={cx('og-runview__step', failed && 'og-runview__step--danger')}
                                data-testid={`workflow-step-${job.id}-${step.number}`}
                              >
                                <span className="og-runview__step-num">{step.number}</span>
                                <StepIcon
                                  className={cx('og-run__icon', stepState.tone === 'running' && 'og-run__icon--spin')}
                                  data-tone={stepState.tone}
                                  aria-label={stepState.label}
                                />
                                <span className="og-runview__step-name og-truncate">{step.name}</span>
                                {stepDur && <span className="og-runview__duration">{stepDur}</span>}
                              </div>
                            )
                          })
                        )}
                      </div>
                    )}
                  </section>
                )
              })}
            </div>
          )}
        </article>
      )}
    </ViewFrame>
  )
}
