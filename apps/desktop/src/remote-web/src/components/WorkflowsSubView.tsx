/**
 * Read-only per-bot Workflows sub-view for Remote Web (mobile and desktop web).
 * Strictly CSP-safe (zero inline styles) and read-only in v1:
 * - lists workflows owned by the selected bot (name, description, enabled/draft badge, permissions, updated time, last run)
 * - opens detail showing description, owner, permissions, read-only code, linked actions, and recent runs with expandable step/tool timeline, output, and error
 * - no create/edit/delete/enable/disable/run/cancel/answer controls
 */
import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Info,
  LoaderCircle,
  Workflow,
} from 'lucide-react'
import type {
  RemoteWebBotSummary,
  RemoteWebWorkflowRunDetailResponse,
  RemoteWebWorkflowRunSummary,
  RemoteWebWorkflowSummary,
} from '@shared/remoteWeb'
import type { WorkflowRunStatus } from '@shared/workflows'
import { cx } from '@renderer/util/cx'
import { useRemoteBots } from '../store'
import { MarkdownContent } from './MarkdownContent'

function runStatusLabel(status: WorkflowRunStatus): string {
  switch (status) {
    case 'queued':
      return 'Queued'
    case 'running':
      return 'Running'
    case 'waiting':
      return 'Waiting'
    case 'paused':
      return 'Paused'
    case 'succeeded':
      return 'Succeeded'
    case 'failed':
      return 'Failed'
    case 'cancelled':
      return 'Cancelled'
  }
}

function formatShortTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return 'just now'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 30) return `${diffDay}d ago`
  return new Date(ts).toLocaleDateString()
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

function wrapCodeAsMarkdown(code: string): string {
  let fence = '~~~~'
  while (code.includes(fence)) {
    fence += '~'
  }
  return `${fence}js\n${code}\n${fence}`
}

function formatJsonBlock(value: unknown): string {
  try {
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function RemoteWorkflowRunItem({
  botId,
  workflowId,
  run,
}: {
  botId: string
  workflowId: string
  run: RemoteWebWorkflowRunSummary
}) {
  const [expanded, setExpanded] = useState(false)
  const key = `${botId}:${workflowId}:${run.id}`
  const detail: RemoteWebWorkflowRunDetailResponse | undefined = useRemoteBots(
    (s) => s.workflowRunDetailsByKey[key],
  )
  const loading = useRemoteBots((s) => Boolean(s.workflowRunDetailLoadingByKey[key]))
  const error = useRemoteBots((s) => s.workflowRunDetailErrorByKey[key] ?? null)
  const loadBotWorkflowRunDetail = useRemoteBots((s) => s.loadBotWorkflowRunDetail)

  const handleToggle = () => {
    const next = !expanded
    setExpanded(next)
    if (next && !detail && !loading) {
      void loadBotWorkflowRunDetail(botId, workflowId, run.id).catch(() => undefined)
    }
  }

  return (
    <li
      className="rw-workflow-run"
      data-testid="remote-workflow-run-row"
      data-run-id={run.id}
      data-run-status={run.status}
    >
      <button
        type="button"
        className="rw-workflow-run__head"
        aria-expanded={expanded}
        onClick={handleToggle}
        data-testid="remote-workflow-run-toggle"
      >
        <span className="rw-workflow-run__head-left">
          {expanded ? (
            <ChevronDown className="rw-icon rw-icon--xs" aria-hidden />
          ) : (
            <ChevronRight className="rw-icon rw-icon--xs" aria-hidden />
          )}
          <span
            className={cx('rw-workflow-badge', `rw-workflow-badge--${run.status}`)}
            data-testid="remote-workflow-run-status"
          >
            {runStatusLabel(run.status)}
          </span>
          <span className="rw-workflow-mono">rev {run.revision}</span>
          <span className="rw-workflow-muted">{run.trigger.kind}</span>
        </span>
        <span className="rw-workflow-muted">{formatShortTime(run.createdAt)}</span>
      </button>

      {run.error && !expanded && (
        <div className="rw-workflow-error-inline" data-testid="remote-workflow-run-error-preview">
          <AlertTriangle className="rw-icon rw-icon--xs" aria-hidden />
          <span>{run.error}</span>
        </div>
      )}

      {expanded && (
        <div className="rw-workflow-run__body" data-testid="remote-workflow-run-detail">
          {loading && !detail ? (
            <div className="rw-workflows__inline-state">
              <LoaderCircle className="rw-icon rw-icon--xs rw-spin" aria-hidden />
              <span>Loading run details…</span>
            </div>
          ) : error && !detail ? (
            <div className="rw-workflows__inline-state rw-workflows__inline-state--error">
              <AlertTriangle className="rw-icon rw-icon--xs" aria-hidden />
              <span>{error}</span>
              <button
                type="button"
                className="rw-btn rw-btn--sm"
                onClick={() => void loadBotWorkflowRunDetail(botId, workflowId, run.id, { force: true }).catch(() => undefined)}
              >
                Retry
              </button>
            </div>
          ) : detail ? (
            <>
              <div className="rw-workflow-run__meta">
                <span>
                  <strong>Run ID:</strong> <code className="rw-workflow-mono">{detail.run.id}</code>
                </span>
                {detail.run.startedAt !== null && detail.run.finishedAt !== null && (
                  <span>
                    <strong>Duration:</strong> {formatMs(detail.run.finishedAt - detail.run.startedAt)}
                  </span>
                )}
              </div>

              {detail.run.error && (
                <div className="rw-workflow-error-box" data-testid="remote-workflow-run-error">
                  <strong>Error:</strong> {detail.run.error}
                </div>
              )}

              <div className="rw-workflow-section__label">
                Step &amp; Tool Timeline ({detail.steps.length})
              </div>
              {detail.steps.length === 0 ? (
                <div className="rw-workflow-muted">No steps recorded.</div>
              ) : (
                <ul className="rw-workflow-steps" data-testid="remote-workflow-steps">
                  {detail.steps.map((step) => {
                    const dur =
                      step.finishedAt !== null ? formatMs(step.finishedAt - step.startedAt) : 'running…'
                    return (
                      <li key={step.seq} className="rw-workflow-step" data-testid="remote-workflow-step-row">
                        <div className="rw-workflow-step__head">
                          <span className="rw-workflow-mono">#{step.seq}</span>
                          <span className="rw-workflow-badge">{step.kind}</span>
                          <strong className="rw-workflow-step__name">{step.toolName ?? step.name}</strong>
                          <span className={cx('rw-workflow-badge', `rw-workflow-badge--${step.status}`)}>
                            {step.status}
                          </span>
                          <span className="rw-workflow-muted rw-workflow-step__dur">{dur}</span>
                        </div>
                        {step.argsSummary && (
                          <div className="rw-workflow-step__args">{step.argsSummary}</div>
                        )}
                        {step.error && (
                          <pre className="rw-workflow-pre rw-workflow-pre--danger">{step.error}</pre>
                        )}
                        {step.result !== null && step.result !== undefined && (
                          <pre className="rw-workflow-pre">{formatJsonBlock(step.result)}</pre>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}

              {detail.run.output !== null && detail.run.output !== undefined && (
                <>
                  <div className="rw-workflow-section__label">Output</div>
                  <pre className="rw-workflow-pre" data-testid="remote-workflow-run-output">
                    {formatJsonBlock(detail.run.output)}
                  </pre>
                </>
              )}
            </>
          ) : null}
        </div>
      )}
    </li>
  )
}

function RemoteWorkflowDetailView({
  bot,
  workflowId,
  fallbackSummary,
  onBack,
}: {
  bot: RemoteWebBotSummary
  workflowId: string
  fallbackSummary: RemoteWebWorkflowSummary | null
  onBack: () => void
}) {
  const key = `${bot.id}:${workflowId}`
  const detail = useRemoteBots((s) => s.workflowDetailsByKey[key])
  const loading = useRemoteBots((s) => Boolean(s.workflowDetailLoadingByKey[key]))
  const error = useRemoteBots((s) => s.workflowDetailErrorByKey[key] ?? null)
  const loadBotWorkflowDetail = useRemoteBots((s) => s.loadBotWorkflowDetail)

  useEffect(() => {
    if (!detail && !loading && !error) {
      void loadBotWorkflowDetail(bot.id, workflowId).catch(() => undefined)
    }
  }, [bot.id, workflowId, detail, loading, error, loadBotWorkflowDetail])

  const wf = detail?.workflow ?? fallbackSummary
  const codeMarkdown = useMemo(() => (detail ? wrapCodeAsMarkdown(detail.workflow.code) : ''), [detail])

  return (
    <div className="rw-subview rw-workflows" data-testid="remote-workflow-detail-view">
      <div className="rw-subview__header">
        <button
          type="button"
          className="rw-subview__back"
          onClick={onBack}
          data-testid="remote-workflow-detail-back"
        >
          <ArrowLeft className="rw-icon rw-icon--xs" aria-hidden />
          <span>Workflows</span>
        </button>
        <div className="rw-subview__title-group">
          <Workflow className="rw-icon rw-icon--xs" aria-hidden />
          <span className="rw-subview__title" data-testid="remote-workflow-detail-title">
            {wf?.name ?? 'Workflow'}
          </span>
        </div>
      </div>

      <div className="rw-workflows__readonly-bar" data-testid="remote-workflows-readonly-notice">
        <Info className="rw-icon rw-icon--xs" aria-hidden />
        <span>Read-only on Remote Web — ask {bot.name} in chat to edit or run workflows.</span>
      </div>

      <div className="rw-subview__body rw-workflows__detail-body">
        {!detail && error ? (
          <div className="rw-routines__empty rw-routines__empty--error" data-testid="remote-workflow-detail-error">
            <AlertTriangle className="rw-icon rw-icon--xs" aria-hidden />
            <span>{error}</span>
            <button
              type="button"
              className="rw-btn rw-btn--sm"
              onClick={() => void loadBotWorkflowDetail(bot.id, workflowId, { force: true }).catch(() => undefined)}
            >
              Retry
            </button>
          </div>
        ) : !detail ? (
          <div className="rw-routines__empty" data-testid="remote-workflow-detail-loading">
            <LoaderCircle className="rw-icon rw-icon--xs rw-spin" aria-hidden />
            <span>Loading workflow…</span>
          </div>
        ) : (
          <>
            <section className="rw-workflow-card">
              <div className="rw-workflow-card__head">
                <span
                  className={cx(
                    'rw-workflow-badge',
                    detail.workflow.enabled ? 'rw-workflow-badge--succeeded' : 'rw-workflow-badge--waiting',
                  )}
                  data-testid="remote-workflow-detail-state"
                >
                  {detail.workflow.enabled ? 'Enabled' : 'Draft'}
                </span>
                <span className="rw-workflow-badge">{detail.workflow.authorKind}</span>
                <span className="rw-workflow-badge rw-workflow-mono">rev {detail.workflow.currentRevision}</span>
                <span className="rw-workflow-muted" data-testid="remote-workflow-detail-owner">
                  Owner: <strong>{detail.workflow.ownerBotName ?? bot.name}</strong>
                </span>
              </div>

              <p className="rw-workflow-desc" data-testid="remote-workflow-detail-description">
                {detail.workflow.description || 'No description.'}
              </p>

              <div className="rw-workflow-section__label">Permissions</div>
              <div className="rw-workflow-chips" data-testid="remote-workflow-detail-permissions">
                {detail.workflow.permissions.length === 0 ? (
                  <span className="rw-workflow-muted">None</span>
                ) : (
                  detail.workflow.permissions.map((perm) => (
                    <span key={perm} className="rw-workflow-chip rw-workflow-mono">
                      {perm}
                    </span>
                  ))
                )}
              </div>
            </section>

            <section className="rw-workflow-card" data-testid="remote-workflow-detail-code">
              <div className="rw-workflow-section__label">Code (read-only)</div>
              <MarkdownContent source={codeMarkdown} />
            </section>

            <section className="rw-workflow-card" data-testid="remote-workflow-detail-actions">
              <div className="rw-workflow-section__label">Linked Actions ({detail.actions.length})</div>
              {detail.actions.length === 0 ? (
                <div className="rw-workflow-muted">No UI actions linked to this workflow.</div>
              ) : (
                <ul className="rw-workflow-actions-list">
                  {detail.actions.map((act) => (
                    <li key={act.id} className="rw-workflow-action-row" data-testid="remote-workflow-action-row">
                      <span className="rw-workflow-action-row__name">{act.name}</span>
                      <span className="rw-workflow-badge rw-workflow-mono">{act.placement}</span>
                      <span
                        className={cx(
                          'rw-workflow-badge',
                          act.enabled ? 'rw-workflow-badge--succeeded' : 'rw-workflow-badge--waiting',
                        )}
                      >
                        {act.enabled ? 'Enabled' : 'Disabled'}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="rw-workflow-card" data-testid="remote-workflow-detail-runs">
              <div className="rw-workflow-section__label">Recent Runs ({detail.runs.length})</div>
              {detail.runs.length === 0 ? (
                <div className="rw-workflow-muted">No runs recorded yet.</div>
              ) : (
                <ul className="rw-workflow-runs-list">
                  {detail.runs.map((run) => (
                    <RemoteWorkflowRunItem
                      key={run.id}
                      botId={bot.id}
                      workflowId={detail.workflow.id}
                      run={run}
                    />
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  )
}

export function WorkflowsSubView({
  bot,
  onBack,
}: {
  bot: RemoteWebBotSummary
  onBack: () => void
}) {
  const workflows = useRemoteBots((state) => state.workflowsByBot[bot.id])
  const loaded = useRemoteBots((state) => Boolean(state.workflowsLoadedByBot[bot.id]))
  const loading = useRemoteBots((state) => Boolean(state.workflowsLoadingByBot[bot.id]))
  const loadError = useRemoteBots((state) => state.workflowsErrorByBot[bot.id] ?? null)
  const loadBotWorkflows = useRemoteBots((state) => state.loadBotWorkflows)

  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string | null>(null)

  useEffect(() => {
    setSelectedWorkflowId(null)
  }, [bot.id])

  useEffect(() => {
    if (!loaded && !loading && !loadError) {
      void loadBotWorkflows(bot.id).catch(() => undefined)
    }
  }, [bot.id, loaded, loading, loadError, loadBotWorkflows])

  const list = workflows ?? []
  const selectedSummary = useMemo(
    () => (selectedWorkflowId ? list.find((w) => w.id === selectedWorkflowId) ?? null : null),
    [list, selectedWorkflowId],
  )

  // If the selected workflow was deleted or unowned via live SSE update, return cleanly to list
  useEffect(() => {
    if (selectedWorkflowId && loaded && !selectedSummary) {
      setSelectedWorkflowId(null)
    }
  }, [selectedWorkflowId, loaded, selectedSummary])

  if (selectedWorkflowId) {
    return (
      <RemoteWorkflowDetailView
        bot={bot}
        workflowId={selectedWorkflowId}
        fallbackSummary={selectedSummary}
        onBack={() => setSelectedWorkflowId(null)}
      />
    )
  }

  return (
    <div className="rw-subview rw-workflows" data-testid="bot-workflows-view">
      <div className="rw-subview__header">
        <button
          type="button"
          className="rw-subview__back"
          onClick={onBack}
          data-testid="bot-workflows-back"
        >
          <ArrowLeft className="rw-icon rw-icon--xs" aria-hidden />
          <span>Back to chat</span>
        </button>
        <div className="rw-subview__title-group">
          <Workflow className="rw-icon rw-icon--xs" aria-hidden />
          <span className="rw-subview__title">Workflows</span>
          <span className="rw-subview__count" data-testid="bot-workflows-count">
            {list.length}
          </span>
        </div>
      </div>

      <div className="rw-workflows__readonly-bar" data-testid="remote-workflows-readonly-notice">
        <Info className="rw-icon rw-icon--xs" aria-hidden />
        <span>Read-only — ask {bot.name} in chat to create, edit, or test workflows.</span>
      </div>

      <div className="rw-subview__body">
        {!loaded && loadError ? (
          <div className="rw-routines__empty rw-routines__empty--error" data-testid="bot-workflows-error">
            <AlertTriangle className="rw-icon rw-icon--xs" aria-hidden />
            <span>{loadError}</span>
            <button
              type="button"
              className="rw-btn rw-btn--sm"
              data-testid="bot-workflows-retry"
              onClick={() => void loadBotWorkflows(bot.id, { force: true }).catch(() => undefined)}
            >
              Retry
            </button>
          </div>
        ) : (!loaded || loading) && list.length === 0 ? (
          <div className="rw-routines__empty" data-testid="bot-workflows-loading">
            <LoaderCircle className="rw-icon rw-icon--xs rw-spin" aria-hidden />
            <span>Loading workflows…</span>
          </div>
        ) : list.length === 0 ? (
          <div className="rw-routines__empty" data-testid="bot-workflows-empty">
            No workflows owned by {bot.name} yet — ask {bot.name} in chat to create one.
          </div>
        ) : (
          <ul className="rw-workflows__list" data-testid="bot-workflows-list">
            {list.map((wf) => (
              <li
                key={wf.id}
                className="rw-workflow-item"
                data-testid="remote-workflow-row"
                data-workflow-id={wf.id}
                data-workflow-name={wf.name}
              >
                <button
                  type="button"
                  className="rw-workflow-item__btn"
                  onClick={() => setSelectedWorkflowId(wf.id)}
                  data-testid="remote-workflow-open"
                >
                  <div className="rw-workflow-item__head">
                    <span className="rw-workflow-item__name" data-testid="remote-workflow-name">
                      {wf.name}
                    </span>
                    <div className="rw-workflow-item__badges">
                      <span
                        className={cx(
                          'rw-workflow-badge',
                          wf.enabled ? 'rw-workflow-badge--succeeded' : 'rw-workflow-badge--waiting',
                        )}
                        data-testid="remote-workflow-state"
                      >
                        {wf.enabled ? 'Enabled' : 'Draft'}
                      </span>
                      <span className="rw-workflow-badge rw-workflow-mono">rev {wf.currentRevision}</span>
                    </div>
                  </div>

                  {wf.description && (
                    <div className="rw-workflow-item__desc" data-testid="remote-workflow-description">
                      {wf.description}
                    </div>
                  )}

                  <div className="rw-workflow-item__meta">
                    <span data-testid="remote-workflow-permissions">
                      <strong>Permissions:</strong> {wf.permissions.join(', ') || 'none'}
                    </span>
                    <span data-testid="remote-workflow-updated">
                      <strong>Updated:</strong> {formatShortTime(wf.updatedAt)}
                    </span>
                  </div>

                  <div className="rw-workflow-item__meta" data-testid="remote-workflow-last-run">
                    <span>
                      <strong>Last run:</strong>{' '}
                      {wf.lastRun ? (
                        <span className={cx('rw-workflow-badge', `rw-workflow-badge--${wf.lastRun.status}`)}>
                          {runStatusLabel(wf.lastRun.status)}
                        </span>
                      ) : (
                        'Never'
                      )}
                    </span>
                    {wf.actionsCount > 0 && (
                      <span>
                        <strong>Actions:</strong> {wf.actionsCount}
                      </span>
                    )}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
