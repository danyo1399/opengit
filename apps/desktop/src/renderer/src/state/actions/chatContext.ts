/** Actions that attach commits, branches, worktrees, or changed files to the repository's AI chat. */
import type { Branch, FileChange, Sha, Worktree } from '@opengit/core'
import type { StoreApi } from 'zustand'
import type { AgentGitContext } from '@shared/agentChat'
import type { RepoState } from '@renderer/state/repoStore'

/** Attach one or more commits to the agent chat and open the chat panel. */
export function addCommitsToChat(store: StoreApi<RepoState>, shas: readonly Sha[]): void {
  const state = store.getState()
  const lookup = new Map((state.graphResults ?? state.commits).map((commit) => [commit.sha, commit.summary]))
  const items: AgentGitContext[] = shas.map((sha) => ({
    kind: 'commit',
    sha,
    ...(lookup.get(sha) ? { summary: lookup.get(sha) } : {}),
  }))
  state.addChatContext(items)
}

/** Attach a local or remote branch to the agent chat and open the chat panel. */
export function addBranchToChat(store: StoreApi<RepoState>, branch: Branch): void {
  store.getState().addChatContext({
    kind: 'branch',
    name: branch.name,
    ...(branch.sha ? { sha: branch.sha } : {}),
    ...(branch.isRemote ? { isRemote: true } : {}),
  })
}

/** Attach a worktree checkout to the agent chat and open the chat panel. */
export function addWorktreeToChat(
  store: StoreApi<RepoState>,
  worktree: Pick<Worktree, 'path' | 'name' | 'branch' | 'sha' | 'isMain'>,
): void {
  store.getState().addChatContext({
    kind: 'worktree',
    path: worktree.path,
    name: worktree.name,
    ...(worktree.branch ? { branch: worktree.branch } : {}),
    ...(worktree.sha ? { sha: worktree.sha } : {}),
    ...(worktree.isMain !== undefined ? { isMain: worktree.isMain } : {}),
  })
}

/** Attach a changed file from the working tree to the agent chat and open the chat panel. */
export function addFileToChat(store: StoreApi<RepoState>, file: Pick<FileChange, 'path' | 'originalPath'>): void {
  store.getState().addChatContext({
    kind: 'file',
    path: file.path,
    ...(file.originalPath ? { originalPath: file.originalPath } : {}),
  })
}

/** Hand off one or all conflicted files to Agent chat with a pre-filled verification prompt. */
export function handoffConflictsToAgent(store: StoreApi<RepoState>, paths?: readonly string[]): void {
  const state = store.getState()
  const targets =
    paths && paths.length > 0
      ? [...paths]
      : (state.status?.files.filter((file) => file.conflicted).map((file) => file.path) ?? [])
  if (targets.length === 0) return

  state.addChatContext(targets.map((path) => ({ kind: 'file', path })))
  const opName = state.operation?.type ?? 'merge'
  const fileList = targets.map((p) => `- ${p}`).join('\n')
  const prompt = [
    `Resolve the ${opName} conflict${targets.length === 1 ? '' : 's'} in:`,
    fileList,
    '',
    'Inspect the surrounding callers and types, combine both sides cleanly without leaving any conflict markers, stage the resolved files, and run relevant typechecks/tests to verify.',
  ].join('\n')
  state.prefillChatDraft(prompt)
}
