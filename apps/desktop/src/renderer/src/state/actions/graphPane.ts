import type { StoreApi } from 'zustand'
import { useBots } from '@renderer/state/botStore'
import { worktreeTerminals, type RepoState } from '@renderer/state/repoStore'
import { requestGraphSearch, toast, useUi } from '@renderer/state/uiStore'
import { deriveRepoVisibility, type RepoVisibility } from '@renderer/util/repoLayout'

export const HIDE_GRAPH_REQUIRES_RIGHT_PANEL_HINT = 'Open Bots, Chat, or Files to hide the commit graph.'

/** Compute derived visibility for a repository store given global UI and Bots state. */
export function getRepoVisibility(store: StoreApi<RepoState>): RepoVisibility {
  const state = store.getState()
  return deriveRepoVisibility({
    graphHidden: useUi.getState().graphHidden,
    centerViewKind: state.view?.kind ?? null,
    panelOpen: state.panelOpen,
    explorerOpen: state.explorerOpen,
    chatOpen: state.chatOpen,
    botsOpen: useBots.getState().paneOpen,
    hasWorktreeTerminals: worktreeTerminals(state).length > 0,
    terminalOpen: state.terminalOpen,
    terminalMaximized: state.terminalMaximized,
  })
}

/**
 * Reveal the commit graph pane for the given repository: clears the hidden preference,
 * closes any non-graph center view, and unmaximizes the terminal if maximized.
 */
export function showCommitGraph(store: StoreApi<RepoState>): void {
  useUi.getState().setGraphHidden(false)
  const state = store.getState()
  if (state.view && state.view.kind !== 'graph') state.closeView()
  if (state.terminalMaximized) store.setState({ terminalMaximized: false })
}

/**
 * Request hiding the commit graph pane. When no right-side panel (Bots, Chat, Files,
 * or Commit details) is open, keeps the graph visible, leaves the preference unchanged,
 * and shows a brief hint.
 */
export function hideCommitGraph(store: StoreApi<RepoState>): boolean {
  const visibility = getRepoVisibility(store)
  if (!visibility.hasAnyRightPanel) {
    toast('info', HIDE_GRAPH_REQUIRES_RIGHT_PANEL_HINT)
    return false
  }
  useUi.getState().setGraphHidden(true)
  return true
}

/** Toggle commit graph visibility: hide when exposed, otherwise show/expose it. */
export function toggleCommitGraph(store: StoreApi<RepoState>): void {
  const visibility = getRepoVisibility(store)
  if (visibility.graphExposed) hideCommitGraph(store)
  else showCommitGraph(store)
}

/**
 * Reveal the commit graph, close any non-graph center view, unmaximize the terminal,
 * and issue a consumable request to focus "Search commits".
 */
export function requestCommitGraphSearch(store?: StoreApi<RepoState>): number {
  if (!store) return requestGraphSearch()
  const state = store.getState()
  if (state.view && state.view.kind !== 'graph') state.closeView()
  if (state.terminalMaximized) store.setState({ terminalMaximized: false })
  return requestGraphSearch(state.path)
}
