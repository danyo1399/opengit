/**
 * The built-in terminal panel: shells in the repository, shown under the commit graph.
 */
import type { StoreApi } from 'zustand'
import type { AgentHooks, AgentStatus } from '@shared/agentStatus'
import { api, errorMessage } from '@renderer/api/client'
import type { RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'

/** Repositories whose view has gone: a shell that finishes starting for one is ended at once. */
const gone = new WeakSet<StoreApi<RepoState>>()

/** `zsh`, and `zsh 2` once there is more than one. */
const title = (shell: string, count: number): string => (count === 1 ? shell : `${shell} ${count}`)

/** Show the panel, or hide it when it is showing. */
export async function toggleTerminal(store: StoreApi<RepoState>): Promise<void> {
  if (store.getState().terminalOpen) hideTerminal(store)
  else await openTerminal(store)
}

/** Show the panel and its terminal, starting a shell when there is none. */
export async function openTerminal(store: StoreApi<RepoState>): Promise<void> {
  store.setState({ terminalOpen: true })
  if (store.getState().terminals.length === 0) await addTerminal(store)
}

/** Hide the panel. Its shells go on running, and are there when it is shown again. */
export function hideTerminal(store: StoreApi<RepoState>): void {
  store.setState({ terminalOpen: false })
}

/**
 * Start another shell and show it: in the repository, or in `cwd`, as an agent's worktree is.
 * `agent` names a coding agent it was started for.
 */
export async function addTerminal(store: StoreApi<RepoState>, agent?: { name: string; task: string; hooks?: AgentHooks }, cwd?: string): Promise<void> {
  const handle = await api.terminal
    .open(cwd ?? store.getState().path, { cols: 80, rows: 24 }, agent?.hooks ? { hooks: agent.hooks } : undefined)
    .catch((cause: unknown) => {
      // With no shell to show, the panel would be an empty box.
      if (store.getState().terminals.length === 0) store.setState({ terminalOpen: false })
      toast('error', 'The terminal could not start', errorMessage(cause))
      return null
    })
  if (!handle) return
  // The repository's view was closed while the shell was starting.
  if (gone.has(store)) {
    api.terminal.close(handle.id)
    return
  }
  store.setState((state) => ({
    terminals: [
      ...state.terminals,
      {
        id: handle.id,
        title: agent ? [agent.name, agent.task || (cwd ? cwd.split(/[\\/]/).at(-1) : '')].filter(Boolean).join(' · ') : title(handle.shell, state.terminals.length + 1),
        exitCode: null,
        ...(cwd ? { cwd } : {}),
        // With what the agent was given to make it tell what it is doing; without it when that could not be made.
        agent: agent ? { name: agent.name, task: agent.task, live: agent.hooks && handle.agentStatus ? { hooks: agent.hooks, settings: handle.agentStatus.settings } : undefined } : undefined,
      },
    ],
    activeTerminal: handle.id,
    terminalOpen: true,
  }))
}

/** End a shell and drop its tab. The one before it is shown instead. */
export function closeTerminal(store: StoreApi<RepoState>, id: string): void {
  api.terminal.close(id)
  const { terminals, activeTerminal } = store.getState()
  const rest = terminals.filter((tab) => tab.id !== id)
  const before = rest[Math.max(0, terminals.findIndex((tab) => tab.id === id) - 1)]
  store.setState({
    terminals: rest,
    activeTerminal: activeTerminal === id ? (before?.id ?? null) : activeTerminal,
    terminalOpen: rest.length > 0,
  })
}

/**
 * Note what an agent in one of the terminals told of what it is doing. One the user started in a plain
 * terminal, told by an agent plugin, makes that terminal an agent's from then on, called `agent` where the note said.
 */
export function agentStatusHeard(store: StoreApi<RepoState>, id: string, status: AgentStatus, agent?: string): void {
  store.setState((state) => ({
    terminals: state.terminals.map((tab) =>
      tab.id !== id
        ? tab
        : tab.agent
          ? { ...tab, agent: { ...tab.agent, status } }
          : // Found to be an agent's, the tab is named for it, as a session's is.
            { ...tab, title: agent ?? 'Agent', agent: { name: agent ?? 'Agent', task: '', status } },
    ),
  }))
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
  store.setState((state) => ({ terminals: state.terminals.map((tab) => (tab.id === id ? { ...tab, exitCode } : tab)) }))
}

/** End every shell, because the repository's view is closing. */
export function closeTerminals(store: StoreApi<RepoState>): void {
  gone.add(store)
  for (const tab of store.getState().terminals) api.terminal.close(tab.id)
  store.setState({ terminals: [], activeTerminal: null, terminalOpen: false })
}
