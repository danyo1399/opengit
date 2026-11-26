/**
 * Deep links: putting the link to something in the repository on the
 * clipboard, and following a link to what it names.
 */
import type { StoreApi } from 'zustand'
import { parseLink, repoLink, type RepoLink } from '@shared/links'
import { api } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import type { RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { prompt } from '@renderer/ui/prompt'
import { cloneRepository, copyText } from './repository'

/** The address the repository is reached at through its default remote, when it has one. */
export function remoteAddress(store: StoreApi<RepoState>): string | null {
  const remotes = store.getState().remotes
  const remote = remotes.find((item) => item.isDefault) ?? remotes[0]
  return remote?.fetchUrl ?? remote?.pushUrl ?? null
}

/** Copy the link to a commit, a branch or a tag of the repository. */
export function copyRepoLink(store: StoreApi<RepoState>, target: Omit<RepoLink, 'url'>, what: string): void {
  const address = remoteAddress(store)
  if (!address) {
    toast('info', 'There is no link to copy', 'The repository has no remote, so no address reaches it from another computer.')
    return
  }
  void copyText(repoLink(address, target), `Link to the ${what}`)
}

/** Show what a link names, in a repository that is open. */
export function viewLink(store: StoreApi<RepoState>, link: RepoLink): void {
  const state = store.getState()
  const named = link.commit
    ? (state.commits.find((commit) => commit.sha.startsWith(link.commit!))?.sha ?? link.commit)
    : link.branch
      ? (state.branches.find((branch) => branch.isLocal && (branch.name === link.branch || branch.shortName === link.branch)) ??
          state.branches.find((branch) => branch.isRemote && (branch.name === link.branch || branch.shortName === link.branch)))?.sha
      : link.tag
        ? state.tags.find((tag) => tag.name === link.tag)?.sha
        : undefined
  if (named) {
    state.showCommit(named)
  } else if (link.commit || link.branch || link.tag) {
    toast('warning', 'The link names nothing in the repository', 'It may have been removed, or not fetched yet.')
  }
}

/**
 * Follow a link. The repository is the copy of it that was opened before, when
 * there is one; with several, the one chosen; with none, the clone dialog
 * opens with the address filled in.
 */
export async function openLink(text: string): Promise<void> {
  const link = parseLink(text)
  if (link) await followLink(link)
}

/** Follow a link that was read already. */
export async function followLink(link: RepoLink): Promise<void> {
  let copies: string[] = []
  try {
    copies = await api.app.findReposByUrl(link.url)
  } catch {
    // Without a way to tell the copies apart, there is none that can be opened.
  }
  let repoPath: string | null = null
  if (copies.length === 1) {
    repoPath = copies[0]
  } else if (copies.length > 1) {
    repoPath = await prompt<string>({
      title: 'Which copy of the repository?',
      description: 'More than one copy of it has been opened before. The link is shown in the one chosen here.',
      fields: [{ name: 'copy', type: 'select', label: 'Copy', value: copies[0], options: copies.map((copy) => ({ value: copy, label: copy })) }],
      submitLabel: 'Open',
      onSubmit: (values) => String(values.copy),
    })
    if (!repoPath) return
  } else {
    await cloneRepository(link.url)
    return
  }
  // Opening looks at the repository first, and makes its store as it goes.
  await useApp.getState().openRepo(repoPath)
  const store = useApp.getState().repoStores[repoPath]
  if (!store) return
  await store.getState().init()
  viewLink(store, link)
}
