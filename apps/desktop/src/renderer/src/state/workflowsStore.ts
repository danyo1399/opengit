/**
 * Renderer Zustand store for code-mode durable workflows, custom UI actions,
 * live run updates, and workflow host UI actions (e.g. opening the prefilled
 * agent session dialog or showing non-blocking toasts).
 */
import { create } from 'zustand'
import type { StoreApi } from 'zustand'
import {
  buildWorkflowIssueInput,
  defaultSystemAssignAction,
  SYSTEM_ASSIGN_ACTION_ID,
  type CreateWorkflowActionInput,
  type CreateWorkflowInput,
  type UpdateWorkflowActionInput,
  type UpdateWorkflowInput,
  type WorkflowActionRecord,
  type WorkflowHostActionEvent,
  type WorkflowRecord,
  type WorkflowRunDetail,
  type WorkflowRunRecord,
  type WorkflowsChangedPayload,
  type WorkflowToolDescriptor,
} from '@shared/workflows'
import type { IssueProviderKind } from '@shared/issueTriage'
import type { Issue, IssueDetails } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { forgeInfoOf } from '@renderer/state/forge'
import type { RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { samePath } from '@renderer/util/paths'
import { startAgentSession } from '@renderer/state/actions/agents'

export interface WorkflowsState {
  workflows: WorkflowRecord[]
  actions: WorkflowActionRecord[]
  runs: WorkflowRunRecord[]
  tools: WorkflowToolDescriptor[]
  selectedWorkflowId: string | null
  selectedRunId: string | null
  selectedRunDetail: WorkflowRunDetail | null
  loaded: boolean
  loading: boolean
  error: string | null
  hydrate: () => Promise<void>
  refresh: () => Promise<void>
  refreshActions: () => Promise<void>
  refreshRuns: (workflowId?: string) => Promise<void>
  selectWorkflow: (id: string | null) => void
  selectRun: (runId: string | null) => Promise<void>
  receiveChanged: (payload: WorkflowsChangedPayload) => void
  handleHostAction: (event: WorkflowHostActionEvent) => Promise<void>
  createWorkflow: (input: CreateWorkflowInput) => Promise<WorkflowRecord>
  updateWorkflow: (id: string, patch: UpdateWorkflowInput) => Promise<WorkflowRecord>
  deleteWorkflow: (id: string) => Promise<boolean>
  createAction: (input: CreateWorkflowActionInput) => Promise<WorkflowActionRecord>
  updateAction: (id: string, patch: UpdateWorkflowActionInput) => Promise<WorkflowActionRecord>
  deleteAction: (id: string) => Promise<boolean>
  runWorkflow: (workflowId: string, input?: unknown) => Promise<WorkflowRunRecord>
  pauseRun: (runId: string) => Promise<void>
  resumeRun: (runId: string) => Promise<void>
  cancelRun: (runId: string) => Promise<void>
  retryRun: (runId: string) => Promise<WorkflowRunRecord>
  rerun: (runId: string) => Promise<WorkflowRunRecord>
  answerWait: (runId: string, answer: unknown) => Promise<void>
}

export const useWorkflows = create<WorkflowsState>()((set, get) => ({
  workflows: [],
  // Seeded with the shipped default system action so synchronous menu builders stay deterministic before IPC hydrates.
  actions: [defaultSystemAssignAction()],
  runs: [],
  tools: [],
  selectedWorkflowId: null,
  selectedRunId: null,
  selectedRunDetail: null,
  loaded: false,
  loading: false,
  error: null,

  hydrate: async () => {
    if (get().loaded || get().loading) return
    await get().refresh()
  },

  refresh: async () => {
    if (!api.workflows || typeof api.workflows.list !== 'function') {
      set({ loaded: true, loading: false })
      return
    }
    set({ loading: true, error: null })
    try {
      const [workflows, actions, runs, tools] = await Promise.all([
        api.workflows.list(),
        api.workflows.listActions(),
        api.workflows.listRuns({ limit: 100 }),
        api.workflows.listTools(),
      ])
      const currentSelected = get().selectedWorkflowId
      const selectedWorkflowId =
        currentSelected && workflows.some((w) => w.id === currentSelected)
          ? currentSelected
          : (workflows[0]?.id ?? null)
      set({
        workflows,
        actions,
        runs,
        tools,
        selectedWorkflowId,
        loaded: true,
        loading: false,
        error: null,
      })
      const activeRunId = get().selectedRunId
      if (activeRunId) {
        const detail = await api.workflows.getRun(activeRunId).catch(() => null)
        if (get().selectedRunId === activeRunId) {
          set({ selectedRunDetail: detail })
        }
      }
    } catch (error) {
      set({ loaded: true, loading: false, error: errorMessage(error) })
    }
  },

  refreshActions: async () => {
    if (!api.workflows || typeof api.workflows.listActions !== 'function') return
    try {
      const actions = await api.workflows.listActions()
      set({ actions })
    } catch {
      // Ignore transient refresh errors.
    }
  },

  refreshRuns: async (workflowId?: string) => {
    if (!api.workflows || typeof api.workflows.listRuns !== 'function') return
    try {
      const runs = await api.workflows.listRuns({ ...(workflowId ? { workflowId } : {}), limit: 100 })
      set({ runs })
      const activeRunId = get().selectedRunId
      if (activeRunId) {
        const detail = await api.workflows.getRun(activeRunId).catch(() => null)
        if (get().selectedRunId === activeRunId) {
          set({ selectedRunDetail: detail })
        }
      }
    } catch {
      // Ignore transient refresh errors.
    }
  },

  selectWorkflow: (id) => {
    set({ selectedWorkflowId: id })
  },

  selectRun: async (runId) => {
    set({ selectedRunId: runId })
    if (!runId || !api.workflows || typeof api.workflows.getRun !== 'function') {
      set({ selectedRunDetail: null })
      return
    }
    try {
      const detail = await api.workflows.getRun(runId)
      if (get().selectedRunId === runId) {
        set({ selectedRunDetail: detail })
      }
    } catch {
      // Ignore.
    }
  },

  receiveChanged: (payload) => {
    if (payload.kind === 'actions') {
      void get().refreshActions()
      return
    }
    if (payload.kind === 'workflows') {
      void get().refresh()
      return
    }
    if (payload.kind === 'run') {
      void get().refreshRuns()
    }
  },

  handleHostAction: async (event) => {
    if (event.kind === 'toast') {
      toast(event.level, event.message, event.detail)
      return
    }
    if (event.kind === 'open-agent-session-dialog') {
      const appState = useApp.getState()
      let store: StoreApi<RepoState> | undefined
      if (event.repoPath) {
        store = Object.values(appState.repoStores).find((s) => samePath(s.getState().path, event.repoPath!))
        if (!store) {
          const tab = await appState.openRepo(event.repoPath)
          if (tab?.kind === 'repo') {
            store = useApp.getState().repoStores[tab.repoPath]
          }
        }
      }
      if (!store) {
        const activeTab = appState.tabs.find((t) => t.id === appState.activeTabId)
        if (activeTab?.kind === 'repo') {
          store = appState.repoStores[activeTab.repoPath]
        } else {
          store = Object.values(appState.repoStores)[0]
        }
      }
      if (!store) {
        toast('warning', 'Open a repository tab before starting an agent session.')
        return
      }
      if (!store.getState().loaded) {
        await store.getState().init()
      }
      await startAgentSession(store, event.options)
    }
  },

  createWorkflow: async (input) => {
    const created = await api.workflows.create(input)
    await get().refresh()
    set({ selectedWorkflowId: created.id })
    return created
  },

  updateWorkflow: async (id, patch) => {
    const updated = await api.workflows.update(id, patch)
    await get().refresh()
    return updated
  },

  deleteWorkflow: async (id) => {
    const ok = await api.workflows.delete(id)
    await get().refresh()
    return ok
  },

  createAction: async (input) => {
    const created = await api.workflows.createAction(input)
    await get().refreshActions()
    return created
  },

  updateAction: async (id, patch) => {
    const updated = await api.workflows.updateAction(id, patch)
    await get().refreshActions()
    return updated
  },

  deleteAction: async (id) => {
    const ok = await api.workflows.deleteAction(id)
    await get().refreshActions()
    return ok
  },

  runWorkflow: async (workflowId, input) => {
    const run = await api.workflows.run(workflowId, input ?? {})
    await get().refreshRuns()
    await get().selectRun(run.id)
    return run
  },

  pauseRun: async (runId) => {
    await api.workflows.pauseRun(runId)
    await get().refreshRuns()
  },

  resumeRun: async (runId) => {
    await api.workflows.resumeRun(runId)
    await get().refreshRuns()
  },

  cancelRun: async (runId) => {
    await api.workflows.cancelRun(runId)
    await get().refreshRuns()
  },

  retryRun: async (runId) => {
    const retried = await api.workflows.retryRun(runId)
    await get().refreshRuns()
    await get().selectRun(retried.id)
    return retried
  },

  rerun: async (runId) => {
    const next = await api.workflows.rerun(runId)
    await get().refreshRuns()
    await get().selectRun(next.id)
    return next
  },

  answerWait: async (runId, answer) => {
    await api.workflows.answerWait(runId, answer)
    await get().refreshRuns()
  },
}))

/** Return enabled `issue.context-menu` actions sorted by `order ASC, createdAt ASC`. */
export function getEnabledIssueWorkflowActions(actions: readonly WorkflowActionRecord[] = useWorkflows.getState().actions): WorkflowActionRecord[] {
  return actions
    .filter((a) => a.placement === 'issue.context-menu' && a.enabled)
    .slice()
    .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt)
}

/** Return the enabled system "Assign to agent…" action if enabled, or null. */
export function getSystemAssignWorkflowAction(actions: readonly WorkflowActionRecord[] = useWorkflows.getState().actions): WorkflowActionRecord | null {
  return actions.find((a) => a.id === SYSTEM_ASSIGN_ACTION_ID && a.enabled) ?? null
}

/** Return enabled non-system custom `issue.context-menu` actions sorted by order. */
export function getCustomIssueWorkflowActions(actions: readonly WorkflowActionRecord[] = useWorkflows.getState().actions): WorkflowActionRecord[] {
  return getEnabledIssueWorkflowActions(actions).filter((a) => a.id !== SYSTEM_ASSIGN_ACTION_ID)
}

export interface InvokeIssueWorkflowActionOptions {
  issue: Issue
  provider: IssueProviderKind
  repoSlug?: string
  details?: IssueDetails
}

/** Invoke a workflow action bound to `issue.context-menu` with canonical issue context input. */
export async function invokeIssueWorkflowAction(
  actionId: string,
  store: StoreApi<RepoState>,
  options: InvokeIssueWorkflowActionOptions,
): Promise<WorkflowRunRecord | null> {
  const repoPath = store.getState().path
  let repoSlug = options.repoSlug?.trim() || undefined
  if (!repoSlug && (options.provider === 'github' || options.provider === 'gitlab' || options.provider === 'azure')) {
    const info = await forgeInfoOf(repoPath).catch(() => null)
    repoSlug = info?.slug || undefined
  }
  const input = buildWorkflowIssueInput({
    repoPath,
    repoSlug,
    provider: options.provider,
    issue: options.issue,
    details: options.details,
  })
  try {
    return await api.workflows.invokeAction(actionId, input)
  } catch (error) {
    toast('error', 'Workflow action failed to start', errorMessage(error))
    return null
  }
}
