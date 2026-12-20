/** Presentation helpers shared by the Actions sidebar section and the workflow run details view. */
import { Ban, CheckCircle2, Clock, Loader2, MinusCircle, SkipForward, XCircle } from 'lucide-react'
import type { WorkflowRun } from '@shared/types'
import { formatDuration, relativeTime, shortSha } from './format'

export interface RunStatePresentation {
  icon: typeof Ban
  label: string
  tone: 'success' | 'danger' | 'running' | 'warning' | 'muted'
  badgeTone: string
  stateKey: string
}

/** Icon, human label, tone, and test state key for a workflow run, job, or step. */
export function runStateOf(status: WorkflowRun['status'], conclusion: WorkflowRun['conclusion']): RunStatePresentation {
  if (status === 'in_progress') {
    return { icon: Loader2, label: 'In progress', tone: 'running', badgeTone: 'og-badge--accent', stateKey: 'running' }
  }
  if (status === 'queued') {
    return { icon: Clock, label: 'Queued', tone: 'warning', badgeTone: 'og-badge--warning', stateKey: 'queued' }
  }
  switch (conclusion) {
    case 'success':
      return { icon: CheckCircle2, label: 'Succeeded', tone: 'success', badgeTone: 'og-badge--ok', stateKey: 'succeeded' }
    case 'failure':
      return { icon: XCircle, label: 'Failed', tone: 'danger', badgeTone: 'og-badge--danger', stateKey: 'failed' }
    case 'timed_out':
      return { icon: XCircle, label: 'Timed out', tone: 'danger', badgeTone: 'og-badge--danger', stateKey: 'timed-out' }
    case 'cancelled':
      return { icon: Ban, label: 'Cancelled', tone: 'muted', badgeTone: '', stateKey: 'cancelled' }
    case 'skipped':
      return { icon: SkipForward, label: 'Skipped', tone: 'muted', badgeTone: '', stateKey: 'skipped' }
    case 'neutral':
      return { icon: MinusCircle, label: 'Neutral', tone: 'muted', badgeTone: '', stateKey: 'neutral' }
    default:
      return { icon: XCircle, label: 'Finished', tone: 'muted', badgeTone: '', stateKey: 'finished' }
  }
}

/** Formatted execution duration for a workflow run, or empty string when timing is missing. */
export function runDuration(run: Pick<WorkflowRun, 'status' | 'startedAt' | 'updatedAt'>, now = Date.now()): string {
  if (!run.startedAt) return ''
  const end = run.status === 'completed' ? run.updatedAt : now
  if (!end || end < run.startedAt) return ''
  return formatDuration(end - run.startedAt)
}

/** Formatted execution duration for a workflow job or step, or empty string when timing is missing. */
export function stepDuration(item: { status: WorkflowRun['status']; startedAt: number; completedAt: number }, now = Date.now()): string {
  if (!item.startedAt) return ''
  const end = item.status === 'completed' ? item.completedAt : item.status === 'in_progress' ? now : 0
  if (!end || end < item.startedAt) return ''
  return formatDuration(end - item.startedAt)
}

const EVENT_LABELS: Record<string, string> = {
  push: 'Push',
  pull_request: 'Pull request',
  pull_request_target: 'Pull request',
  workflow_dispatch: 'Manual',
  schedule: 'Scheduled',
  release: 'Release',
}

/** Human-friendly label for a GitHub Actions trigger event. */
export function eventLabel(event: string): string {
  if (!event) return 'Workflow'
  return EVENT_LABELS[event] ?? event.replace(/_/g, ' ')
}

/** Workflow name paired with its run number (e.g. `CI #48`), or just the name when unavailable. */
export function workflowRunLabel(run: Pick<WorkflowRun, 'name' | 'runNumber'>): string {
  const base = run.name || 'Workflow'
  return run.runNumber > 0 ? `${base} #${run.runNumber}` : base
}

/** Multi-line hover popover text summarising a workflow run's title, outcome, timing, and git context. */
export function workflowRunTooltip(run: WorkflowRun, now = Date.now()): string {
  const state = runStateOf(run.status, run.conclusion)
  const duration = runDuration(run, now)
  const timestamp = run.updatedAt || run.createdAt
  const when = timestamp ? relativeTime(timestamp, now) : ''
  const details = [
    run.branch,
    run.sha ? shortSha(run.sha) : '',
    eventLabel(run.event),
    run.actor ? `by ${run.actor}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const summary = [workflowRunLabel(run), duration ? `${state.label} (${duration})` : state.label, when].filter(Boolean).join(' · ')
  return [run.title || run.name, summary, details].filter(Boolean).join('\n')
}
