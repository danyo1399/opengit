/**
 * Per-bot Workflows sub-view inside the Desktop Bots pane.
 * Manages durable workflows owned by the selected bot:
 * - list with name, description, enabled/draft toggle, permissions summary, updated time, last run status, owner badge
 * - create/edit with owner & run-as locked to the selected bot and inline name/description validation
 * - permissions, workflow-scoped issue.context-menu actions, and test/manual runs with live timeline
 * - delete with confirmation
 */
import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  LoaderCircle,
  Pencil,
  Play,
  Plus,
  Save,
  Trash2,
  Workflow,
} from 'lucide-react'
import type { BotSummary } from '@shared/bots'
import {
  mutatingToolsGrantedByPermissions,
  WORKFLOW_DEFAULT_PERMISSIONS,
  type WorkflowRecord,
  type WorkflowRunRecord,
} from '@shared/workflows'
import { errorMessage } from '@renderer/api/client'
import { useWorkflows } from '@renderer/state/workflowsStore'
import { toast } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import { Banner } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { relativeTime } from '@renderer/util/format'
import {
  deleteWorkflowWithConfirm,
  STARTER_WORKFLOW_CODE,
  toggleWorkflowEnabledWithConfirm,
  WorkflowActionsPanel,
  WorkflowPermissionsPanel,
  WorkflowRunsPanel,
  workflowRunStatusLabel,
} from '../workflows/WorkflowPrimitives'

type BotWorkflowTab = 'code' | 'permissions' | 'actions' | 'runs'

export function BotWorkflowsView({
  bot,
  onBack,
}: {
  bot: BotSummary
  onBack: () => void
}) {
  const workflows = useWorkflows((s) => s.workflows)
  const actions = useWorkflows((s) => s.actions)
  const runs = useWorkflows((s) => s.runs)
  const tools = useWorkflows((s) => s.tools)
  const selectedRunId = useWorkflows((s) => s.selectedRunId)
  const selectedRunDetail = useWorkflows((s) => s.selectedRunDetail)
  const loaded = useWorkflows((s) => s.loaded)
  const loading = useWorkflows((s) => s.loading)
  const loadError = useWorkflows((s) => s.error)

  const [mode, setMode] = useState<'list' | 'create' | 'detail'>('list')
  const [activeWorkflowId, setActiveWorkflowId] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<BotWorkflowTab>('code')

  // Form drafts
  const [nameDraft, setNameDraft] = useState('')
  const [descDraft, setDescDraft] = useState('')
  const [codeDraft, setCodeDraft] = useState('')
  const [permsDraft, setPermsDraft] = useState<string[]>([...WORKFLOW_DEFAULT_PERMISSIONS])
  const [showDocs, setShowDocs] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [nameError, setNameError] = useState<string | null>(null)
  const [descError, setDescError] = useState<string | null>(null)

  useEffect(() => {
    void useWorkflows.getState().refresh()
  }, [bot.id])

  // Reset detail selection if switching bots
  useEffect(() => {
    setMode('list')
    setActiveWorkflowId(null)
    setSaveError(null)
    setNameError(null)
    setDescError(null)
  }, [bot.id])

  const ownedWorkflows = useMemo(
    () => workflows.filter((wf) => wf.ownerBotId === bot.id),
    [workflows, bot.id],
  )

  const lastRunByWorkflowId = useMemo(() => {
    const map = new Map<string, WorkflowRunRecord>()
    for (const run of runs) {
      if (!map.has(run.workflowId)) {
        map.set(run.workflowId, run)
      }
    }
    return map
  }, [runs])

  const activeWorkflow: WorkflowRecord | null = useMemo(
    () => (mode === 'detail' && activeWorkflowId ? ownedWorkflows.find((wf) => wf.id === activeWorkflowId) ?? null : null),
    [mode, activeWorkflowId, ownedWorkflows],
  )

  // If the open workflow was deleted or unowned externally, return cleanly to list
  useEffect(() => {
    if (mode === 'detail' && loaded && activeWorkflowId && !activeWorkflow) {
      setMode('list')
      setActiveWorkflowId(null)
    }
  }, [mode, loaded, activeWorkflowId, activeWorkflow])

  useEffect(() => {
    if (mode !== 'detail' || !activeWorkflow) return
    setNameDraft(activeWorkflow.name)
    setDescDraft(activeWorkflow.description)
    setCodeDraft(activeWorkflow.code)
    setPermsDraft([...activeWorkflow.permissions])
    setSaveError(null)
    setNameError(null)
    setDescError(null)
  }, [mode, activeWorkflow?.id, activeWorkflow?.currentRevision, activeWorkflow?.updatedAt])

  const activeWorkflowActions = useMemo(
    () => (activeWorkflow ? actions.filter((a) => a.workflowId === activeWorkflow.id) : []),
    [actions, activeWorkflow],
  )

  const activeWorkflowRuns = useMemo(
    () => (activeWorkflow ? runs.filter((r) => r.workflowId === activeWorkflow.id) : []),
    [runs, activeWorkflow],
  )

  const openCreate = () => {
    setMode('create')
    setActiveWorkflowId(null)
    setActiveTab('code')
    setNameDraft('')
    setDescDraft('')
    setCodeDraft(STARTER_WORKFLOW_CODE)
    setPermsDraft([...WORKFLOW_DEFAULT_PERMISSIONS])
    setSaveError(null)
    setNameError(null)
    setDescError(null)
  }

  const openWorkflowDetail = (wf: WorkflowRecord, tab: BotWorkflowTab = 'code') => {
    setActiveWorkflowId(wf.id)
    setMode('detail')
    setActiveTab(tab)
    setNameDraft(wf.name)
    setDescDraft(wf.description)
    setCodeDraft(wf.code)
    setPermsDraft([...wf.permissions])
    setSaveError(null)
    setNameError(null)
    setDescError(null)
    if (tab === 'runs') {
      const latestRun = lastRunByWorkflowId.get(wf.id)
      if (latestRun) {
        void useWorkflows.getState().selectRun(latestRun.id)
      }
    }
  }

  const validateFields = (): boolean => {
    const trimmedName = nameDraft.trim()
    const trimmedDesc = descDraft.trim()
    let valid = true
    if (!trimmedName) {
      setNameError('Workflow name is required.')
      valid = false
    } else {
      setNameError(null)
    }
    if (!trimmedDesc) {
      setDescError('Workflow description is required for bot-owned workflows.')
      valid = false
    } else {
      setDescError(null)
    }
    if (!codeDraft.trim()) {
      setSaveError('Workflow JavaScript code cannot be empty.')
      valid = false
    }
    return valid
  }

  const handleSave = async () => {
    setSaveError(null)
    if (!validateFields()) {
      if (activeTab !== 'code') {
        setActiveTab('code')
      }
      return
    }
    setSaving(true)
    try {
      if (mode === 'create') {
        const created = await useWorkflows.getState().createWorkflow({
          name: nameDraft.trim(),
          description: descDraft.trim(),
          code: codeDraft,
          permissions: permsDraft,
          authorKind: 'user',
          ownerBotId: bot.id,
          runAsBotId: bot.id,
          enabled: true,
        })
        setActiveWorkflowId(created.id)
        setMode('detail')
        toast('success', `Created workflow "${created.name}"`)
      } else if (activeWorkflow) {
        const updated = await useWorkflows.getState().updateWorkflow(activeWorkflow.id, {
          name: nameDraft.trim(),
          description: descDraft.trim(),
          code: codeDraft,
          permissions: permsDraft,
          ownerBotId: bot.id,
          runAsBotId: bot.id,
        })
        toast('success', `Saved "${updated.name}" (rev ${updated.currentRevision})`)
      }
    } catch (err) {
      setSaveError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (wf: WorkflowRecord) => {
    const deleted = await deleteWorkflowWithConfirm(wf)
    if (deleted && activeWorkflowId === wf.id) {
      setMode('list')
      setActiveWorkflowId(null)
    }
  }

  if (mode === 'create' || (mode === 'detail' && activeWorkflow)) {
    const isCreating = mode === 'create'
    return (
      <div className="og-bots__workflows-view" data-testid="bot-workflows-view">
        <div className="og-bots__routines-header">
          <button
            type="button"
            className="og-bots__routines-back"
            onClick={() => {
              setMode('list')
              setActiveWorkflowId(null)
            }}
            data-testid="bot-workflow-detail-back"
          >
            <ArrowLeft className="og-bots__routine-inline-icon" aria-hidden />
            <span>Back to workflows</span>
          </button>
          <div className="og-bots__routines-title-group">
            <Workflow className="og-bots__routine-inline-icon" aria-hidden />
            <span className="og-bots__routines-title">
              {isCreating ? 'New workflow' : activeWorkflow!.name}
            </span>
          </div>
        </div>

        <div className="og-bots__workflows-owner-bar" data-testid="bot-workflow-owner-bar">
          <span>
            Owner &amp; runs as: <strong>{bot.name}</strong> (locked)
          </span>
          {!isCreating && activeWorkflow && (
            <label className="og-bots__workflows-inline-toggle">
              <input
                type="checkbox"
                checked={activeWorkflow.enabled}
                onChange={() => void toggleWorkflowEnabledWithConfirm(activeWorkflow, tools)}
                data-testid="bot-workflow-detail-toggle"
              />
              <span>{activeWorkflow.enabled ? 'Enabled' : 'Draft / Disabled'}</span>
            </label>
          )}
        </div>

        <div className="og-bots__workflows-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'code'}
            className={cx('og-chip', activeTab === 'code' && 'og-chip--active')}
            onClick={() => setActiveTab('code')}
            data-testid="bot-workflow-tab-code"
          >
            Code &amp; Settings
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'permissions'}
            className={cx('og-chip', activeTab === 'permissions' && 'og-chip--active')}
            onClick={() => setActiveTab('permissions')}
            data-testid="bot-workflow-tab-permissions"
          >
            Permissions ({permsDraft.length})
          </button>
          {!isCreating && activeWorkflow && (
            <>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'actions'}
                className={cx('og-chip', activeTab === 'actions' && 'og-chip--active')}
                onClick={() => setActiveTab('actions')}
                data-testid="bot-workflow-tab-actions"
              >
                Actions ({activeWorkflowActions.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'runs'}
                className={cx('og-chip', activeTab === 'runs' && 'og-chip--active')}
                onClick={() => setActiveTab('runs')}
                data-testid="bot-workflow-tab-runs"
              >
                Test / Runs ({activeWorkflowRuns.length})
              </button>
            </>
          )}
        </div>

        <div className="og-bots__workflows-editor-body" data-testid="bot-workflow-editor">
          {saveError && <Banner tone="danger">{saveError}</Banner>}

          {activeTab === 'code' && (
            <>
              <label className="og-workflows__field">
                <span className="og-workflows__label">Name *</span>
                <input
                  className={cx('og-workflows__input', nameError && 'og-workflows__input--error')}
                  value={nameDraft}
                  onChange={(e) => {
                    setNameDraft(e.target.value)
                    if (nameError && e.target.value.trim()) setNameError(null)
                  }}
                  placeholder="e.g. Triage incoming bugs"
                  data-testid="bot-workflow-name-input"
                />
                {nameError && (
                  <span className="og-workflows__field-error" role="alert" data-testid="bot-workflow-name-error">
                    {nameError}
                  </span>
                )}
              </label>

              <label className="og-workflows__field">
                <span className="og-workflows__label">Description *</span>
                <input
                  className={cx('og-workflows__input', descError && 'og-workflows__input--error')}
                  value={descDraft}
                  onChange={(e) => {
                    setDescDraft(e.target.value)
                    if (descError && e.target.value.trim()) setDescError(null)
                  }}
                  placeholder="Describe what this workflow does (shown in UI and bot discovery tools)"
                  data-testid="bot-workflow-desc-input"
                />
                {descError && (
                  <span className="og-workflows__field-error" role="alert" data-testid="bot-workflow-desc-error">
                    {descError}
                  </span>
                )}
              </label>

              <div className="og-workflows__field">
                <div className="og-workflows__bar">
                  <span className="og-workflows__label">JavaScript code (QuickJS-WASI)</span>
                  <Button size="sm" variant="default" onClick={() => setShowDocs((v) => !v)}>
                    {showDocs ? 'Hide API reference' : 'Show ctx & tools API'}
                  </Button>
                </div>
                {showDocs && (
                  <div className="og-workflows__card og-workflows__docs" data-testid="workflow-api-docs">
                    <div>
                      <strong>Runtime globals:</strong> <code>ctx</code>, <code>input</code>. Runs as <strong>{bot.name}</strong>.
                    </div>
                    <div>
                      <strong>Durable primitives:</strong> <code>await ctx.step(name, fn)</code>, <code>await ctx.sleep(ms)</code>, <code>await ctx.askUser(prompt, &#123; choices &#125;)</code>, <code>await ctx.waitFor(event, predicate)</code>, <code>ctx.now()</code>, <code>ctx.random()</code>.
                    </div>
                    <div>
                      <strong>Tool catalog:</strong> <code>await ctx.tools.&lt;name&gt;(args)</code>, <code>await ctx.tools.call(name, args)</code>, <code>ctx.tools.list()</code>, <code>ctx.searchTools(query)</code>.
                    </div>
                  </div>
                )}
                <textarea
                  className="og-workflows__textarea og-workflows__code"
                  value={codeDraft}
                  onChange={(e) => setCodeDraft(e.target.value)}
                  spellCheck={false}
                  data-testid="bot-workflow-code-input"
                />
              </div>

              <div className="og-workflows__bar">
                <div className="og-workflows__bar-group">
                  <Button
                    size="sm"
                    variant="primary"
                    icon={Save}
                    disabled={saving}
                    onClick={() => void handleSave()}
                    data-testid="bot-workflow-save"
                  >
                    {saving ? 'Saving…' : isCreating ? 'Create workflow' : 'Save revision'}
                  </Button>
                  <Button
                    size="sm"
                    variant="default"
                    onClick={() => {
                      setMode('list')
                      setActiveWorkflowId(null)
                    }}
                  >
                    Cancel
                  </Button>
                </div>
                {!isCreating && activeWorkflow && (
                  <Button
                    size="sm"
                    variant="danger"
                    icon={Trash2}
                    onClick={() => void handleDelete(activeWorkflow)}
                    data-testid="bot-workflow-editor-delete"
                  >
                    Delete
                  </Button>
                )}
              </div>
            </>
          )}

          {activeTab === 'permissions' && (
            <WorkflowPermissionsPanel
              permsDraft={permsDraft}
              tools={tools}
              isReadOnly={false}
              saving={saving}
              onChangePerms={setPermsDraft}
              onSave={() => void handleSave()}
            />
          )}

          {activeTab === 'actions' && activeWorkflow && (
            <WorkflowActionsPanel
              workflow={activeWorkflow}
              actions={activeWorkflowActions}
              tools={tools}
              compact
            />
          )}

          {activeTab === 'runs' && activeWorkflow && (
            <WorkflowRunsPanel
              workflow={activeWorkflow}
              runs={activeWorkflowRuns}
              selectedRunId={selectedRunId}
              selectedRunDetail={selectedRunDetail}
              compact
            />
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="og-bots__workflows-view" data-testid="bot-workflows-view">
      <div className="og-bots__routines-header">
        <button
          type="button"
          className="og-bots__routines-back"
          onClick={onBack}
          data-testid="bot-workflows-back"
        >
          <ArrowLeft className="og-bots__routine-inline-icon" aria-hidden />
          <span>Back to chat</span>
        </button>
        <div className="og-bots__routines-title-group">
          <Workflow className="og-bots__routine-inline-icon" aria-hidden />
          <span className="og-bots__routines-title">Workflows</span>
          <span className="og-bots__routines-count" data-testid="bot-workflows-count">
            {ownedWorkflows.length}
          </span>
        </div>
        <Button
          size="sm"
          variant="primary"
          icon={Plus}
          onClick={openCreate}
          data-testid="bot-workflow-new"
        >
          New workflow
        </Button>
      </div>

      <div className="og-bots__routines-body">
        {loadError && ownedWorkflows.length > 0 && (
          <Banner tone="danger">
            <div className="og-workflows__bar">
              <span>{loadError}</span>
              <Button size="sm" onClick={() => void useWorkflows.getState().refresh()} data-testid="bot-workflows-retry">
                Retry
              </Button>
            </div>
          </Banner>
        )}
        {loadError && ownedWorkflows.length === 0 ? (
          <div className="og-bots__routines-empty og-bots__routines-empty--error" data-testid="bot-workflows-error">
            <AlertTriangle className="og-bots__routine-inline-icon" aria-hidden />
            <span>{loadError}</span>
            <button
              type="button"
              className="og-bots__routine-action-btn"
              data-testid="bot-workflows-retry"
              onClick={() => void useWorkflows.getState().refresh()}
            >
              Retry
            </button>
          </div>
        ) : (!loaded || loading) && ownedWorkflows.length === 0 ? (
          <div className="og-bots__routines-empty" data-testid="bot-workflows-loading">
            <LoaderCircle className="og-bots__routine-inline-icon og-chat__spin" aria-hidden />
            <span>Loading workflows…</span>
          </div>
        ) : ownedWorkflows.length === 0 ? (
          <div className="og-bots__routines-empty" data-testid="bot-workflows-empty">
            <span>No workflows owned by {bot.name} yet. Create one here or ask {bot.name} in chat to author one.</span>
            <Button size="sm" variant="primary" icon={Plus} onClick={openCreate}>
              New workflow
            </Button>
          </div>
        ) : (
          <ul className="og-bots__routines-list" data-testid="bot-workflows-list">
            {ownedWorkflows.map((wf) => {
              const lastRun = lastRunByWorkflowId.get(wf.id) ?? null
              const mutating = mutatingToolsGrantedByPermissions(wf.permissions, tools)
              return (
                <li
                  key={wf.id}
                  className="og-bots__workflow-item"
                  data-testid="bot-workflow-row"
                  data-workflow-id={wf.id}
                  data-workflow-name={wf.name}
                >
                  <div className="og-bots__routine-row-head">
                    <div className="og-bots__routine-title-block">
                      <span className="og-bots__routine-name" data-testid="bot-workflow-name">
                        {wf.name}
                      </span>
                      <span
                        className={cx(
                          'og-workflows__badge',
                          wf.enabled ? 'og-workflows__badge--succeeded' : 'og-workflows__badge--waiting',
                        )}
                        data-testid="bot-workflow-state"
                      >
                        {wf.enabled ? 'Enabled' : 'Draft'}
                      </span>
                      <span className={cx('og-workflows__badge', `og-workflows__badge--${wf.authorKind}`)}>
                        {wf.authorKind}
                      </span>
                      <span className="og-workflows__badge mono">rev {wf.currentRevision}</span>
                    </div>

                    <button
                      type="button"
                      role="switch"
                      aria-checked={wf.enabled}
                      aria-label={`Enable workflow ${wf.name}`}
                      className={cx('og-bots__routine-switch', wf.enabled && 'og-bots__routine-switch--on')}
                      onClick={() => void toggleWorkflowEnabledWithConfirm(wf, tools)}
                      data-testid="bot-workflow-toggle"
                      title={wf.enabled ? 'Disable workflow' : 'Enable workflow'}
                    >
                      <span className="og-bots__routine-switch-thumb" aria-hidden />
                    </button>
                  </div>

                  {wf.description && (
                    <div className="og-bots__workflow-desc" data-testid="bot-workflow-description">
                      {wf.description}
                    </div>
                  )}

                  <div className="og-bots__workflow-meta">
                    <span data-testid="bot-workflow-owner">
                      <strong>Owner:</strong> {wf.ownerBotName ?? bot.name}
                    </span>
                    <span data-testid="bot-workflow-updated">
                      <strong>Updated:</strong> {relativeTime(wf.updatedAt)}
                    </span>
                  </div>

                  <div className="og-bots__workflow-meta">
                    <span data-testid="bot-workflow-permissions">
                      <strong>Permissions:</strong>{' '}
                      {wf.permissions.length > 0 ? wf.permissions.join(', ') : 'none'}
                      {mutating.length > 0 && (
                        <span className="og-workflows__badge og-workflows__badge--mutating og-bots__workflow-mut-badge">
                          mutating
                        </span>
                      )}
                    </span>
                  </div>

                  <div className="og-bots__workflow-meta" data-testid="bot-workflow-last-run">
                    <strong>Last run:</strong>{' '}
                    {lastRun ? (
                      <>
                        <span className={cx('og-workflows__badge', `og-workflows__badge--${lastRun.status}`)}>
                          {workflowRunStatusLabel(lastRun.status)}
                        </span>{' '}
                        <span>{relativeTime(lastRun.createdAt)}</span>
                      </>
                    ) : (
                      <span>Never</span>
                    )}
                  </div>

                  <div className="og-bots__routine-actions">
                    <button
                      type="button"
                      className="og-bots__routine-action-btn"
                      onClick={() => openWorkflowDetail(wf, 'code')}
                      data-testid="bot-workflow-edit"
                    >
                      <Pencil className="og-bots__routine-inline-icon" aria-hidden />
                      <span>Edit</span>
                    </button>
                    <button
                      type="button"
                      className="og-bots__routine-action-btn"
                      onClick={() => openWorkflowDetail(wf, 'runs')}
                      data-testid="bot-workflow-run-open"
                    >
                      <Play className="og-bots__routine-inline-icon" aria-hidden />
                      <span>Test / Run</span>
                    </button>
                    <button
                      type="button"
                      className="og-bots__routine-action-btn og-bots__routine-action-btn--danger"
                      onClick={() => void handleDelete(wf)}
                      data-testid="bot-workflow-delete"
                    >
                      <Trash2 className="og-bots__routine-inline-icon" aria-hidden />
                      <span>Delete</span>
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}
