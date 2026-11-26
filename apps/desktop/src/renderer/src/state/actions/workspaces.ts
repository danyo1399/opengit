/** Workspaces: named groups of repositories opened together. */
import { api } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { prompt } from '@renderer/ui/prompt'

/** Ask for a name and repositories, then open the new workspace. */
export async function createWorkspaceDialog(): Promise<void> {
  const recents = useApp.getState().recentRepos
  await prompt({
    title: 'Create a workspace',
    description: 'A workspace opens several repositories together, each in its own tab.',
    width: 'lg',
    fields: [
      { name: 'name', type: 'text', label: 'Name', autoFocus: true, validate: (value) => (!value.trim() ? 'Enter a name.' : undefined) },
      ...recents.map((repo) => ({ name: `repo:${repo.path}`, type: 'checkbox' as const, label: `${repo.name}  —  ${repo.path}`, value: false })),
    ],
    submitLabel: 'Create workspace',
    validate: (values) => (Object.entries(values).some(([key, value]) => key.startsWith('repo:') && value) ? undefined : 'Choose at least one repository.'),
    onSubmit: async (values) => {
      const workspace = {
        id: `ws-${Date.now().toString(36)}`,
        name: String(values.name).trim(),
        repoPaths: recents.filter((repo) => values[`repo:${repo.path}`]).map((repo) => repo.path),
      }
      await api.app.saveWorkspace(workspace)
      await useApp.getState().refreshWorkspaces()
      await useApp.getState().openWorkspace(workspace)
    },
  })
}
