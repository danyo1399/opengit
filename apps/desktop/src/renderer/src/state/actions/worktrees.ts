/** Linked worktrees: a second checkout of the repository in its own folder. */
import type { Worktree } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { api } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { runOperation } from '@renderer/state/run'
import type { RepoState } from '@renderer/state/repoStore'
import { baseName, dirName, shortSha } from '@renderer/util/format'
import { refNameError, refNameTaken } from '@renderer/util/refs'
import { confirm } from '@renderer/ui/confirm'
import { prompt } from '@renderer/ui/prompt'

export async function addWorktree(store: StoreApi<RepoState>): Promise<void> {
  const state = store.getState()
  const repoPath = state.path
  const inUse = new Set(state.worktrees.map((worktree) => worktree.branch).filter(Boolean))
  const localNames = state.branches.filter((branch) => branch.isLocal).map((branch) => branch.name)
  await prompt({
    title: 'Add a worktree',
    description: 'A worktree is another checkout of this repository in its own folder, usually on a different branch.',
    fields: [
      {
        name: 'path',
        type: 'path',
        label: 'Folder',
        value: `${dirName(repoPath)}/${baseName(repoPath)}-worktree`,
        pick: 'directory',
        pickTitle: 'Choose a folder for the worktree',
      },
      {
        name: 'branch',
        type: 'select',
        label: 'Branch',
        options: [
          { value: '', label: 'Create a new branch' },
          ...state.branches
            .filter((branch) => branch.isLocal)
            .map((branch) => ({ value: branch.name, label: inUse.has(`refs/heads/${branch.name}`) ? `${branch.name} (already checked out)` : branch.name, disabled: inUse.has(`refs/heads/${branch.name}`) })),
        ],
      },
      { name: 'newBranch', type: 'text', label: 'New branch name', placeholder: 'feature/parallel-work' },
    ],
    submitLabel: 'Add worktree',
    validate: (values) => {
      if (!String(values.path).trim()) return 'Choose a folder.'
      if (!values.branch) return refNameError(String(values.newBranch)) ?? refNameTaken(String(values.newBranch), localNames)
      return undefined
    },
    onSubmit: async (values) => {
      const newBranch = values.branch ? undefined : String(values.newBranch)
      const worktree = await api.git.addWorktree(repoPath, {
        path: String(values.path),
        ...(values.branch ? { branch: String(values.branch) } : { newBranch }),
      })
      await store.getState().refresh('refs')
      void useApp.getState().openRepo(worktree.path)
    },
  })
}

/**
 * Add a worktree that starts at a commit: on a new branch made there, or with the commit
 * checked out on a detached HEAD when no branch name is given. It opens in its own tab.
 */
export async function addWorktreeAt(store: StoreApi<RepoState>, sha: string): Promise<void> {
  const state = store.getState()
  const repoPath = state.path
  const localNames = state.branches.filter((branch) => branch.isLocal).map((branch) => branch.name)
  await prompt({
    title: 'Create a worktree from this commit',
    description: `A worktree is another checkout of this repository in its own folder. This one starts at ${shortSha(sha)}.`,
    fields: [
      {
        name: 'path',
        type: 'path',
        label: 'Folder',
        value: `${dirName(repoPath)}/${baseName(repoPath)}-${shortSha(sha)}`,
        pick: 'directory',
        pickTitle: 'Choose a folder for the worktree',
      },
      {
        name: 'newBranch',
        type: 'text',
        label: 'New branch name',
        placeholder: 'feature/parallel-work',
        hint: 'Leave it empty to check out the commit on a detached HEAD.',
      },
    ],
    submitLabel: 'Create worktree',
    validate: (values) => {
      if (!String(values.path).trim()) return 'Choose a folder.'
      const name = String(values.newBranch).trim()
      return name ? (refNameError(name) ?? refNameTaken(name, localNames)) : undefined
    },
    onSubmit: async (values) => {
      const newBranch = String(values.newBranch).trim()
      const worktree = await api.git.addWorktree(repoPath, { path: String(values.path), sha, ...(newBranch ? { newBranch } : {}) })
      await store.getState().refresh('refs')
      void useApp.getState().openRepo(worktree.path)
    },
  })
}

export async function removeWorktree(store: StoreApi<RepoState>, worktree: Worktree): Promise<void> {
  const choice = await prompt<boolean>({
    title: `Remove the worktree "${worktree.name}"?`,
    description: 'Its folder and its checkout are deleted from this computer. The branch and its commits are kept.',
    fields: [{ name: 'force', type: 'checkbox', label: 'Remove it even if it has uncommitted or unpushed changes', value: false }],
    danger: true,
    submitLabel: 'Remove worktree',
    onSubmit: (values) => Boolean(values.force),
  })
  if (choice === null) return
  const ok = await runOperation(store, 'Remove worktree', () =>
    api.git.removeWorktree(store.getState().path, worktree.path, { force: choice }),
  )
  if (ok) useApp.getState().closeTab(`repo:${worktree.path}`)
}

export async function pruneWorktrees(store: StoreApi<RepoState>): Promise<void> {
  const confirmed = await confirm({
    title: 'Prune worktrees?',
    description: 'Removes the records of worktrees whose folders were deleted by hand.',
    confirmLabel: 'Prune',
  })
  if (confirmed) await runOperation(store, 'Prune worktrees', () => api.git.pruneWorktrees(store.getState().path))
}

/** Open a worktree in its own tab. */
export function openWorktree(worktree: Worktree): void {
  void useApp.getState().openRepo(worktree.path)
}
