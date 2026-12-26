/**
 * Durable code-mode Workflows view:
 * - Workflow list with author badges, revisions, and enabled toggles
 * - JS code editor with ctx/tool API reference
 * - Permissions editor with mutating-tool transparency
 * - Custom UI action / placement bindings editor (v1: issue.context-menu)
 * - Manual run with JSON input + live run history & step/tool timeline
 * - Run controls: Pause, Resume, Cancel, Retry, Rerun, and inline askUser answers
 */
import { useEffect, useMemo, useState } from 'react'
import {
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  Workflow,
  XCircle,
} from 'lucide-react'
import {
  isToolAllowedByPermissions,
  mutatingToolsGrantedByPermissions,
  WORKFLOW_DEFAULT_PERMISSIONS,
  WORKFLOW_PLACEMENTS,
  type WorkflowActionRecord,
  type WorkflowPlacement,
  type WorkflowRecord,
  type WorkflowRunRecord,
} from '@shared/workflows'
import { errorMessage } from '@renderer/api/client'
import { useBots } from '@renderer/state/botStore'
import { useWorkflows } from '@renderer/state/workflowsStore'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { confirm } from '@renderer/ui/confirm'
import { Banner, EmptyState } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { formatDuration, relativeTime } from '@renderer/util/format'
import '../styles/workflows.css'

type WorkflowEditorTab = 'code' | 'permissions' | 'actions' | 'runs'

const PERMISSION_PRESETS: ReadonlyArray<{ pattern: string; label: string; description: string }> = [
  { pattern: 'opengit-read:*', label: 'OpenGit Read', description: 'Read repositories, git status/log, issues, and PRs' },
  { pattern: 'opengit-action:*', label: 'OpenGit Actions (mutating)', description: 'Create/update/comment/label issues, manage/review/merge PRs, stage, commit' },
  { pattern: 'retrieval:*', label: 'Bot Retrieval & Workflows', description: 'Search bot rules/skills/history and manage workflows' },
  { pattern: 'communication:*', label: 'Bot Communication', description: 'Message other bots (requires runAsBotId)' },
  { pattern: 'agent-management:*', label: 'Sub-bot Management (mutating)', description: 'Create/stop sub-bots (requires runAsBotId)' },
  { pattern: 'cli-agents:*', label: 'CLI Agents (mutating)', description: 'Start, message, inspect, resume, stop, and clean up managed CLI agents' },
]

const STARTER_WORKFLOW_CODE = `// Code-mode durable workflow (QuickJS-WASI sandbox)
// Available globals: ctx, input
const now = ctx.now();
const summary = await ctx.step('prepare', () => ({
  received: input,
  startedAt: now,
}));
return summary;
`

function statusLabel(status: WorkflowRunRecord['status']): string {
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

export function WorkflowsView() {
  const workflows = useWorkflows((s) => s.workflows)
  const actions = useWorkflows((s) => s.actions)
  const runs = useWorkflows((s) => s.runs)
  const tools = useWorkflows((s) => s.tools)
  const selectedWorkflowId = useWorkflows((s) => s.selectedWorkflowId)
  const selectedRunId = useWorkflows((s) => s.selectedRunId)
  const selectedRunDetail = useWorkflows((s) => s.selectedRunDetail)
  const loading = useWorkflows((s) => s.loading)
  const error = useWorkflows((s) => s.error)
  const bots = useBots((s) => s.bots)

  const [activeTab, setActiveTab] = useState<WorkflowEditorTab>('code')
  const [creating, setCreating] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [descDraft, setDescDraft] = useState('')
  const [codeDraft, setCodeDraft] = useState('')
  const [permsDraft, setPermsDraft] = useState<string[]>([...WORKFLOW_DEFAULT_PERMISSIONS])
  const [runAsBotDraft, setRunAsBotDraft] = useState<string>('')
  const [customPermInput, setCustomPermInput] = useState('')
  const [showDocs, setShowDocs] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  // Manual run state
  const [runInputJson, setRunInputJson] = useState('{}')
  const [runningManual, setRunningManual] = useState(false)

  // New action form state
  const [newActionName, setNewActionName] = useState('')
  const [newActionDesc, setNewActionDesc] = useState('')
  const [newActionPlacement, setNewActionPlacement] = useState<WorkflowPlacement>('issue.context-menu')
  const [newActionOrder, setNewActionOrder] = useState('10')

  // askUser answer draft
  const [askAnswerDraft, setAskAnswerDraft] = useState('')

  useEffect(() => {
    void useWorkflows.getState().refresh()
    void useBots.getState().hydrate()
  }, [])

  const selectedWorkflow: WorkflowRecord | null = useMemo(
    () => (creating ? null : workflows.find((w) => w.id === selectedWorkflowId) ?? null),
    [creating, workflows, selectedWorkflowId],
  )

  useEffect(() => {
    if (creating) return
    if (selectedWorkflow) {
      setNameDraft(selectedWorkflow.name)
      setDescDraft(selectedWorkflow.description)
      setCodeDraft(selectedWorkflow.code)
      setPermsDraft([...selectedWorkflow.permissions])
      setRunAsBotDraft(selectedWorkflow.runAsBotId ?? '')
      setSaveError(null)
    }
  }, [creating, selectedWorkflow?.id, selectedWorkflow?.currentRevision, selectedWorkflow?.updatedAt])

  const workflowRuns = useMemo(
    () => (selectedWorkflow ? runs.filter((r) => r.workflowId === selectedWorkflow.id) : runs),
    [runs, selectedWorkflow],
  )

  const workflowActions = useMemo(
    () => (selectedWorkflow ? actions.filter((a) => a.workflowId === selectedWorkflow.id) : actions),
    [actions, selectedWorkflow],
  )

  const grantedMutatingTools = useMemo(
    () => mutatingToolsGrantedByPermissions(permsDraft, tools),
    [permsDraft, tools],
  )

  const isReadOnlySystem = selectedWorkflow?.authorKind === 'system'

  const startCreateNew = () => {
    setCreating(true)
    setNameDraft('')
    setDescDraft('')
    setCodeDraft(STARTER_WORKFLOW_CODE)
    setPermsDraft([...WORKFLOW_DEFAULT_PERMISSIONS])
    setRunAsBotDraft('')
    setSaveError(null)
    setActiveTab('code')
  }

  const handleSave = async () => {
    setSaving(true)
    setSaveError(null)
    try {
      if (creating) {
        const created = await useWorkflows.getState().createWorkflow({
          name: nameDraft.trim(),
          description: descDraft.trim(),
          code: codeDraft,
          permissions: permsDraft,
          runAsBotId: runAsBotDraft || null,
          enabled: true,
        })
        setCreating(false)
        useWorkflows.getState().selectWorkflow(created.id)
        toast('success', `Created workflow "${created.name}"`)
      } else if (selectedWorkflow) {
        const updated = await useWorkflows.getState().updateWorkflow(selectedWorkflow.id, {
          name: nameDraft.trim(),
          description: descDraft.trim(),
          code: codeDraft,
          permissions: permsDraft,
          runAsBotId: runAsBotDraft || null,
        })
        toast('success', `Saved "${updated.name}" (rev ${updated.currentRevision})`)
      }
    } catch (err) {
      setSaveError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const handleToggleWorkflowEnabled = async (wf: WorkflowRecord) => {
    const nextEnabled = !wf.enabled
    if (nextEnabled) {
      const mutating = mutatingToolsGrantedByPermissions(wf.permissions, tools)
      if (mutating.length > 0 && wf.authorKind === 'bot') {
        const ok = await confirm({
          title: `Enable "${wf.name}"?`,
          description: `This bot-authored workflow declares mutating tools: ${mutating.join(', ')}. Enable it?`,
          confirmLabel: 'Enable workflow',
        })
        if (!ok) return
      }
    }
    try {
      await useWorkflows.getState().updateWorkflow(wf.id, { enabled: nextEnabled })
    } catch (err) {
      toast('error', 'Could not update workflow', errorMessage(err))
    }
  }

  const handleDeleteWorkflow = async () => {
    if (!selectedWorkflow || selectedWorkflow.authorKind === 'system') return
    const ok = await confirm({
      title: `Delete "${selectedWorkflow.name}"?`,
      description: 'This removes the workflow, its revisions, bound actions, and run history.',
      confirmLabel: 'Delete',
      danger: true,
    })
    if (!ok) return
    try {
      await useWorkflows.getState().deleteWorkflow(selectedWorkflow.id)
      toast('info', `Deleted workflow "${selectedWorkflow.name}"`)
    } catch (err) {
      toast('error', 'Could not delete workflow', errorMessage(err))
    }
  }

  const togglePermission = (pattern: string) => {
    if (isReadOnlySystem) return
    setPermsDraft((current) =>
      current.includes(pattern) ? current.filter((p) => p !== pattern) : [...current, pattern],
    )
  }

  const addCustomPermission = () => {
    const trimmed = customPermInput.trim()
    if (!trimmed || isReadOnlySystem) return
    if (!permsDraft.includes(trimmed)) {
      setPermsDraft((current) => [...current, trimmed])
    }
    setCustomPermInput('')
  }

  const handleCreateAction = async () => {
    if (!selectedWorkflow) return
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
        workflowId: selectedWorkflow.id,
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
      const targetWf = workflows.find((w) => w.id === action.workflowId)
      const mutating = targetWf ? mutatingToolsGrantedByPermissions(targetWf.permissions, tools) : []
      if (mutating.length > 0 && action.authorKind === 'bot') {
        const ok = await confirm({
          title: `Enable action "${action.name}"?`,
          description: `This action runs "${targetWf?.name ?? action.workflowId}", which can call mutating tools: ${mutating.join(', ')}.`,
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

  const handleManualRun = async () => {
    if (!selectedWorkflow) return
    let parsed: unknown = {}
    try {
      parsed = runInputJson.trim() ? (JSON.parse(runInputJson) as unknown) : {}
    } catch (err) {
      toast('error', 'Invalid JSON input', errorMessage(err))
      return
    }
    setRunningManual(true)
    try {
      await useWorkflows.getState().runWorkflow(selectedWorkflow.id, parsed)
      setActiveTab('runs')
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

  return (
    <div className="og-workflows" data-testid="workflows-view">
      <header className="og-workflows__header">
        <div className="og-workflows__header-title">
          <Workflow size={16} aria-hidden />
          <span>Workflows</span>
        </div>
        <div className="og-workflows__header-actions">
          <Button size="sm" variant="primary" icon={Plus} onClick={startCreateNew} data-testid="workflow-new-btn">
            New workflow
          </Button>
          <IconButton
            icon={RefreshCw}
            label="Refresh workflows"
            onClick={() => void useWorkflows.getState().refresh()}
            disabled={loading}
            data-testid="workflows-refresh"
          />
        </div>
      </header>

      {error && <Banner tone="danger">{error}</Banner>}

      <div className="og-workflows__body">
        <aside className="og-workflows__sidebar" data-testid="workflows-list">
          {workflows.length === 0 ? (
            <EmptyState title="No workflows yet">Create a durable JavaScript workflow to automate tasks.</EmptyState>
          ) : (
            workflows.map((wf) => (
              <div
                key={wf.id}
                role="button"
                tabIndex={0}
                className={cx('og-workflows__list-item', !creating && selectedWorkflow?.id === wf.id && 'og-workflows__list-item--active')}
                onClick={() => {
                  setCreating(false)
                  useWorkflows.getState().selectWorkflow(wf.id)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setCreating(false)
                    useWorkflows.getState().selectWorkflow(wf.id)
                  }
                }}
                data-testid={`workflow-item-${wf.id}`}
                data-workflow-name={wf.name}
              >
                <div className="og-workflows__list-meta">
                  <span className="og-workflows__list-name">{wf.name}</span>
                  <div className="og-workflows__list-tags">
                    <span className={cx('og-workflows__badge', `og-workflows__badge--${wf.authorKind}`)}>
                      {wf.authorKind}
                    </span>
                    <span className="mono">rev {wf.currentRevision}</span>
                    {!wf.enabled && <span className="og-workflows__badge">disabled</span>}
                  </div>
                </div>
                {wf.authorKind !== 'system' && (
                  <input
                    type="checkbox"
                    checked={wf.enabled}
                    aria-label={`Enable ${wf.name}`}
                    data-testid={`workflow-toggle-${wf.id}`}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => void handleToggleWorkflowEnabled(wf)}
                  />
                )}
              </div>
            ))
          )}
        </aside>

        <section className="og-workflows__main">
          {!creating && !selectedWorkflow ? (
            <EmptyState title="Select a workflow">Choose a workflow from the list or create a new one.</EmptyState>
          ) : (
            <>
              <div className="og-workflows__tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'code'}
                  className={cx('og-chip', activeTab === 'code' && 'og-chip--active')}
                  onClick={() => setActiveTab('code')}
                  data-testid="workflow-tab-code"
                >
                  Code &amp; Settings
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'permissions'}
                  className={cx('og-chip', activeTab === 'permissions' && 'og-chip--active')}
                  onClick={() => setActiveTab('permissions')}
                  data-testid="workflow-tab-permissions"
                >
                  Permissions ({permsDraft.length})
                </button>
                {!creating && (
                  <>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === 'actions'}
                      className={cx('og-chip', activeTab === 'actions' && 'og-chip--active')}
                      onClick={() => setActiveTab('actions')}
                      data-testid="workflow-tab-actions"
                    >
                      Actions ({workflowActions.length})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === 'runs'}
                      className={cx('og-chip', activeTab === 'runs' && 'og-chip--active')}
                      onClick={() => setActiveTab('runs')}
                      data-testid="workflow-tab-runs"
                    >
                      Runs ({workflowRuns.length})
                    </button>
                  </>
                )}
              </div>

              <div className="og-workflows__content">
                {saveError && <Banner tone="danger">{saveError}</Banner>}

                {activeTab === 'code' && (
                  <>
                    {isReadOnlySystem && (
                      <Banner tone="info">
                        <strong>System workflow (read-only):</strong> Built-in system workflows run through the same durable engine and can be inspected or manually run, but cannot be edited or deleted.
                      </Banner>
                    )}
                    <div className="og-workflows__field-row">
                      <label className="og-workflows__field">
                        <span className="og-workflows__label">Name</span>
                        <input
                          className="og-workflows__input"
                          value={nameDraft}
                          onChange={(e) => setNameDraft(e.target.value)}
                          disabled={isReadOnlySystem}
                          placeholder="e.g. Auto-label bug issues"
                          data-testid="workflow-name-input"
                        />
                      </label>
                      <label className="og-workflows__field">
                        <span className="og-workflows__label">Run as bot (optional, for bot-scoped tools)</span>
                        <select
                          className="og-workflows__select"
                          value={runAsBotDraft}
                          onChange={(e) => setRunAsBotDraft(e.target.value)}
                          disabled={isReadOnlySystem}
                          data-testid="workflow-run-as-bot"
                        >
                          <option value="">None (workspace tools only)</option>
                          {bots.map((bot) => (
                            <option key={bot.id} value={bot.id}>
                              {bot.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    <label className="og-workflows__field">
                      <span className="og-workflows__label">Description</span>
                      <input
                        className="og-workflows__input"
                        value={descDraft}
                        onChange={(e) => setDescDraft(e.target.value)}
                        disabled={isReadOnlySystem}
                        placeholder="Short description of what this workflow does"
                        data-testid="workflow-desc-input"
                      />
                    </label>

                    <div className="og-workflows__field">
                      <div className="og-workflows__bar">
                        <span className="og-workflows__label">JavaScript code (QuickJS-WASI, top-level await supported)</span>
                        <Button size="sm" variant="default" onClick={() => setShowDocs((v) => !v)}>
                          {showDocs ? 'Hide API reference' : 'Show ctx & tools API'}
                        </Button>
                      </div>
                      {showDocs && (
                        <div className="og-workflows__card og-workflows__docs" data-testid="workflow-api-docs">
                          <div>
                            <strong>Runtime globals:</strong> <code>ctx</code>, <code>input</code>. Ambient <code>Date</code>, <code>Math.random</code>, timers, filesystem, and network are disabled for determinism.
                          </div>
                          <div>
                            <strong>Durable primitives:</strong> <code>await ctx.step(name, fn, &#123; retries, timeoutMs &#125;)</code>, <code>await ctx.sleep(ms | iso)</code>, <code>await ctx.askUser(prompt, &#123; choices &#125;)</code>, <code>await ctx.waitFor(event, predicate, &#123; timeoutMs &#125;)</code>, <code>ctx.now()</code>, <code>ctx.random()</code>.
                          </div>
                          <div>
                            <strong>Tool catalog:</strong> <code>await ctx.tools.&lt;name&gt;(args)</code>, <code>await ctx.tools.call(name, args)</code>, <code>ctx.tools.list()</code>, <code>ctx.searchTools(query)</code>, <code>ctx.describeTool(name)</code>.
                          </div>
                        </div>
                      )}
                      <textarea
                        className="og-workflows__textarea og-workflows__code"
                        value={codeDraft}
                        onChange={(e) => setCodeDraft(e.target.value)}
                        readOnly={isReadOnlySystem}
                        spellCheck={false}
                        data-testid="workflow-code-input"
                      />
                    </div>

                    <div className="og-workflows__bar">
                      <div className="og-workflows__bar-group">
                        {!isReadOnlySystem && (
                          <Button
                            size="sm"
                            variant="primary"
                            icon={Save}
                            disabled={saving || !nameDraft.trim() || !codeDraft.trim()}
                            onClick={() => void handleSave()}
                            data-testid="workflow-save-btn"
                          >
                            {saving ? 'Saving…' : creating ? 'Create workflow' : 'Save revision'}
                          </Button>
                        )}
                        {creating && (
                          <Button size="sm" variant="default" onClick={() => setCreating(false)}>
                            Cancel
                          </Button>
                        )}
                      </div>
                      {!creating && selectedWorkflow && !isReadOnlySystem && (
                        <Button
                          size="sm"
                          variant="danger"
                          icon={Trash2}
                          onClick={() => void handleDeleteWorkflow()}
                          data-testid="workflow-delete-btn"
                        >
                          Delete workflow
                        </Button>
                      )}
                    </div>
                  </>
                )}

                {activeTab === 'permissions' && (
                  <>
                    <div className="og-workflows__card">
                      <div className="og-workflows__label">Permission presets</div>
                      <div className="og-workflows__bar-group">
                        {PERMISSION_PRESETS.map((preset) => {
                          const active = permsDraft.includes(preset.pattern)
                          return (
                            <button
                              key={preset.pattern}
                              type="button"
                              className={cx('og-chip', active && 'og-chip--active')}
                              disabled={isReadOnlySystem}
                              onClick={() => togglePermission(preset.pattern)}
                              title={preset.description}
                              data-testid={`perm-preset-${preset.pattern}`}
                            >
                              {preset.label}
                            </button>
                          )
                        })}
                      </div>

                      {!isReadOnlySystem && (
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
                                disabled={isReadOnlySystem || (!explicit && effective)}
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

                    {!isReadOnlySystem && (
                      <div className="og-workflows__bar">
                        <Button
                          size="sm"
                          variant="primary"
                          icon={Save}
                          disabled={saving}
                          onClick={() => void handleSave()}
                          data-testid="workflow-save-perms-btn"
                        >
                          {saving ? 'Saving…' : 'Save permissions'}
                        </Button>
                      </div>
                    )}
                  </>
                )}

                {activeTab === 'actions' && selectedWorkflow && (
                  <>
                    <div className="og-workflows__card">
                      <div className="og-workflows__label">Bind a custom UI action to &ldquo;{selectedWorkflow.name}&rdquo;</div>
                      <div className="og-workflows__field-row">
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
                      <div className="og-workflows__field-row">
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
                      {workflowActions.length === 0 ? (
                        <EmptyState title="No actions bound">Add an action above to surface this workflow in issue context menus.</EmptyState>
                      ) : (
                        workflowActions.map((act) => (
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
                )}

                {activeTab === 'runs' && selectedWorkflow && (
                  <>
                    <div className="og-workflows__card">
                      <div className="og-workflows__bar">
                        <span className="og-workflows__label">Manual run input (JSON)</span>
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

                    <div className="og-workflows__runs-layout">
                      <div className="og-workflows__runs-list" data-testid="workflow-runs-list">
                        {workflowRuns.length === 0 ? (
                          <EmptyState title="No runs yet">Start a manual run or trigger a bound action.</EmptyState>
                        ) : (
                          workflowRuns.map((run) => (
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
                                  {statusLabel(run.status)}
                                </span>
                                <span className="mono" style={{ fontSize: 11 }}>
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
                        {!selectedRunDetail ? (
                          <EmptyState title="Select a run">Click a run on the left to inspect its step and tool timeline.</EmptyState>
                        ) : (
                          <>
                            <div className="og-workflows__bar">
                              <div className="og-workflows__bar-group">
                                <span
                                  className={cx('og-workflows__badge', `og-workflows__badge--${selectedRunDetail.run.status}`)}
                                  data-testid="workflow-detail-status"
                                >
                                  {statusLabel(selectedRunDetail.run.status)}
                                </span>
                                <span className="mono" style={{ fontSize: 12 }}>
                                  {selectedRunDetail.run.id}
                                </span>
                              </div>
                              <span className="mono" style={{ fontSize: 11 }}>
                                rev {selectedRunDetail.run.revision} · trigger: {selectedRunDetail.run.trigger.kind}
                              </span>
                            </div>

                            {selectedRunDetail.run.waitState?.kind === 'askUser' &&
                              (selectedRunDetail.run.status === 'waiting' || selectedRunDetail.run.status === 'paused') && (
                                <div className="og-workflows__card" data-testid="workflow-ask-user-panel">
                                  <div className="og-workflows__label">Waiting for your answer</div>
                                  <div>{selectedRunDetail.run.waitState.prompt}</div>
                                  {selectedRunDetail.run.waitState.choices && selectedRunDetail.run.waitState.choices.length > 0 && (
                                    <div className="og-workflows__bar-group">
                                      {selectedRunDetail.run.waitState.choices.map((choice) => (
                                        <Button
                                          key={choice}
                                          size="sm"
                                          variant="primary"
                                          onClick={() => void handleSubmitAskAnswer(selectedRunDetail.run.id, choice)}
                                          data-testid={`workflow-ask-choice-${choice}`}
                                        >
                                          {choice}
                                        </Button>
                                      ))}
                                    </div>
                                  )}
                                  <div className="og-workflows__bar-group">
                                    <input
                                      className="og-workflows__input"
                                      style={{ flex: 1 }}
                                      value={askAnswerDraft}
                                      onChange={(e) => setAskAnswerDraft(e.target.value)}
                                      placeholder={selectedRunDetail.run.waitState.placeholder ?? 'Type your answer…'}
                                      data-testid="workflow-ask-input"
                                    />
                                    <Button
                                      size="sm"
                                      variant="primary"
                                      onClick={() => void handleSubmitAskAnswer(selectedRunDetail.run.id, askAnswerDraft)}
                                      data-testid="workflow-ask-submit"
                                    >
                                      Submit answer
                                    </Button>
                                  </div>
                                </div>
                              )}

                            {selectedRunDetail.run.error && (
                              <Banner tone="danger">
                                <strong>Run error:</strong> {selectedRunDetail.run.error}
                              </Banner>
                            )}

                            <div className="og-workflows__label">Step &amp; Tool Timeline ({selectedRunDetail.steps.length})</div>
                            {selectedRunDetail.steps.length === 0 ? (
                              <div style={{ fontSize: 12, color: 'var(--ink-2)' }}>No steps recorded yet.</div>
                            ) : (
                              selectedRunDetail.steps.map((step) => {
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
                                      <span className="mono" style={{ fontSize: 11 }}>
                                        attempts: {step.attempts} · {dur}
                                      </span>
                                    </div>
                                    {step.argsSummary && (
                                      <div style={{ fontSize: 12, color: 'var(--ink-1)' }}>{step.argsSummary}</div>
                                    )}
                                    {step.error && (
                                      <pre className="og-workflows__pre" style={{ color: 'var(--danger, #e5484d)' }}>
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

                            {selectedRunDetail.run.output !== null && selectedRunDetail.run.output !== undefined && (
                              <>
                                <div className="og-workflows__label">Run Output</div>
                                <pre className="og-workflows__pre" data-testid="workflow-run-output">
                                  {JSON.stringify(selectedRunDetail.run.output, null, 2)}
                                </pre>
                              </>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  </>
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  )
}
