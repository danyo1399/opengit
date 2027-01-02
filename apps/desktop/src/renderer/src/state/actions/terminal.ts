/**
 * The built-in terminal panel: shells in the repository, shown under the commit graph.
 */
import type { StoreApi } from 'zustand'
import { cleanSessionTitle, findAgentById, findAgentByName } from '@shared/agents'
import type { AgentHooks, AgentStatus, CliAgentStartupState } from '@shared/agentStatus'
import type { TerminalAgentLaunchOptions } from '@shared/api'
import {
  classifyAgentTerminalCategory,
  firstNonEmptyLine,
  shouldNotifyAgentExit,
  shouldNotifyAgentStatus,
} from '@shared/notifications'
import type { CliAgentLaunchEvent } from '@shared/cliAgents'
import { api, errorMessage } from '@renderer/api/client'
import { syncSavedAgentSessions, useApp } from '@renderer/state/appStore'
import { clearTerminalInteraction, repoContextLabel, useNotifications } from '@renderer/state/notificationsStore'
import { activeWorktreeTerminal, isWorktreeTerminal, worktreeTerminals, type RepoState, type TerminalTab } from '@renderer/state/repoStore'
import { showLeftAgentsPanel, toast } from '@renderer/state/uiStore'
import { lastSegment, samePath } from '@renderer/util/paths'
import { bufferTerminalOutput, releaseTerminal } from '@renderer/components/terminal/keptTerminals'

/** Repositories whose view has gone: a shell that finishes starting for one is ended at once. */
const gone = new WeakSet<StoreApi<RepoState>>()

/** Terminals for which automatic naming from the first prompt has already run or been suppressed by a manual rename. */
const autoNameAttempted = new Set<string>()
/** Per-terminal revision counter incremented on manual rename so an in-flight auto-name cannot overwrite a manual edit. */
const renameRevision = new Map<string, number>()

/** `zsh`, and `zsh 2` once there is more than one. */
const title = (shell: string, count: number): string => (count === 1 ? shell : `${shell} ${count}`)

/** Display title for a plain shell tab: `zsh` at the worktree root, or `zsh · <folder>` in a subdirectory. */
function plainTerminalTitle(shell: string, localTabs: readonly TerminalTab[], repoPath: string, cwd?: string): string {
  if (!cwd || samePath(cwd, repoPath)) return title(shell, localTabs.length + 1)
  const folder = lastSegment(cwd)
  if (!folder) return title(shell, localTabs.length + 1)
  const base = `${shell} · ${folder}`
  const sameFolderCount = localTabs.filter((tab) => !tab.agent && tab.cwd !== undefined && samePath(tab.cwd, cwd)).length
  return sameFolderCount === 0 ? base : `${base} ${sameFolderCount + 1}`
}

/** Display title for an agent terminal tab. */
export function agentTerminalTitle(agent: { name: string; task: string; sessionName?: string }, cwd?: string): string {
  return [agent.name, agent.sessionName || agent.task || (cwd ? cwd.split(/[\\/]/).at(-1) : '')].filter(Boolean).join(' · ')
}

/** Show the panel, or hide it when it is showing. */
export async function toggleTerminal(store: StoreApi<RepoState>): Promise<void> {
  const state = store.getState()
  if (state.terminalOpen && worktreeTerminals(state).length > 0) hideTerminal(store)
  else await openTerminal(store)
}

/** Show the panel and its terminal, starting a shell when there is none for the current worktree. */
export async function openTerminal(store: StoreApi<RepoState>): Promise<void> {
  const state = store.getState()
  const local = worktreeTerminals(state)
  if (local.length === 0) {
    store.setState({ terminalOpen: true })
    await addTerminal(store)
    return
  }
  store.setState({ terminalOpen: true, activeTerminal: activeWorktreeTerminal(state) })
}

/** Hide the panel. Its shells go on running, and are there when it is shown again. */
export function hideTerminal(store: StoreApi<RepoState>): void {
  store.setState({ terminalOpen: false })
}

/** Maximize the terminal panel to fill the centre pane, or restore its previous height. */
export function toggleTerminalMaximized(store: StoreApi<RepoState>): void {
  store.setState((state) => ({ terminalMaximized: !state.terminalMaximized }))
}

/**
 * Start another shell and show it: in the repository, or in `cwd`, as an agent's worktree is.
 * `agent` names a coding agent it was started for.
 */
export async function addTerminal(
  store: StoreApi<RepoState>,
  agent?: {
    id?: string
    name: string
    task: string
    sessionName?: string
    hooks?: AgentHooks
    sessionId?: string
    status?: AgentStatus
    launch?: TerminalAgentLaunchOptions
  },
  cwd?: string,
): Promise<string | null> {
  const initialState = store.getState()
  const effectiveCwd = cwd ?? initialState.path
  const repoPath = initialState.info?.mainWorktreePath ?? initialState.path
  const matchedWorktree = (initialState.worktrees ?? []).find((wt) => samePath(wt.path, effectiveCwd))
  const worktreePath =
    matchedWorktree && !matchedWorktree.isMain
      ? matchedWorktree.path
      : initialState.info?.isLinkedWorktree
        ? initialState.path
        : null
  const head = initialState.status?.head
  const headBranch =
    head && (head.type === 'branch' || head.type === 'unborn')
      ? head.name
      : null
  const branch = matchedWorktree?.branch ?? (samePath(effectiveCwd, initialState.path) ? headBranch : null)
  const openAgentOptions = agent
    ? {
        ...(agent.hooks ? { hooks: agent.hooks } : {}),
        harnessId: agent.id ?? 'custom',
        repoPath,
        worktreePath,
        branch,
        task: agent.task || null,
        sessionName: agent.sessionName ?? null,
        harnessSessionId: agent.sessionId ?? null,
        initialStatus: agent.status?.activity === 'ready' ? ('idle' as const) : ('working' as const),
        ...(agent.launch ? { launch: agent.launch } : {}),
      }
    : undefined
  const handle = await api.terminal
    .open(effectiveCwd, { cols: 80, rows: 24 }, openAgentOptions)
    .catch((cause: unknown) => {
      // With no shell to show, the panel would be an empty box.
      if (worktreeTerminals(store.getState()).length === 0) store.setState({ terminalOpen: false, terminalMaximized: false })
      toast('error', 'The terminal could not start', errorMessage(cause))
      return null
    })
  if (!handle) return null
  // The repository's view was closed while the shell was starting.
  if (gone.has(store)) {
    api.terminal.close(handle.id)
    return null
  }
  bufferTerminalOutput(handle.id)
  store.setState((state) => {
    const tabAgent = agent
      ? {
          ...(agent.id ? { id: agent.id } : {}),
          name: agent.name,
          task: agent.task,
          ...(agent.sessionName ? { sessionName: agent.sessionName } : {}),
          ...(agent.sessionId ? { sessionId: agent.sessionId, savedAt: Date.now() } : {}),
          ...(agent.status ? { status: agent.status } : {}),
          ...(handle.cliAgentId ? { cliAgentId: handle.cliAgentId } : {}),
          live: agent.hooks && handle.agentStatus ? { hooks: agent.hooks, settings: handle.agentStatus.settings } : undefined,
        }
      : undefined
    const isLocal = isWorktreeTerminal({ cwd, agent: tabAgent }, state.path, state.worktrees)
    const localTabs = worktreeTerminals(state)
    return {
      terminals: [
        ...state.terminals,
        {
          id: handle.id,
          title: agent ? agentTerminalTitle(agent, cwd) : plainTerminalTitle(handle.shell, localTabs, state.path, cwd),
          exitCode: null,
          ...(cwd ? { cwd } : {}),
          // With what the agent was given to make it tell what it is doing; without it when that could not be made.
          agent: tabAgent,
        },
      ],
      ...(isLocal ? { activeTerminal: handle.id, terminalOpen: true } : {}),
    }
  })
  if (agent?.id && agent.sessionId) syncSavedAgentSessions()
  return handle.id
}

/** End a shell and drop its tab. The previous terminal in this worktree is shown instead. */
export function closeTerminal(store: StoreApi<RepoState>, id: string): void {
  const state = store.getState()
  const closingTab = state.terminals.find((tab) => tab.id === id)
  const cliAgentId = closingTab?.agent?.cliAgentId?.trim() || undefined
  if (cliAgentId && api.cliAgents?.close) {
    void api.cliAgents
      .close(cliAgentId)
      .then((res) => {
        // When the CLI agent already ended (e.g. SessionEnd returned to a shell prompt),
        // closeSession is an idempotent no-op, so also close the underlying shell PTY.
        if (res?.alreadyEnded) api.terminal.close(id)
      })
      .catch(() => {
        api.terminal.close(id)
      })
  } else {
    api.terminal.close(id)
  }
  releaseTerminal(id)
  autoNameAttempted.delete(id)
  renameRevision.delete(id)
  const { terminals, activeTerminal, terminalOpen, terminalMaximized } = state
  const rest = terminals.filter((tab) => tab.id !== id)
  const localBefore = worktreeTerminals(state)
  const localRest = rest.filter((tab) => isWorktreeTerminal(tab, state.path, state.worktrees))
  const localIndex = localBefore.findIndex((tab) => tab.id === id)
  const before = localIndex >= 0 ? localRest[Math.max(0, localIndex - 1)] : undefined
  const nextActive =
    activeTerminal === id
      ? (before?.id ?? localRest[0]?.id ?? null)
      : activeTerminal && localRest.some((tab) => tab.id === activeTerminal)
        ? activeTerminal
        : (localRest[0]?.id ?? null)
  store.setState({
    terminals: rest,
    activeTerminal: nextActive,
    terminalOpen: localRest.length > 0 ? terminalOpen : false,
    terminalMaximized: localRest.length > 0 ? terminalMaximized : false,
  })
  const closingLiveAgent = Boolean(closingTab && closingTab.exitCode === null && closingTab.agent?.status?.activity !== 'ended')
  if (closingLiveAgent) {
    const legacyIdentity =
      closingTab?.agent?.id && closingTab.agent.sessionId
        ? {
            cwd: closingTab.cwd ?? state.path,
            agentId: closingTab.agent.id,
            sessionId: closingTab.agent.sessionId,
          }
        : undefined
    useApp.getState().dismissSavedAgentSessionsForClosedTab?.(id, cliAgentId, legacyIdentity)
  }
  clearTerminalInteraction(id)
  syncSavedAgentSessions()
}

/** Update an agent terminal's session display name (and tab title) and persist it if resumable. */
export function setAgentSessionName(store: StoreApi<RepoState>, id: string, sessionName: string, options: { manual?: boolean } = {}): void {
  const trimmed = sessionName.trim()
  if (options.manual) {
    autoNameAttempted.add(id)
    renameRevision.set(id, (renameRevision.get(id) ?? 0) + 1)
  }
  let persistChanged = false
  let cliAgentIdToUpdate: string | undefined
  store.setState((state) => ({
    terminals: state.terminals.map((tab) => {
      if (tab.id !== id || !tab.agent) return tab
      if ((tab.agent.sessionName ?? '') === trimmed) return tab
      const { sessionName: _prev, ...restAgent } = tab.agent
      const nextAgent = {
        ...restAgent,
        ...(trimmed ? { sessionName: trimmed } : {}),
      }
      if (nextAgent.id && nextAgent.sessionId) persistChanged = true
      if (nextAgent.cliAgentId) cliAgentIdToUpdate = nextAgent.cliAgentId
      return {
        ...tab,
        title: agentTerminalTitle(nextAgent, tab.cwd),
        agent: nextAgent,
      }
    }),
  }))
  if (cliAgentIdToUpdate) {
    void api.cliAgents.updateMetadata(cliAgentIdToUpdate, { sessionName: trimmed || null }).catch(() => undefined)
  }
  if (persistChanged) syncSavedAgentSessions()
}

async function autoNameAgentSession(store: StoreApi<RepoState>, id: string, promptText: string): Promise<void> {
  autoNameAttempted.add(id)
  const revision = renameRevision.get(id) ?? 0
  const meta = await api.ai
    .agentSessionMeta({
      prompt: promptText,
      attachmentNames: [],
      existingBranches: [],
      needBranch: false,
    })
    .catch(() => ({ sessionName: cleanSessionTitle(promptText) }))
  const nextName = meta.sessionName.trim()
  if (!nextName) return
  if ((renameRevision.get(id) ?? 0) !== revision) return
  const current = store.getState().terminals.find((tab) => tab.id === id)
  if (!current?.agent || current.agent.sessionName) return
  setAgentSessionName(store, id, nextName)
}

/**
 * Note what an agent in one of the terminals told of what it is doing, and remember its session id if reported.
 * One the user started in a plain terminal, told by an agent plugin, makes that terminal an agent's from then on,
 * called `agent` where the note said.
 */
export function agentStatusHeard(
  store: StoreApi<RepoState>,
  id: string,
  status?: AgentStatus,
  agent?: string,
  sessionId?: string,
  prompt?: string,
  cliAgentId?: string,
  startupState?: CliAgentStartupState,
  pendingTurn?: boolean,
): void {
  const before = store.getState().terminals.find((tab) => tab.id === id)
  const detected = agent ? findAgentByName(agent) : undefined
  // Defense-in-depth: ignore cross-harness status events for tabs already bound to a known harness.
  if (before?.agent?.id && findAgentById(before.agent.id) && detected && detected.id !== before.agent.id) {
    return
  }
  let persistChanged = false
  store.setState((state) => ({
    terminals: state.terminals.map((tab) => {
      if (tab.id !== id) return tab
      if (tab.agent) {
        const nextId = tab.agent.id ?? detected?.id
        const nextSessionId = sessionId ?? tab.agent.sessionId
        const nextStatus = status ?? tab.agent.status
        const nextCliAgentId = cliAgentId ?? tab.agent.cliAgentId
        const nextStartupState = startupState ?? tab.agent.startupState
        const nextPendingTurn = pendingTurn ?? tab.agent.pendingTurn
        const nextSavedAt = sessionId && sessionId !== tab.agent.sessionId ? Date.now() : tab.agent.savedAt
        if (
          nextId !== tab.agent.id ||
          nextSessionId !== tab.agent.sessionId ||
          nextCliAgentId !== tab.agent.cliAgentId ||
          (nextStatus?.activity === 'ended') !== (tab.agent.status?.activity === 'ended')
        ) {
          persistChanged = true
        }
        return {
          ...tab,
          agent: {
            ...tab.agent,
            ...(nextId ? { id: nextId } : {}),
            ...(nextSessionId ? { sessionId: nextSessionId } : {}),
            ...(nextSavedAt !== undefined ? { savedAt: nextSavedAt } : {}),
            ...(nextCliAgentId ? { cliAgentId: nextCliAgentId } : {}),
            ...(nextStartupState ? { startupState: nextStartupState } : {}),
            ...(nextPendingTurn !== undefined ? { pendingTurn: nextPendingTurn } : {}),
            ...(nextStatus ? { status: nextStatus } : {}),
          },
        }
      }
      // Found to be an agent's, the tab is named for it, as a session's is.
      if (detected?.id && sessionId) persistChanged = true
      const nextAgent = {
        ...(detected?.id ? { id: detected.id } : {}),
        name: agent ?? 'Agent',
        task: '',
        ...(sessionId ? { sessionId, savedAt: Date.now() } : {}),
        ...(cliAgentId ? { cliAgentId } : {}),
        ...(startupState ? { startupState } : {}),
        ...(pendingTurn !== undefined ? { pendingTurn } : {}),
        ...(status ? { status } : {}),
      }
      return {
        ...tab,
        title: agentTerminalTitle(nextAgent, tab.cwd),
        agent: nextAgent,
      }
    }),
  }))
  if (persistChanged) syncSavedAgentSessions()
  const after = store.getState().terminals.find((tab) => tab.id === id)
  const trimmedPrompt = prompt?.trim()
  if (trimmedPrompt && after?.agent && !after.agent.sessionName && !autoNameAttempted.has(id)) {
    void autoNameAgentSession(store, id, trimmedPrompt)
  }
  if (before && shouldNotifyAgentStatus(before.agent?.status?.activity, status)) {
    const repoPath = store.getState().path
    const cwd = after?.cwd ?? before.cwd ?? repoPath
    const agentName = after?.agent?.name ?? agent ?? before.agent?.name ?? 'Agent'
    const failed = status!.activity === 'failed'
    const origin = after?.agent?.origin ?? before.agent?.origin
    useNotifications.getState().add(
      {
        kind: 'agent-complete',
        category: classifyAgentTerminalCategory(origin, failed),
        title: failed ? `${agentName} failed` : `${agentName} completed`,
        body: firstNonEmptyLine(status!.detail) || (failed ? 'The turn failed' : 'Finished'),
        context: repoContextLabel(repoPath, cwd),
        source: { kind: 'agent-terminal', repoPath, terminalId: id, cwd, agentName },
      },
      { failed },
    )
  }
}

/**
 * Note that a shell has ended. A plain shell that ended cleanly (`exit`, Ctrl+D) takes its tab with it;
 * one that failed, or that ran an agent, stays, marked as exited, so what it last printed can still be read.
 */
export function terminalExited(store: StoreApi<RepoState>, id: string, exitCode: number): void {
  const tab = store.getState().terminals.find((item) => item.id === id)
  if (!tab) return
  if (exitCode === 0 && !tab.agent) {
    closeTerminal(store, id)
    return
  }
  store.setState((state) => ({ terminals: state.terminals.map((item) => (item.id === id ? { ...item, exitCode } : item)) }))
  if (tab.agent?.sessionId) syncSavedAgentSessions()
  if (tab.agent && shouldNotifyAgentExit(true, tab.agent.status?.activity)) {
    const repoPath = store.getState().path
    const cwd = tab.cwd ?? repoPath
    const failed = exitCode !== 0
    useNotifications.getState().add(
      {
        kind: 'agent-complete',
        category: classifyAgentTerminalCategory(tab.agent.origin, failed),
        title: exitCode === 0 ? `${tab.agent.name} completed` : `${tab.agent.name} exited (${exitCode})`,
        body: firstNonEmptyLine(tab.agent.task) || (exitCode === 0 ? 'Finished' : `Exited with code ${exitCode}`),
        context: repoContextLabel(repoPath, cwd),
        source: { kind: 'agent-terminal', repoPath, terminalId: id, cwd, agentName: tab.agent.name },
      },
      { failed },
    )
  }
}

/** End every shell, because the repository's view is closing. */
export function closeTerminals(store: StoreApi<RepoState>): void {
  gone.add(store)
  const closedIds = store.getState().terminals.map((tab) => tab.id)
  for (const id of closedIds) {
    api.terminal.close(id)
    releaseTerminal(id)
    autoNameAttempted.delete(id)
    renameRevision.delete(id)
  }
  store.setState({ terminals: [], activeTerminal: null, terminalOpen: false, terminalMaximized: false })
  for (const id of closedIds) clearTerminalInteraction(id)
}

function findRepoStore(repoPath: string): StoreApi<RepoState> | undefined {
  for (const [storePath, repoStore] of Object.entries(useApp.getState().repoStores)) {
    if (samePath(storePath, repoPath)) return repoStore
  }
  return undefined
}

function findTerminalStore(terminalId: string): { repoPath: string; store: StoreApi<RepoState>; tab: TerminalTab } | null {
  for (const [repoPath, repoStore] of Object.entries(useApp.getState().repoStores)) {
    const tab = repoStore.getState().terminals.find((item) => item.id === terminalId)
    if (tab) return { repoPath, store: repoStore, tab }
  }
  return null
}

/**
 * Move a terminal tab between repository stores without closing its PTY or releasing its xterm view.
 */
export function moveTerminal(fromStore: StoreApi<RepoState>, toStore: StoreApi<RepoState>, terminalId: string): boolean {
  if (fromStore === toStore) return toStore.getState().terminals.some((tab) => tab.id === terminalId)
  const fromState = fromStore.getState()
  const index = fromState.terminals.findIndex((item) => item.id === terminalId)
  if (index < 0) return toStore.getState().terminals.some((tab) => tab.id === terminalId)
  const tab = fromState.terminals[index]
  const rest = fromState.terminals.filter((item) => item.id !== terminalId)
  const fromLocalBefore = worktreeTerminals(fromState)
  const fromLocalRest = rest.filter((item) => isWorktreeTerminal(item, fromState.path, fromState.worktrees))
  const fromLocalIndex = fromLocalBefore.findIndex((item) => item.id === terminalId)
  const before = fromLocalIndex >= 0 ? fromLocalRest[Math.max(0, fromLocalIndex - 1)] : undefined
  const nextFromActive =
    fromState.activeTerminal === terminalId
      ? (before?.id ?? fromLocalRest[0]?.id ?? null)
      : fromState.activeTerminal && fromLocalRest.some((item) => item.id === fromState.activeTerminal)
        ? fromState.activeTerminal
        : (fromLocalRest[0]?.id ?? null)
  fromStore.setState({
    terminals: rest,
    activeTerminal: nextFromActive,
    terminalOpen: fromLocalRest.length > 0 ? fromState.terminalOpen : false,
    terminalMaximized: fromLocalRest.length > 0 ? fromState.terminalMaximized : false,
  })
  const effectiveCwd = tab.cwd ?? fromState.path
  const movedTab: TerminalTab = tab.cwd ? tab : { ...tab, cwd: effectiveCwd }
  toStore.setState((state) => {
    const nextTerminals = state.terminals.some((item) => item.id === terminalId) ? state.terminals : [...state.terminals, movedTab]
    const currentLocalActive = activeWorktreeTerminal({
      path: state.path,
      terminals: nextTerminals,
      activeTerminal: state.activeTerminal,
      worktrees: state.worktrees,
    })
    return {
      terminals: nextTerminals,
      activeTerminal:
        isWorktreeTerminal(movedTab, state.path, state.worktrees) && !state.activeTerminal
          ? terminalId
          : currentLocalActive,
    }
  })
  if (tab.agent?.sessionId) syncSavedAgentSessions()
  return true
}

const STARTUP_STATE_RANK: Record<CliAgentStartupState, number> = {
  starting: 0,
  booting: 1,
  unverified: 2,
  ready: 3,
}

/** Merge a duplicate launch snapshot without letting it overwrite newer live tab state. */
function duplicateLaunchMetadata(
  existing: TerminalTab['agent'],
  launched: CliAgentLaunchEvent,
): { status?: AgentStatus; startupState?: CliAgentStartupState; pendingTurn?: boolean } {
  if (!existing) {
    return { status: launched.status, startupState: launched.startupState, pendingTurn: launched.pendingTurn }
  }
  const currentStartupState =
    existing.status?.activity === 'ready' && existing.startupState !== 'ready'
      ? 'ready'
      : existing.startupState
  const nextStartupState =
    !currentStartupState || !launched.startupState
      ? currentStartupState ?? launched.startupState
      : STARTUP_STATE_RANK[launched.startupState] >= STARTUP_STATE_RANK[currentStartupState]
        ? launched.startupState
        : currentStartupState
  const incomingStatus = launched.status
  const hasLiveState =
    existing.status !== undefined || existing.pendingTurn === true || currentStartupState === 'ready'
  // Equal/older timestamps are stale. Without an existing status timestamp, a
  // duplicate cannot establish that a completion is newer than live ready/pending state.
  const incomingStatusIsFresh =
    incomingStatus !== undefined &&
    (existing.status !== undefined ? incomingStatus.at > existing.status.at : !hasLiveState)
  const isTerminalCompletion =
    incomingStatus?.activity === 'done' ||
    incomingStatus?.activity === 'failed' ||
    incomingStatus?.activity === 'ended'
  // A launch/result adoption is not a live status event. Only a fresh,
  // committed terminal completion may replace an existing live status. In
  // particular, a synthesized resumed-ready result must not clear a live
  // pending turn merely because it was adopted later.
  const canSettlePending =
    launched.pendingTurn === false ||
    (launched.pendingTurn === undefined && existing.pendingTurn !== true)
  const appliesCommittedCompletion =
    incomingStatusIsFresh && isTerminalCompletion && canSettlePending
  const acceptIncoming = !hasLiveState || appliesCommittedCompletion
  return {
    status: acceptIncoming ? incomingStatus : undefined,
    startupState: appliesCommittedCompletion ? 'ready' : nextStartupState,
    pendingTurn: acceptIncoming ? launched.pendingTurn : existing.pendingTurn,
  }
}

/** Adopt a terminal tab for a main-process-launched CLI agent session (bot or UI). */
export function adoptCliAgentSession(
  launched: CliAgentLaunchEvent,
  options: { preferredStore?: StoreApi<RepoState>; activate?: boolean } = {},
): boolean {
  const app = useApp.getState()
  // Idempotent for tab identity; duplicate adoptions may refresh readiness metadata.
  for (const store of Object.values(app.repoStores)) {
    const existingTab = store.getState().terminals.find((tab) => tab.id === launched.terminalId)
    if (existingTab) {
      const metadata = duplicateLaunchMetadata(existingTab.agent, launched)
      agentStatusHeard(
        store,
        launched.terminalId,
        metadata.status,
        launched.agentName,
        launched.harnessSessionId,
        undefined,
        launched.cliAgentId,
        metadata.startupState,
        metadata.pendingTurn,
      )
      if (options.activate) {
        const state = store.getState()
        const existing = state.terminals.find((tab) => tab.id === launched.terminalId)
        if (existing && isWorktreeTerminal(existing, state.path, state.worktrees)) {
          store.setState({ activeTerminal: launched.terminalId, terminalOpen: true })
        }
      }
      return false
    }
  }
  const adopted = (app.adoptedTerminals ?? []).find((entry) => entry.tab.id === launched.terminalId)
  if (adopted) {
    const metadata = duplicateLaunchMetadata(adopted.tab.agent, launched)
    adoptedAgentStatusHeard(
      launched.terminalId,
      metadata.status,
      launched.agentName,
      launched.harnessSessionId,
      launched.cliAgentId,
      metadata.startupState,
      metadata.pendingTurn,
    )
    return false
  }

  bufferTerminalOutput(launched.terminalId)

  const tabAgent: NonNullable<TerminalTab['agent']> = {
    ...(launched.harnessId && launched.harnessId !== 'custom' ? { id: launched.harnessId } : {}),
    name: launched.agentName,
    task: launched.task,
    ...(launched.sessionName ? { sessionName: launched.sessionName } : {}),
    ...(launched.harnessSessionId ? { sessionId: launched.harnessSessionId, savedAt: Date.now() } : {}),
    ...(launched.status ? { status: launched.status } : {}),
    ...(launched.startupState ? { startupState: launched.startupState } : {}),
    ...(launched.pendingTurn !== undefined ? { pendingTurn: launched.pendingTurn } : {}),
    cliAgentId: launched.cliAgentId,
    origin: launched.origin,
    ...(launched.hooks && launched.agentStatusSettings
      ? { live: { hooks: launched.hooks, settings: launched.agentStatusSettings } }
      : {}),
  }

  // Locate the best open repository store to host this terminal tab.
  let targetStore = options.preferredStore
  if (!targetStore) {
    // 1. Exact checkout match.
    for (const [storePath, store] of Object.entries(app.repoStores)) {
      if (samePath(storePath, launched.cwd)) {
        targetStore = store
        break
      }
    }
  }
  if (!targetStore) {
    // 2. Same repository (main checkout or sibling worktree store).
    for (const [storePath, store] of Object.entries(app.repoStores)) {
      const state = store.getState()
      const mainPath = state.info?.mainWorktreePath ?? storePath
      if (
        samePath(storePath, launched.repoPath) ||
        samePath(mainPath, launched.repoPath) ||
        state.worktrees.some((wt) => samePath(wt.path, launched.cwd))
      ) {
        targetStore = store
        break
      }
    }
  }

  if (targetStore) {
    const targetState = targetStore.getState()
    const tabCwd =
      targetState.info?.isLinkedWorktree || !samePath(launched.cwd, targetState.path) ? launched.cwd : undefined
    const tab: TerminalTab = {
      id: launched.terminalId,
      title: agentTerminalTitle(tabAgent, tabCwd ?? launched.cwd),
      exitCode: null,
      ...(tabCwd ? { cwd: tabCwd } : {}),
      agent: tabAgent,
    }
    const isLocal = isWorktreeTerminal(tab, targetState.path, targetState.worktrees)
    const shouldActivate = options.activate ?? launched.origin === 'user'
    targetStore.setState((state) => {
      if (state.terminals.some((item) => item.id === launched.terminalId)) return state
      const nextTerminals = [...state.terminals, tab]
      return {
        terminals: nextTerminals,
        ...(isLocal && (shouldActivate || !state.activeTerminal)
          ? { activeTerminal: launched.terminalId, ...(shouldActivate ? { terminalOpen: true } : {}) }
          : {}),
      }
    })
    return true
  }

  // No repository tab for this repo is open yet: hold in `adoptedTerminals` so RunningAgentsIndicator
  // and notifications track it immediately, and move it into the repo store when opened.
  const orphanTab: TerminalTab = {
    id: launched.terminalId,
    title: agentTerminalTitle(tabAgent, launched.cwd),
    exitCode: null,
    cwd: launched.cwd,
    agent: tabAgent,
  }
  useApp.setState((state) => {
    if (state.adoptedTerminals.some((entry) => entry.tab.id === launched.terminalId)) return state
    return { adoptedTerminals: [...state.adoptedTerminals, { repoPath: launched.repoPath, tab: orphanTab }] }
  })
  return true
}

/** Update an unattached adopted terminal tab when a status hook arrives before its repo tab is opened. */
export function adoptedAgentStatusHeard(
  id: string,
  status?: AgentStatus,
  agent?: string,
  sessionId?: string,
  cliAgentId?: string,
  startupState?: CliAgentStartupState,
  pendingTurn?: boolean,
): void {
  const current = useApp.getState().adoptedTerminals.find((entry) => entry.tab.id === id)
  if (!current) return
  const beforeActivity = current.tab.agent?.status?.activity
  const detected = agent ? findAgentByName(agent) : undefined
  // Defense-in-depth: ignore cross-harness status events for adopted tabs already bound to a known harness.
  if (current.tab.agent?.id && findAgentById(current.tab.agent.id) && detected && detected.id !== current.tab.agent.id) {
    return
  }
  useApp.setState((state) => ({
    adoptedTerminals: state.adoptedTerminals.map((entry) => {
      if (entry.tab.id !== id || !entry.tab.agent) return entry
      const nextId = entry.tab.agent.id ?? detected?.id
      const nextSessionId = sessionId ?? entry.tab.agent.sessionId
      const nextStatus = status ?? entry.tab.agent.status
      const nextCliAgentId = cliAgentId ?? entry.tab.agent.cliAgentId
      const nextStartupState = startupState ?? entry.tab.agent.startupState
      const nextPendingTurn = pendingTurn ?? entry.tab.agent.pendingTurn
      return {
        ...entry,
        tab: {
          ...entry.tab,
          agent: {
            ...entry.tab.agent,
            ...(nextId ? { id: nextId } : {}),
            ...(nextSessionId ? { sessionId: nextSessionId } : {}),
            ...(nextCliAgentId ? { cliAgentId: nextCliAgentId } : {}),
            ...(nextStartupState ? { startupState: nextStartupState } : {}),
            ...(nextPendingTurn !== undefined ? { pendingTurn: nextPendingTurn } : {}),
            ...(nextStatus ? { status: nextStatus } : {}),
          },
        },
      }
    }),
  }))
  if (shouldNotifyAgentStatus(beforeActivity, status)) {
    const cwd = current.tab.cwd ?? current.repoPath
    const agentName = current.tab.agent?.name ?? agent ?? 'Agent'
    const failed = status!.activity === 'failed'
    useNotifications.getState().add(
      {
        kind: 'agent-complete',
        category: classifyAgentTerminalCategory(current.tab.agent?.origin, failed),
        title: failed ? `${agentName} failed` : `${agentName} completed`,
        body: firstNonEmptyLine(status!.detail) || (failed ? 'The turn failed' : 'Finished'),
        context: repoContextLabel(current.repoPath, cwd),
        source: { kind: 'agent-terminal', repoPath: current.repoPath, terminalId: id, cwd, agentName },
      },
      { failed },
    )
  }
}

/** Update an unattached adopted terminal tab when its PTY exits before its repo tab is opened. */
export function adoptedTerminalExited(id: string, exitCode: number): void {
  const current = useApp.getState().adoptedTerminals.find((entry) => entry.tab.id === id)
  if (!current) return
  useApp.setState((state) => ({
    adoptedTerminals: state.adoptedTerminals.map((entry) =>
      entry.tab.id === id ? { ...entry, tab: { ...entry.tab, exitCode } } : entry,
    ),
  }))
  if (current.tab.agent && shouldNotifyAgentExit(true, current.tab.agent.status?.activity)) {
    const cwd = current.tab.cwd ?? current.repoPath
    const failed = exitCode !== 0
    useNotifications.getState().add(
      {
        kind: 'agent-complete',
        category: classifyAgentTerminalCategory(current.tab.agent.origin, failed),
        title: exitCode === 0 ? `${current.tab.agent.name} completed` : `${current.tab.agent.name} exited (${exitCode})`,
        body: firstNonEmptyLine(current.tab.agent.task) || (exitCode === 0 ? 'Finished' : `Exited with code ${exitCode}`),
        context: repoContextLabel(current.repoPath, cwd),
        source: {
          kind: 'agent-terminal',
          repoPath: current.repoPath,
          terminalId: id,
          cwd,
          agentName: current.tab.agent.name,
        },
      },
      { failed },
    )
  }
}

/** Adopt any terminal tabs hosted in other stores (or unattached bot-launched terminals) whose working directory matches `targetStore`'s checkout. */
export function adoptWorktreeTerminals(targetStore: StoreApi<RepoState>): void {
  const targetState = targetStore.getState()
  const targetPath = targetState.path
  const targetMainPath = targetState.info?.mainWorktreePath ?? targetPath

  // First adopt any unattached main-launched terminals belonging to this repository.
  const adopted = useApp.getState().adoptedTerminals ?? []
  if (adopted.length > 0) {
    const matching: Array<{ repoPath: string; tab: TerminalTab }> = []
    const remaining: Array<{ repoPath: string; tab: TerminalTab }> = []
    for (const entry of adopted) {
      const entryCwd = entry.tab.cwd ?? entry.repoPath
      const belongsToRepo =
        samePath(entryCwd, targetPath) ||
        samePath(entry.repoPath, targetMainPath) ||
        samePath(entry.repoPath, targetPath) ||
        targetState.worktrees.some((wt) => samePath(wt.path, entryCwd))
      if (belongsToRepo) matching.push(entry)
      else remaining.push(entry)
    }
    if (matching.length > 0) {
      useApp.setState({ adoptedTerminals: remaining })
      targetStore.setState((state) => {
        const existingIds = new Set(state.terminals.map((t) => t.id))
        const additions: TerminalTab[] = []
        for (const entry of matching) {
          if (existingIds.has(entry.tab.id)) continue
          const tabCwd =
            state.info?.isLinkedWorktree || !samePath(entry.tab.cwd ?? entry.repoPath, state.path)
              ? (entry.tab.cwd ?? entry.repoPath)
              : undefined
          additions.push({ ...entry.tab, ...(tabCwd ? { cwd: tabCwd } : { cwd: undefined }) })
        }
        if (additions.length === 0) return state
        const nextTerminals = [...state.terminals, ...additions]
        return {
          terminals: nextTerminals,
          activeTerminal: activeWorktreeTerminal({
            path: state.path,
            terminals: nextTerminals,
            activeTerminal: state.activeTerminal,
            worktrees: state.worktrees,
          }),
        }
      })
    }
  }

  for (const [otherPath, otherStore] of Object.entries(useApp.getState().repoStores)) {
    if (otherStore === targetStore) continue
    const otherState = otherStore.getState()
    const otherWorktrees = [...(otherState.worktrees ?? []), { path: targetPath }]
    const targetWorktrees = [...(targetState.worktrees ?? []), { path: otherPath }]
    const matchingIds = otherState.terminals
      .filter(
        (tab) =>
          !isWorktreeTerminal(tab, otherPath, otherWorktrees) &&
          isWorktreeTerminal({ cwd: tab.cwd ?? otherPath, agent: tab.agent }, targetPath, targetWorktrees),
      )
      .map((tab) => tab.id)
    for (const id of matchingIds) moveTerminal(otherStore, targetStore, id)
  }
}

/**
 * Open the checkout for `terminalId` (unless `skipOpenCwd` is set or opening fails) and focus its terminal there.
 */
export async function focusAgentTerminal(
  terminalId: string,
  options: { preferredCwd?: string; skipOpenCwd?: boolean } = {},
): Promise<boolean> {
  const found = findTerminalStore(terminalId)
  const adoptedEntry = found ? null : (useApp.getState().adoptedTerminals ?? []).find((entry) => entry.tab.id === terminalId) ?? null
  if (!found && !adoptedEntry) return false

  const desiredPath =
    options.preferredCwd ?? (found ? found.tab.cwd ?? found.repoPath : adoptedEntry!.tab.cwd ?? adoptedEntry!.repoPath)
  const fallbackRepoPath = found ? found.repoPath : adoptedEntry!.repoPath
  const app = useApp.getState()
  const activeTab = app.tabs.find((tab) => tab.id === app.activeTabId)
  const activeRepoPath = activeTab?.kind === 'repo' ? activeTab.repoPath : null

  let targetRepoPath: string | null = null
  if (!options.skipOpenCwd) {
    if (activeRepoPath && samePath(activeRepoPath, desiredPath)) {
      targetRepoPath = activeRepoPath
    } else {
      const opened = await app.openRepo(desiredPath)
      if (opened?.kind === 'repo') targetRepoPath = opened.repoPath
    }
  }
  if (!targetRepoPath) {
    if (activeRepoPath && samePath(activeRepoPath, fallbackRepoPath)) {
      targetRepoPath = activeRepoPath
    } else {
      const fallback = await app.openRepo(fallbackRepoPath)
      if (fallback?.kind === 'repo') targetRepoPath = fallback.repoPath
    }
  }
  if (!targetRepoPath) return false

  const targetStore = findRepoStore(targetRepoPath)
  if (!targetStore) return false

  adoptWorktreeTerminals(targetStore)
  const afterAdopt = findTerminalStore(terminalId)
  if (!afterAdopt) return false
  if (afterAdopt.store !== targetStore) moveTerminal(afterAdopt.store, targetStore, terminalId)

  const targetTab = targetStore.getState().terminals.find((item) => item.id === terminalId)
  if (!targetTab || !isWorktreeTerminal(targetTab, targetStore.getState().path, targetStore.getState().worktrees)) return false

  targetStore.setState({ activeTerminal: terminalId, terminalOpen: true })
  showLeftAgentsPanel(targetRepoPath)
  return true
}

/**
 * Navigate to a CLI agent terminal from a notification or global agents entry,
 * showing both the CLI agent terminal and the left-panel Agents list (or falling
 * back to its checkout and Agents list if the terminal was already closed).
 */
export async function navigateToAgentTerminal(source: {
  terminalId: string
  repoPath: string
  cwd?: string
}): Promise<boolean> {
  const shown = await focusAgentTerminal(source.terminalId, { preferredCwd: source.cwd })
  if (shown) return true

  const app = useApp.getState()
  const fallbackPath = source.cwd ?? source.repoPath
  const existing = app.tabs.find((tab) => tab.kind === 'repo' && samePath(tab.repoPath, fallbackPath))
  let targetRepoPath: string | null = null
  if (existing && existing.kind === 'repo') {
    app.activateTab(existing.id)
    targetRepoPath = existing.repoPath
  } else {
    const opened = await app.openRepo(fallbackPath)
    if (opened?.kind === 'repo') targetRepoPath = opened.repoPath
  }
  if (targetRepoPath) showLeftAgentsPanel(targetRepoPath)
  toast('info', 'Agent terminal was closed')
  return false
}
