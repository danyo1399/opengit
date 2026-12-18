/** Workspaces: named groups of repositories opened together. */
import type { Workspace } from '@shared/types'
import { resolveRepoDisplayName } from '@shared/settings'
import { api } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { confirm } from '@renderer/ui/confirm'
import { prompt } from '@renderer/ui/prompt'
import { lastSegment, pathKey, samePath } from '@renderer/util/paths'

interface CandidateRepo {
  path: string
  name: string
}

function workspaceCandidateRepos(extraPaths: readonly string[] = []): CandidateRepo[] {
  const { tabs, favorites, recentRepos, settings, repoCommonDirs } = useApp.getState()
  const aliases = settings.repoAliases
  const byPath = new Map<string, CandidateRepo>()
  for (const tab of tabs) {
    if (tab.kind === 'repo') {
      const key = pathKey(tab.repoPath)
      if (!byPath.has(key)) {
        byPath.set(key, {
          path: tab.repoPath,
          name: resolveRepoDisplayName(aliases, { repoPath: tab.repoPath, commonDir: tab.commonDir, commonDirs: repoCommonDirs, fallbackName: tab.name }),
        })
      }
    }
  }
  for (const repo of [...favorites, ...recentRepos]) {
    const key = pathKey(repo.path)
    if (!byPath.has(key)) {
      byPath.set(key, {
        path: repo.path,
        name: resolveRepoDisplayName(aliases, { repoPath: repo.path, commonDirs: repoCommonDirs, fallbackName: repo.name }),
      })
    }
  }
  for (const repoPath of extraPaths) {
    const key = pathKey(repoPath)
    if (!byPath.has(key)) {
      byPath.set(key, {
        path: repoPath,
        name: resolveRepoDisplayName(aliases, { repoPath, commonDirs: repoCommonDirs, fallbackName: lastSegment(repoPath) || repoPath }),
      })
    }
  }
  return [...byPath.values()]
}

/** Ask for a name and repositories, then open the new workspace. */
export async function createWorkspaceDialog(): Promise<void> {
  const candidates = workspaceCandidateRepos()
  await prompt({
    title: 'Create a workspace',
    description: 'A workspace opens several repositories together, each in its own tab.',
    width: 'lg',
    fields: [
      { name: 'name', type: 'text', label: 'Name', autoFocus: true, validate: (value) => (!value.trim() ? 'Enter a name.' : undefined) },
      ...candidates.map((repo) => ({ name: `repo:${repo.path}`, type: 'checkbox' as const, label: `${repo.name}  —  ${repo.path}`, value: false })),
    ],
    submitLabel: 'Create workspace',
    validate: (values) => (Object.entries(values).some(([key, value]) => key.startsWith('repo:') && value) ? undefined : 'Choose at least one repository.'),
    onSubmit: async (values) => {
      const workspace: Workspace = {
        id: `ws-${Date.now().toString(36)}`,
        name: String(values.name).trim(),
        repoPaths: candidates.filter((repo) => values[`repo:${repo.path}`]).map((repo) => repo.path),
      }
      await api.app.saveWorkspace(workspace)
      await useApp.getState().refreshWorkspaces()
      await useApp.getState().openWorkspace(workspace)
    },
  })
}

/** Edit an existing workspace's name and member repositories. */
export async function editWorkspaceDialog(workspace: Workspace): Promise<void> {
  const candidates = workspaceCandidateRepos(workspace.repoPaths)
  await prompt({
    title: `Edit "${workspace.name}"`,
    description: 'Rename this workspace or choose which repositories belong to it.',
    width: 'lg',
    fields: [
      {
        name: 'name',
        type: 'text',
        label: 'Name',
        value: workspace.name,
        autoFocus: true,
        validate: (value) => (!value.trim() ? 'Enter a name.' : undefined),
      },
      ...candidates.map((repo) => ({
        name: `repo:${repo.path}`,
        type: 'checkbox' as const,
        label: `${repo.name}  —  ${repo.path}`,
        value: workspace.repoPaths.some((p) => samePath(p, repo.path)),
      })),
    ],
    submitLabel: 'Save workspace',
    validate: (values) => (Object.entries(values).some(([key, value]) => key.startsWith('repo:') && value) ? undefined : 'Choose at least one repository.'),
    onSubmit: async (values) => {
      const updated: Workspace = {
        ...workspace,
        name: String(values.name).trim(),
        repoPaths: candidates.filter((repo) => values[`repo:${repo.path}`]).map((repo) => repo.path),
      }
      await api.app.saveWorkspace(updated)
      await useApp.getState().refreshWorkspaces()
    },
  })
}

/** Remove one repository from a workspace without touching files on disk. */
export async function removeRepoFromWorkspace(workspace: Workspace, repoPath: string): Promise<void> {
  const updated: Workspace = {
    ...workspace,
    repoPaths: workspace.repoPaths.filter((item) => !samePath(item, repoPath)),
  }
  await api.app.saveWorkspace(updated)
  await useApp.getState().refreshWorkspaces()
}

/** Confirm and delete a workspace grouping without touching repositories on disk. */
export async function deleteWorkspaceWithConfirm(workspace: Workspace): Promise<boolean> {
  const confirmed = await confirm({
    title: `Remove "${workspace.name}"?`,
    description: 'The repositories stay on disk; only the grouping is removed.',
    confirmLabel: 'Remove workspace',
    danger: true,
  })
  if (!confirmed) return false
  await api.app.deleteWorkspace(workspace.id)
  await useApp.getState().refreshWorkspaces()
  return true
}
