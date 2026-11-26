import type { StoreApi } from 'zustand'
import type { DiffToolRequest, FileChange, WorkingTreeStatus } from '@opengit/core'
import { api } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import type { CenterView, DiffTarget, RepoState } from '@renderer/state/repoStore'
import { errorDetail } from '@renderer/state/run'
import { toast } from '@renderer/state/uiStore'

/** The revisions a diff of `target` compares, as `git difftool` takes them. */
function sides(target: DiffTarget): Omit<DiffToolRequest, 'path' | 'tool'> {
  switch (target.kind) {
    case 'unstaged':
      return {}
    case 'staged':
      return { cached: true }
    case 'worktree':
      return { from: 'HEAD' }
    case 'commit':
      return { from: `${target.sha}^${target.parent ?? 1}`, to: target.sha }
    case 'range':
      return { from: target.from, to: target.to }
    case 'againstWorktree':
      return { from: target.sha }
    case 'stash':
      return { from: `stash@{${target.index}}^1`, to: `stash@{${target.index}}` }
  }
}

/**
 * What the external tool should open for the view on show: the file of a diff with the same two
 * sides, a file seen at a commit against its parent, and the merge tool for a file in conflict.
 * Null when the view shows no one file.
 */
export function diffToolRequest(view: CenterView | null, status: WorkingTreeStatus | null, tool: string): DiffToolRequest | null {
  const conflicted = (path: string) => status?.files.some((file) => file.path === path && file.conflicted) ?? false
  if (view?.kind === 'merge') return view.path ? { path: view.path, tool, merge: true } : null
  if (view?.kind === 'diff' && view.path) {
    const ofWorkingTree = view.target.kind === 'unstaged' || view.target.kind === 'worktree'
    if (ofWorkingTree && conflicted(view.path)) return { path: view.path, tool, merge: true }
    return { path: view.path, tool, ...sides(view.target) }
  }
  if (view?.kind === 'file' || view?.kind === 'blame') {
    if (!view.rev) return conflicted(view.path) ? { path: view.path, tool, merge: true } : { path: view.path, tool, from: 'HEAD' }
    return { path: view.path, tool, from: `${view.rev}^1`, to: view.rev }
  }
  return null
}

/** Open the file on show in the external diff or merge tool. False when no one file is on show. */
export function openInDiffTool(store: StoreApi<RepoState>): boolean {
  const { view, status, path } = store.getState()
  const request = diffToolRequest(view, status, useApp.getState().settings.diffTool)
  if (!request) return false
  void api.git
    .openDiffTool(path, request)
    .catch((error: unknown) => toast('error', `Could not open the ${request.merge ? 'merge' : 'diff'} tool`, errorDetail(error)))
  return true
}

/** Open a specific pending-change file in the external diff or merge tool. */
export function openFileInDiffTool(store: StoreApi<RepoState>, file: FileChange, side: 'staged' | 'unstaged'): void {
  const { path } = store.getState()
  const tool = useApp.getState().settings.diffTool
  const request: DiffToolRequest = file.conflicted
    ? { path: file.path, tool, merge: true }
    : { path: file.path, tool, ...(side === 'staged' ? { cached: true } : {}) }
  void api.git
    .openDiffTool(path, request)
    .catch((error: unknown) => toast('error', `Could not open the ${request.merge ? 'merge' : 'diff'} tool`, errorDetail(error)))
}
