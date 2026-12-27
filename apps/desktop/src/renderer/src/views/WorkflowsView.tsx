/**
 * Durable code-mode Workflows admin view:
 * - Workflow list with owner filter, owner/author badges, descriptions, revisions, and enabled toggles
 * - JS code editor with ctx/tool API reference, owner assignment/clearing, and run-as locking
 * - Permissions editor with mutating-tool transparency
 * - Custom UI action / placement bindings editor (v1: issue.context-menu)
 * - Manual run with JSON input + live run history & step/tool timeline
 * - Run controls: Pause, Resume, Cancel, Retry, Rerun, and inline askUser answers
 */
import { useEffect, useMemo, useState } from 'react'
import {
  Plus,
  RefreshCw,
  Save,
  Trash2,
  Workflow,
} from 'lucide-react'
import {
  WORKFLOW_DEFAULT_PERMISSIONS,
  type WorkflowRecord,
} from '@shared/workflows'
import { errorMessage } from '@renderer/api/client'
import { useBots } from '@renderer/state/botStore'
import { useWorkflows } from '@renderer/state/workflowsStore'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { Banner, EmptyState } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import {
  deleteWorkflowWithConfirm,
  STARTER_WORKFLOW_CODE,
  toggleWorkflowEnabledWithConfirm,
  WorkflowActionsPanel,
  workflowOwnerDisplayLabel,
  WorkflowPermissionsPanel,
  WorkflowRunsPanel,
} from '@renderer/components/workflows/WorkflowPrimitives'
import '../styles/workflows.css'

type WorkflowEditorTab = 'code' | 'permissions' | 'actions' | 'runs'
type OwnerFilterValue = 'all' | 'system' | 'workspace' | `bot:${string}`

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

  const [ownerFilter, setOwnerFilter] = useState<OwnerFilterValue>('all')
  const [activeTab, setActiveTab] = useState<WorkflowEditorTab>('code')
  const [creating, setCreating] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [descDraft, setDescDraft] = useState('')
  const [codeDraft, setCodeDraft] = useState('')
  const [permsDraft, setPermsDraft] = useState<string[]>([...WORKFLOW_DEFAULT_PERMISSIONS])
  const [ownerBotDraft, setOwnerBotDraft] = useState<string>('')
  const [runAsBotDraft, setRunAsBotDraft] = useState<string>('')
  const [showDocs, setShowDocs] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  useEffect(() => {
    void useWorkflows.getState().refresh()
    void useBots.getState().hydrate()
  }, [])

  const filteredWorkflows = useMemo(() => {
    if (ownerFilter === 'all') return workflows
    if (ownerFilter === 'system') return workflows.filter((w) => w.authorKind === 'system')
    if (ownerFilter === 'workspace') return workflows.filter((w) => w.authorKind !== 'system' && !w.ownerBotId)
    if (ownerFilter.startsWith('bot:')) {
      const targetBotId = ownerFilter.slice(4)
      return workflows.filter((w) => w.ownerBotId === targetBotId)
    }
    return workflows
  }, [workflows, ownerFilter])

  const extraOwnerOptions = useMemo(() => {
    const known = new Set(bots.map((b) => b.id))
    const extras: Array<{ id: string; label: string }> = []
    for (const wf of workflows) {
      if (wf.ownerBotId && !known.has(wf.ownerBotId)) {
        known.add(wf.ownerBotId)
        extras.push({ id: wf.ownerBotId, label: wf.ownerBotName ?? 'Deleted bot' })
      }
    }
    return extras
  }, [bots, workflows])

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
      setOwnerBotDraft(selectedWorkflow.ownerBotId ?? '')
      setRunAsBotDraft(selectedWorkflow.ownerBotId ?? selectedWorkflow.runAsBotId ?? '')
      setSaveError(null)
    }
  }, [creating, selectedWorkflow?.id, selectedWorkflow?.currentRevision, selectedWorkflow?.updatedAt, selectedWorkflow?.ownerBotId])

  const workflowRuns = useMemo(
    () => (selectedWorkflow ? runs.filter((r) => r.workflowId === selectedWorkflow.id) : runs),
    [runs, selectedWorkflow],
  )

  const workflowActions = useMemo(
    () => (selectedWorkflow ? actions.filter((a) => a.workflowId === selectedWorkflow.id) : actions),
    [actions, selectedWorkflow],
  )

  const isReadOnlySystem = selectedWorkflow?.authorKind === 'system'
  const isOwnedDraft = Boolean(ownerBotDraft)

  const selectExistingWorkflow = (wf: WorkflowRecord) => {
    setCreating(false)
    setNameDraft(wf.name)
    setDescDraft(wf.description)
    setCodeDraft(wf.code)
    setPermsDraft([...wf.permissions])
    setOwnerBotDraft(wf.ownerBotId ?? '')
    setRunAsBotDraft(wf.ownerBotId ?? wf.runAsBotId ?? '')
    setSaveError(null)
    useWorkflows.getState().selectWorkflow(wf.id)
  }

  const startCreateNew = () => {
    const preselectedOwner = ownerFilter.startsWith('bot:') ? ownerFilter.slice(4) : ''
    setCreating(true)
    setNameDraft('')
    setDescDraft('')
    setCodeDraft(STARTER_WORKFLOW_CODE)
    setPermsDraft([...WORKFLOW_DEFAULT_PERMISSIONS])
    setOwnerBotDraft(preselectedOwner)
    setRunAsBotDraft(preselectedOwner)
    setSaveError(null)
    setActiveTab('code')
  }

  const handleOwnerChange = (nextOwner: string) => {
    setOwnerBotDraft(nextOwner)
    if (nextOwner) {
      setRunAsBotDraft(nextOwner)
    } else if (ownerBotDraft && runAsBotDraft === ownerBotDraft) {
      setRunAsBotDraft('')
    }
  }

  const handleSave = async () => {
    setSaveError(null)
    const trimmedName = nameDraft.trim()
    const trimmedDesc = descDraft.trim()
    if (!trimmedName) {
      setSaveError('Workflow name must be a non-empty string.')
      return
    }
    if (ownerBotDraft && !trimmedDesc) {
      setSaveError('Bot-owned workflows require a non-empty description.')
      return
    }
    if (!codeDraft.trim()) {
      setSaveError('Workflow code cannot be empty.')
      return
    }
    setSaving(true)
    try {
      const effectiveOwner = ownerBotDraft || null
      const effectiveRunAs = effectiveOwner ?? (runAsBotDraft || null)
      if (creating) {
        const created = await useWorkflows.getState().createWorkflow({
          name: trimmedName,
          description: trimmedDesc,
          code: codeDraft,
          permissions: permsDraft,
          ownerBotId: effectiveOwner,
          runAsBotId: effectiveRunAs,
          enabled: true,
        })
        setCreating(false)
        useWorkflows.getState().selectWorkflow(created.id)
        toast('success', `Created workflow "${created.name}"`)
      } else if (selectedWorkflow) {
        const updated = await useWorkflows.getState().updateWorkflow(selectedWorkflow.id, {
          name: trimmedName,
          description: trimmedDesc,
          code: codeDraft,
          permissions: permsDraft,
          ownerBotId: effectiveOwner,
          runAsBotId: effectiveRunAs,
        })
        toast('success', `Saved "${updated.name}" (rev ${updated.currentRevision})`)
      }
    } catch (err) {
      setSaveError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const handleDeleteWorkflow = async () => {
    if (!selectedWorkflow || selectedWorkflow.authorKind === 'system') return
    await deleteWorkflowWithConfirm(selectedWorkflow)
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
          <div className="og-workflows__filter-bar">
            <select
              className="og-workflows__select og-workflows__filter-select"
              aria-label="Filter workflows by owner"
              value={ownerFilter}
              onChange={(e) => setOwnerFilter(e.target.value as OwnerFilterValue)}
              data-testid="workflows-owner-filter"
            >
              <option value="all">All owners ({workflows.length})</option>
              <option value="system">System</option>
              <option value="workspace">Workspace (unowned)</option>
              {bots.map((bot) => (
                <option key={bot.id} value={`bot:${bot.id}`}>
                  Bot: {bot.name}
                </option>
              ))}
              {extraOwnerOptions.map((extra) => (
                <option key={extra.id} value={`bot:${extra.id}`}>
                  Bot: {extra.label}
                </option>
              ))}
            </select>
          </div>

          {filteredWorkflows.length === 0 ? (
            <EmptyState title="No matching workflows">
              {workflows.length === 0
                ? 'Create a durable JavaScript workflow to automate tasks.'
                : 'No workflows match the selected owner filter.'}
            </EmptyState>
          ) : (
            filteredWorkflows.map((wf) => {
              const ownerLabel = workflowOwnerDisplayLabel(wf, bots)
              return (
                <div
                  key={wf.id}
                  role="button"
                  tabIndex={0}
                  className={cx('og-workflows__list-item', !creating && selectedWorkflow?.id === wf.id && 'og-workflows__list-item--active')}
                  onClick={() => selectExistingWorkflow(wf)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      selectExistingWorkflow(wf)
                    }
                  }}
                  data-testid={`workflow-item-${wf.id}`}
                  data-workflow-name={wf.name}
                  data-owner-bot-id={wf.ownerBotId ?? ''}
                >
                  <div className="og-workflows__list-meta">
                    <span className="og-workflows__list-name">{wf.name}</span>
                    {wf.description && (
                      <span className="og-workflows__list-desc">{wf.description}</span>
                    )}
                    <div className="og-workflows__list-tags">
                      <span
                        className={cx(
                          'og-workflows__badge',
                          wf.authorKind === 'system'
                            ? 'og-workflows__badge--system'
                            : wf.ownerBotId
                              ? 'og-workflows__badge--owner'
                              : undefined,
                        )}
                        data-testid="workflow-list-owner-badge"
                      >
                        {wf.ownerBotId ? `Owner: ${ownerLabel}` : ownerLabel}
                      </span>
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
                      onChange={() => void toggleWorkflowEnabledWithConfirm(wf, tools)}
                    />
                  )}
                </div>
              )
            })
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

                    <div className="og-workflows__field-row">
                      <label className="og-workflows__field">
                        <span className="og-workflows__label">Owner</span>
                        <select
                          className="og-workflows__select"
                          value={ownerBotDraft}
                          onChange={(e) => handleOwnerChange(e.target.value)}
                          disabled={isReadOnlySystem}
                          data-testid="workflow-owner-select"
                        >
                          <option value="">Workspace (no owner)</option>
                          {bots.map((bot) => (
                            <option key={bot.id} value={bot.id}>
                              {bot.name}
                            </option>
                          ))}
                          {ownerBotDraft && !bots.some((b) => b.id === ownerBotDraft) && (
                            <option value={ownerBotDraft}>
                              {selectedWorkflow?.ownerBotName ?? 'Deleted bot'}
                            </option>
                          )}
                        </select>
                      </label>

                      <label className="og-workflows__field">
                        <span className="og-workflows__label">
                          {isOwnedDraft
                            ? 'Run as bot (locked to owner)'
                            : 'Run as bot (optional, for bot-scoped tools)'}
                        </span>
                        <select
                          className="og-workflows__select"
                          value={isOwnedDraft ? ownerBotDraft : runAsBotDraft}
                          onChange={(e) => setRunAsBotDraft(e.target.value)}
                          disabled={isReadOnlySystem || isOwnedDraft}
                          data-testid="workflow-run-as-bot"
                        >
                          <option value="">None (workspace tools only)</option>
                          {bots.map((bot) => (
                            <option key={bot.id} value={bot.id}>
                              {bot.name}
                            </option>
                          ))}
                          {isOwnedDraft && !bots.some((b) => b.id === ownerBotDraft) && (
                            <option value={ownerBotDraft}>
                              {selectedWorkflow?.ownerBotName ?? 'Deleted bot'}
                            </option>
                          )}
                        </select>
                      </label>
                    </div>

                    <label className="og-workflows__field">
                      <span className="og-workflows__label">
                        {isOwnedDraft ? 'Description (required for bot-owned workflows)' : 'Description'}
                      </span>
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
                  <WorkflowPermissionsPanel
                    permsDraft={permsDraft}
                    tools={tools}
                    isReadOnly={isReadOnlySystem}
                    saving={saving}
                    onChangePerms={setPermsDraft}
                    onSave={() => void handleSave()}
                  />
                )}

                {activeTab === 'actions' && selectedWorkflow && (
                  <WorkflowActionsPanel
                    workflow={selectedWorkflow}
                    actions={workflowActions}
                    tools={tools}
                  />
                )}

                {activeTab === 'runs' && selectedWorkflow && (
                  <WorkflowRunsPanel
                    workflow={selectedWorkflow}
                    runs={workflowRuns}
                    selectedRunId={selectedRunId}
                    selectedRunDetail={selectedRunDetail}
                  />
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  )
}
