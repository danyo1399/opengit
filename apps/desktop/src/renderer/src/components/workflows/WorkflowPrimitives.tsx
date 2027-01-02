/**
 * Shared UI primitives for managing durable workflows across both the global
 * Workflows admin screen (`WorkflowsView`) and the per-bot Workflows sub-view
 * (`BotWorkflowsView`).
 */
import { useMemo, useState } from 'react'
import {
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  XCircle,
} from 'lucide-react'
import type { BotSummary } from '@shared/bots'
import {
  isToolAllowedByPermissions,
  mutatingToolsGrantedByPermissions,
  WORKFLOW_PLACEMENTS,
  type WorkflowActionRecord,
  type WorkflowPlacement,
  type WorkflowRecord,
  type WorkflowRunDetail,
  type WorkflowRunRecord,
  type WorkflowToolDescriptor,
} from '@shared/workflows'
import { errorMessage } from '@renderer/api/client'
import { useWorkflows } from '@renderer/state/workflowsStore'
import { toast } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import { confirm } from '@renderer/ui/confirm'
import { Banner, EmptyState } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { formatDuration, relativeTime } from '@renderer/util/format'

export const WORKFLOW_PERMISSION_PRESETS: ReadonlyArray<{ pattern: string; label: string; description: string }> = [
  { pattern: 'opengit-read:*', label: 'OpenGit Read', description: 'Read repositories, git status/log, issues, and PRs' },
  { pattern: 'opengit-action:*', label: 'OpenGit Actions (mutating)', description: 'Create/update/comment/label issues, manage/review/merge PRs, stage, commit' },
  { pattern: 'retrieval:*', label: 'Bot Retrieval & Workflows', description: 'Search bot rules/skills/history and manage workflows' },
  { pattern: 'communication:*', label: 'Bot Communication', description: 'Message other bots (requires runAsBotId)' },
  { pattern: 'agent-management:*', label: 'Sub-bot Management (mutating)', description: 'Create/stop sub-bots (requires runAsBotId)' },
  { pattern: 'cli-agents:*', label: 'CLI Agents (mutating)', description: 'Start, message, inspect, resume, close, and clean up managed CLI agents' },
]

export const STARTER_WORKFLOW_CODE = `// Code-mode durable workflow (QuickJS-WASI sandbox)
// Available globals: ctx, input
const now = ctx.now();
const summary = await ctx.step('prepare', () => ({
  received: input,
  startedAt: now,
}));
return summary;
`

export function workflowRunStatusLabel(status: WorkflowRunRecord['status']): string {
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

export function workflowOwnerDisplayLabel(
  wf: Pick<WorkflowRecord, 'authorKind' | 'ownerBotId' | 'ownerBotName'>,
  bots?: readonly Pick<BotSummary, 'id' | 'name'>[],
): string {
  if (wf.authorKind === 'system') return 'System'
  if (wf.ownerBotId) {
    const matched = bots?.find((b) => b.id === wf.ownerBotId)
    return matched?.name ?? wf.ownerBotName ?? 'Deleted bot'
  }
  return 'Workspace'
}

export async function toggleWorkflowEnabledWithConfirm(
  wf: WorkflowRecord,
  tools: readonly WorkflowToolDescriptor[],
): Promise<boolean> {
  const nextEnabled = !wf.enabled
  if (nextEnabled) {
    const mutating = mutatingToolsGrantedByPermissions(wf.permissions, tools)
    if (mutating.length > 0 && wf.authorKind === 'bot') {
      const ok = await confirm({
        title: `Enable "${wf.name}"?`,
        description: `This bot-authored workflow declares mutating tools: ${mutating.join(', ')}. Enable it?`,
        confirmLabel: 'Enable workflow',
      })
      if (!ok) return false
    }
  }
  try {
    await useWorkflows.getState().updateWorkflow(wf.id, { enabled: nextEnabled })
    return true
  } catch (err) {
    toast('error', 'Could not update workflow', errorMessage(err))
    return false
  }
}

export async function deleteWorkflowWithConfirm(wf: WorkflowRecord): Promise<boolean> {
  if (wf.authorKind === 'system') return false
  const ok = await confirm({
    title: `Delete "${wf.name}"?`,
    description: 'This removes the workflow, its revisions, bound actions, and run history.',
    confirmLabel: 'Delete',
    danger: true,
  })
  if (!ok) return false
  try {
    await useWorkflows.getState().deleteWorkflow(wf.id)
    toast('info', `Deleted workflow "${wf.name}"`)
    return true
  } catch (err) {
    toast('error', 'Could not delete workflow', errorMessage(err))
    return false
  }
}

export function WorkflowPermissionsPanel({
  permsDraft,
  tools,
  isReadOnly,
  saving,
  onChangePerms,
  onSave,
}: {
  permsDraft: string[]
  tools: readonly WorkflowToolDescriptor[]
  isReadOnly: boolean
  saving: boolean
  onChangePerms: (next: string[]) => void
  onSave: () => void
}) {
  const [customPermInput, setCustomPermInput] = useState('')
  const grantedMutatingTools = useMemo(
    () => mutatingToolsGrantedByPermissions(permsDraft, tools),
    [permsDraft, tools],
  )

  const togglePermission = (pattern: string) => {
    if (isReadOnly) return
    onChangePerms(
      permsDraft.includes(pattern) ? permsDraft.filter((p) => p !== pattern) : [...permsDraft, pattern],
    )
  }

  const addCustomPermission = () => {
    const trimmed = customPermInput.trim()
    if (!trimmed || isReadOnly) return
    if (!permsDraft.includes(trimmed)) {
      onChangePerms([...permsDraft, trimmed])
    }
    setCustomPermInput('')
  }

  return (
    <>
      <div className="og-workflows__card">
        <div className="og-workflows__label">Permission presets</div>
        <div className="og-workflows__bar-group">
          {WORKFLOW_PERMISSION_PRESETS.map((preset) => {
            const active = permsDraft.includes(preset.pattern)
            return (
              <button
                key={preset.pattern}
                type="button"
                className={cx('og-chip', active && 'og-chip--active')}
                disabled={isReadOnly}
                onClick={() => togglePermission(preset.pattern)}
                title={preset.description}
                data-testid={`perm-preset-${preset.pattern}`}
              >
                {preset.label}
              </button>
            )
          })}
        </div>

        {!isReadOnly && (
          <div className="og-workflows__bar-group">
            <input
              className="og-workflows__input"
              value={customPermInput}
              onChange={(e) => setCustomPermInput(e.target.value)}
              placeholder="Add tool name or pattern (e.g. comment_on_issue)"
              data-testid="workflow-custom-perm-input"
              onKeyDown={(e) => {
                if (e.key === 'Enter') addCustomPermission()
              }}
            />
            <Button size="sm" onClick={addCustomPermission} data-testid="workflow-custom-perm-add">
              Add permission
            </Button>
          </div>
        )}

        {grantedMutatingTools.length > 0 && (
          <Banner tone="warning">
            <strong>Mutating tools permitted ({grantedMutatingTools.length}):</strong> {grantedMutatingTools.join(', ')}
          </Banner>
        )}
      </div>

      <div className="og-workflows__card">
        <div className="og-workflows__label">Catalog tools</div>
        <div className="og-workflows__perm-grid">
          {tools.map((tool) => {
            const explicit = permsDraft.includes(tool.name)
            const effective = isToolAllowedByPermissions(permsDraft, tool.name, tool.category)
            return (
              <label key={tool.name} className="og-workflows__perm-item" title={tool.description}>
                <input
                  type="checkbox"
                  checked={explicit || effective}
                  disabled={isReadOnly || (!explicit && effective)}
                  onChange={() => togglePermission(tool.name)}
                  data-testid={`perm-tool-${tool.name}`}
                />
                <span className="mono">{tool.name}</span>
                {tool.mutating && (
                  <span className="og-workflows__badge og-workflows__badge--mutating">mutating</span>
                )}
                {tool.scope === 'bot' && (
                  <span className="og-workflows__badge og-workflows__badge--bot">bot</span>
                )}
              </label>
            )
          })}
        </div>
      </div>

      {!isReadOnly && (
        <div className="og-workflows__bar">
          <Button
            size="sm"
            variant="primary"
            icon={Save}
            disabled={saving}
            onClick={onSave}
            data-testid="workflow-save-perms-btn"
          >
            {saving ? 'Saving…' : 'Save permissions'}
          </Button>
        </div>
      )}
    </>
  )
}

export function WorkflowActionsPanel({
  workflow,
  actions,
  tools,
  compact = false,
}: {
  workflow: WorkflowRecord
  actions: readonly WorkflowActionRecord[]
  tools: readonly WorkflowToolDescriptor[]
  compact?: boolean
}) {
  const [newActionName, setNewActionName] = useState('')
  const [newActionDesc, setNewActionDesc] = useState('')
  const [newActionPlacement, setNewActionPlacement] = useState<WorkflowPlacement>('issue.context-menu')
  const [newActionOrder, setNewActionOrder] = useState('10')

  const handleCreateAction = async () => {
    const name = newActionName.trim()
    if (!name) {
      toast('warning', 'Enter an action name.')
      return
    }
    try {
      const orderNum = Number.parseInt(newActionOrder, 10)
      await useWorkflows.getState().createAction({
        name,
        description: newActionDesc.trim(),
        placement: newActionPlacement,
        workflowId: workflow.id,
        order: Number.isFinite(orderNum) ? orderNum : 10,
        enabled: true,
      })
      setNewActionName('')
      setNewActionDesc('')
      toast('success', `Added action "${name}"`)
    } catch (err) {
      toast('error', 'Could not create action', errorMessage(err))
    }
  }

  const handleToggleActionEnabled = async (action: WorkflowActionRecord) => {
    const nextEnabled = !action.enabled
    if (nextEnabled) {
      const mutating = mutatingToolsGrantedByPermissions(workflow.permissions, tools)
      if (mutating.length > 0 && action.authorKind === 'bot') {
        const ok = await confirm({
          title: `Enable action "${action.name}"?`,
          description: `This action runs "${workflow.name}", which can call mutating tools: ${mutating.join(', ')}.`,
          confirmLabel: 'Enable action',
        })
        if (!ok) return
      }
    }
    try {
      await useWorkflows.getState().updateAction(action.id, { enabled: nextEnabled })
    } catch (err) {
      toast('error', 'Could not update action', errorMessage(err))
    }
  }

  return (
    <>
      <div className="og-workflows__card">
        <div className="og-workflows__label">Bind a custom UI action to &ldquo;{workflow.name}&rdquo;</div>
        <div className={cx('og-workflows__field-row', compact && 'og-workflows__field-row--stack')}>
          <label className="og-workflows__field">
            <span className="og-workflows__label">Action label</span>
            <input
              className="og-workflows__input"
              value={newActionName}
              onChange={(e) => setNewActionName(e.target.value)}
              placeholder="e.g. Comment & tag issue"
              data-testid="workflow-action-name-input"
            />
          </label>
          <label className="og-workflows__field">
            <span className="og-workflows__label">Placement</span>
            <select
              className="og-workflows__select"
              value={newActionPlacement}
              onChange={(e) => setNewActionPlacement(e.target.value as WorkflowPlacement)}
              data-testid="workflow-action-placement-select"
            >
              {WORKFLOW_PLACEMENTS.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className={cx('og-workflows__field-row', compact && 'og-workflows__field-row--stack')}>
          <label className="og-workflows__field">
            <span className="og-workflows__label">Description</span>
            <input
              className="og-workflows__input"
              value={newActionDesc}
              onChange={(e) => setNewActionDesc(e.target.value)}
              placeholder="Optional description"
              data-testid="workflow-action-desc-input"
            />
          </label>
          <label className="og-workflows__field">
            <span className="og-workflows__label">Sort order</span>
            <input
              className="og-workflows__input"
              type="number"
              value={newActionOrder}
              onChange={(e) => setNewActionOrder(e.target.value)}
              data-testid="workflow-action-order-input"
            />
          </label>
        </div>
        <div>
          <Button
            size="sm"
            variant="primary"
            icon={Plus}
            onClick={() => void handleCreateAction()}
            data-testid="workflow-action-create-btn"
          >
            Add action
          </Button>
        </div>
      </div>

      <div className="og-workflows__card" data-testid="workflow-actions-list">
        <div className="og-workflows__label">Configured actions</div>
        {actions.length === 0 ? (
          <EmptyState title="No actions bound">Add an action above to surface this workflow in issue context menus.</EmptyState>
        ) : (
          actions.map((act) => (
            <div
              key={act.id}
              className="og-workflows__bar"
              data-testid={`workflow-action-row-${act.id}`}
            >
              <div className="og-workflows__bar-group">
                <strong>{act.name}</strong>
                <span className="og-workflows__badge mono">{act.placement}</span>
                <span className={cx('og-workflows__badge', `og-workflows__badge--${act.authorKind}`)}>
                  {act.authorKind}
                </span>
                <span className="og-workflows__badge">order {act.order}</span>
              </div>
              <div className="og-workflows__bar-group">
                <label className="og-workflows__bar-group">
                  <input
                    type="checkbox"
                    checked={act.enabled}
                    onChange={() => void handleToggleActionEnabled(act)}
                    data-testid={`workflow-action-toggle-${act.id}`}
                  />
                  <span>Enabled</span>
                </label>
                {act.authorKind !== 'system' && (
                  <Button
                    size="sm"
                    variant="danger"
                    icon={Trash2}
                    onClick={() => void useWorkflows.getState().deleteAction(act.id)}
                    data-testid={`workflow-action-delete-${act.id}`}
                  >
                    Delete
                  </Button>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </>
  )
}

export function WorkflowRunsPanel({
  workflow,
  runs,
  selectedRunId,
  selectedRunDetail,
  compact = false,
}: {
  workflow: WorkflowRecord
  runs: readonly WorkflowRunRecord[]
  selectedRunId: string | null
  selectedRunDetail: WorkflowRunDetail | null
  compact?: boolean
}) {
  const [runInputJson, setRunInputJson] = useState('{}')
  const [runningManual, setRunningManual] = useState(false)
  const [askAnswerDraft, setAskAnswerDraft] = useState('')

  const handleManualRun = async () => {
    let parsed: unknown = {}
    try {
      parsed = runInputJson.trim() ? (JSON.parse(runInputJson) as unknown) : {}
    } catch (err) {
      toast('error', 'Invalid JSON input', errorMessage(err))
      return
    }
    setRunningManual(true)
    try {
      await useWorkflows.getState().runWorkflow(workflow.id, parsed)
    } catch (err) {
      toast('error', 'Could not start workflow run', errorMessage(err))
    } finally {
      setRunningManual(false)
    }
  }

  const handleSubmitAskAnswer = async (runId: string, answer: unknown) => {
    try {
      await useWorkflows.getState().answerWait(runId, answer)
      setAskAnswerDraft('')
    } catch (err) {
      toast('error', 'Could not submit answer', errorMessage(err))
    }
  }

  const detailMatchesWorkflow = selectedRunDetail?.run.workflowId === workflow.id ? selectedRunDetail : null

  return (
    <>
      <div className="og-workflows__card">
        <div className="og-workflows__bar">
          <span className="og-workflows__label">Test / Manual run input (JSON)</span>
          <Button
            size="sm"
            variant="primary"
            icon={Play}
            disabled={runningManual}
            onClick={() => void handleManualRun()}
            data-testid="workflow-manual-run-btn"
          >
            {runningManual ? 'Starting…' : 'Run workflow'}
          </Button>
        </div>
        <textarea
          className="og-workflows__textarea og-workflows__json"
          value={runInputJson}
          onChange={(e) => setRunInputJson(e.target.value)}
          spellCheck={false}
          data-testid="workflow-manual-input"
        />
      </div>

      <div className={cx('og-workflows__runs-layout', compact && 'og-workflows__runs-layout--compact')}>
        <div className="og-workflows__runs-list" data-testid="workflow-runs-list">
          {runs.length === 0 ? (
            <EmptyState title="No runs yet">Start a test run or trigger a bound action.</EmptyState>
          ) : (
            runs.map((run) => (
              <div
                key={run.id}
                role="button"
                tabIndex={0}
                className={cx('og-workflows__run-row', selectedRunId === run.id && 'og-workflows__run-row--active')}
                onClick={() => void useWorkflows.getState().selectRun(run.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    void useWorkflows.getState().selectRun(run.id)
                  }
                }}
                data-testid="workflow-run-row"
                data-run-id={run.id}
                data-run-status={run.status}
              >
                <div className="og-workflows__bar">
                  <span className={cx('og-workflows__badge', `og-workflows__badge--${run.status}`)} data-testid="workflow-run-status">
                    {workflowRunStatusLabel(run.status)}
                  </span>
                  <span className="mono og-workflows__meta-small">
                    rev {run.revision} · {relativeTime(run.createdAt)}
                  </span>
                </div>
                <div className="og-workflows__bar-group" onClick={(e) => e.stopPropagation()}>
                  {(run.status === 'queued' || run.status === 'running' || run.status === 'waiting') && (
                    <Button
                      size="sm"
                      icon={Pause}
                      onClick={() => void useWorkflows.getState().pauseRun(run.id)}
                      data-testid="workflow-run-pause"
                    >
                      Pause
                    </Button>
                  )}
                  {run.status === 'paused' && (
                    <Button
                      size="sm"
                      icon={Play}
                      onClick={() => void useWorkflows.getState().resumeRun(run.id)}
                      data-testid="workflow-run-resume"
                    >
                      Resume
                    </Button>
                  )}
                  {(run.status === 'queued' || run.status === 'running' || run.status === 'waiting' || run.status === 'paused') && (
                    <Button
                      size="sm"
                      icon={XCircle}
                      onClick={() => void useWorkflows.getState().cancelRun(run.id)}
                      data-testid="workflow-run-cancel"
                    >
                      Cancel
                    </Button>
                  )}
                  {(run.status === 'failed' || run.status === 'cancelled') && (
                    <Button
                      size="sm"
                      icon={RotateCcw}
                      onClick={() => void useWorkflows.getState().retryRun(run.id)}
                      data-testid="workflow-run-retry"
                    >
                      Retry
                    </Button>
                  )}
                  <Button
                    size="sm"
                    icon={RefreshCw}
                    onClick={() => void useWorkflows.getState().rerun(run.id)}
                    data-testid="workflow-run-rerun"
                  >
                    Rerun
                  </Button>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="og-workflows__card" data-testid="workflow-run-detail">
          {!detailMatchesWorkflow ? (
            <EmptyState title="Select a run">Click a run to inspect its step and tool timeline.</EmptyState>
          ) : (
            <>
              <div className="og-workflows__bar">
                <div className="og-workflows__bar-group">
                  <span
                    className={cx('og-workflows__badge', `og-workflows__badge--${detailMatchesWorkflow.run.status}`)}
                    data-testid="workflow-detail-status"
                  >
                    {workflowRunStatusLabel(detailMatchesWorkflow.run.status)}
                  </span>
                  <span className="mono og-workflows__meta-small">
                    {detailMatchesWorkflow.run.id}
                  </span>
                </div>
                <span className="mono og-workflows__meta-small">
                  rev {detailMatchesWorkflow.run.revision} · trigger: {detailMatchesWorkflow.run.trigger.kind}
                </span>
              </div>

              {detailMatchesWorkflow.run.waitState?.kind === 'askUser' &&
                (detailMatchesWorkflow.run.status === 'waiting' || detailMatchesWorkflow.run.status === 'paused') && (
                  <div className="og-workflows__card" data-testid="workflow-ask-user-panel">
                    <div className="og-workflows__label">Waiting for your answer</div>
                    <div>{detailMatchesWorkflow.run.waitState.prompt}</div>
                    {detailMatchesWorkflow.run.waitState.choices && detailMatchesWorkflow.run.waitState.choices.length > 0 && (
                      <div className="og-workflows__bar-group">
                        {detailMatchesWorkflow.run.waitState.choices.map((choice) => (
                          <Button
                            key={choice}
                            size="sm"
                            variant="primary"
                            onClick={() => void handleSubmitAskAnswer(detailMatchesWorkflow.run.id, choice)}
                            data-testid={`workflow-ask-choice-${choice}`}
                          >
                            {choice}
                          </Button>
                        ))}
                      </div>
                    )}
                    <div className="og-workflows__bar-group">
                      <input
                        className="og-workflows__input og-workflows__flex-1"
                        value={askAnswerDraft}
                        onChange={(e) => setAskAnswerDraft(e.target.value)}
                        placeholder={detailMatchesWorkflow.run.waitState.placeholder ?? 'Type your answer…'}
                        data-testid="workflow-ask-input"
                      />
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => void handleSubmitAskAnswer(detailMatchesWorkflow.run.id, askAnswerDraft)}
                        data-testid="workflow-ask-submit"
                      >
                        Submit answer
                      </Button>
                    </div>
                  </div>
                )}

              {detailMatchesWorkflow.run.error && (
                <Banner tone="danger">
                  <strong>Run error:</strong> {detailMatchesWorkflow.run.error}
                </Banner>
              )}

              <div className="og-workflows__label">Step &amp; Tool Timeline ({detailMatchesWorkflow.steps.length})</div>
              {detailMatchesWorkflow.steps.length === 0 ? (
                <div className="og-workflows__muted">No steps recorded yet.</div>
              ) : (
                detailMatchesWorkflow.steps.map((step) => {
                  const dur =
                    step.finishedAt !== null ? formatDuration(Math.max(0, step.finishedAt - step.startedAt)) : 'running…'
                  return (
                    <div key={step.seq} className="og-workflows__step-row" data-testid="workflow-step-row">
                      <div className="og-workflows__bar">
                        <div className="og-workflows__bar-group">
                          <span className="mono">#{step.seq}</span>
                          <span className="og-workflows__badge">{step.kind}</span>
                          <strong>{step.toolName ?? step.name}</strong>
                          <span className={cx('og-workflows__badge', `og-workflows__badge--${step.status}`)}>
                            {step.status}
                          </span>
                        </div>
                        <span className="mono og-workflows__meta-small">
                          attempts: {step.attempts} · {dur}
                        </span>
                      </div>
                      {step.argsSummary && (
                        <div className="og-workflows__step-args">{step.argsSummary}</div>
                      )}
                      {step.error && (
                        <pre className="og-workflows__pre og-workflows__pre--danger">
                          {step.error}
                        </pre>
                      )}
                      {step.result !== null && step.result !== undefined && (
                        <pre className="og-workflows__pre">{JSON.stringify(step.result, null, 2)}</pre>
                      )}
                    </div>
                  )
                })
              )}

              {detailMatchesWorkflow.run.output !== null && detailMatchesWorkflow.run.output !== undefined && (
                <>
                  <div className="og-workflows__label">Run Output</div>
                  <pre className="og-workflows__pre" data-testid="workflow-run-output">
                    {JSON.stringify(detailMatchesWorkflow.run.output, null, 2)}
                  </pre>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </>
  )
}
