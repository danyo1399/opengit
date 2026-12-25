/**
 * Shared renderer actions for issues and work items across views, sidebars,
 * and Launchpad.
 */
import type { StoreApi } from 'zustand'
import type { Issue, IssueDetails } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { issuesChanged, issueScopeKey } from '@renderer/state/issueSync'
import type { RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { confirm } from '@renderer/ui/confirm'

export type DeletableIssueProvider = 'github' | 'gitlab' | 'azure' | 'jira'

export interface DeleteIssueTarget {
  issue: Pick<Issue, 'number' | 'title' | 'key' | 'id'>
  provider: DeletableIssueProvider
  /** Repository path for GitHub, GitLab, and Azure DevOps; omitted for Jira. */
  repoPath?: string
  /** Optional override for executing the deletion (e.g. `IssueSource.deleteIssue`). */
  runDelete?: () => Promise<IssueDetails>
  /** Optional lifecycle hooks invoked around the network deletion call. */
  onStart?: () => void
  onFinish?: (deleted: boolean) => void
}

/** True when `provider` supports issue/work item deletion in OpenGit (excludes Trello and Bitbucket). */
export function isDeletableIssueProvider(provider: string | null | undefined): provider is DeletableIssueProvider {
  return provider === 'github' || provider === 'gitlab' || provider === 'azure' || provider === 'jira'
}

/** Singular noun used in confirmation dialogs and toasts for `provider`. */
export function deleteIssueNoun(provider: DeletableIssueProvider): 'issue' | 'work item' {
  return provider === 'azure' || provider === 'jira' ? 'work item' : 'issue'
}

/** Danger menu item label for deleting an issue/work item on `provider`. */
export function deleteIssueMenuLabel(provider: DeletableIssueProvider): string {
  return provider === 'azure' || provider === 'jira' ? 'Delete work item…' : 'Delete issue…'
}

function issueRefLabel(issue: Pick<Issue, 'number' | 'key'>): string {
  return issue.key ?? `#${issue.number}`
}

/** Provider-aware destructive confirmation dialog options for deleting an issue or work item. Pure. */
export function deleteIssueConfirmOptions(target: Pick<DeleteIssueTarget, 'issue' | 'provider'>): {
  title: string
  description: string
  confirmLabel: string
  danger: true
} {
  const noun = deleteIssueNoun(target.provider)
  const ref = issueRefLabel(target.issue)
  const titleText = target.issue.title ? `"${target.issue.title}"` : `${noun} ${ref}`
  let description: string
  switch (target.provider) {
    case 'azure':
      description = `This moves ${titleText} to the Azure DevOps recycle bin. You can restore it from the recycle bin if needed.`
      break
    case 'jira':
      description = `Permanently delete ${titleText} from Jira? This cannot be undone. If this work item has subtasks, deletion will be blocked until its subtasks are deleted first.`
      break
    case 'github':
      description = `Permanently delete ${titleText} from GitHub? This cannot be undone.`
      break
    case 'gitlab':
      description = `Permanently delete ${titleText} from GitLab? This cannot be undone.`
      break
  }
  return {
    title: `Delete ${noun} ${ref}?`,
    description,
    confirmLabel: `Delete ${noun}`,
    danger: true,
  }
}

function isViewingDeletedIssue(
  view: RepoState['view'],
  target: Pick<DeleteIssueTarget, 'issue' | 'provider'>,
): boolean {
  if (view?.kind !== 'issue') return false
  if (target.provider === 'jira') {
    if (view.tracker !== 'jira') return false
    if (view.key !== undefined && target.issue.key !== undefined) return view.key === target.issue.key
    return view.number === target.issue.number
  }
  return !view.tracker && view.number === target.issue.number
}

/**
 * Show a provider-aware destructive confirmation dialog, delete the issue via
 * the shared forge/tracker API, toast success or error, notify open lists via
 * `issuesChanged`, and close the open Issue view if it shows the deleted item.
 */
export async function deleteIssueWithConfirm(
  store: StoreApi<RepoState> | null,
  target: DeleteIssueTarget,
): Promise<IssueDetails | null> {
  const noun = deleteIssueNoun(target.provider)
  const ref = issueRefLabel(target.issue)
  const confirmed = await confirm(deleteIssueConfirmOptions(target))
  if (!confirmed) return null

  const repoPath = target.repoPath ?? store?.getState().path
  if (target.provider !== 'jira' && !repoPath) {
    toast('error', `Could not delete ${noun} ${ref}`, 'No local repository is available for this issue.')
    return null
  }

  let deleted: IssueDetails | null = null
  target.onStart?.()
  try {
    if (target.runDelete) {
      deleted = await target.runDelete()
    } else {
      switch (target.provider) {
        case 'github':
          deleted = await api.github.deleteIssue(repoPath!, target.issue.number)
          break
        case 'gitlab':
          deleted = await api.gitlab.deleteIssue(repoPath!, target.issue.number)
          break
        case 'azure':
          deleted = await api.azure.deleteIssue(repoPath!, target.issue.number)
          break
        case 'jira':
          deleted = await api.jira.deleteIssue(target.issue.key ?? String(target.issue.number))
          break
      }
    }

    const scope = target.provider === 'jira' ? issueScopeKey('', 'jira') : issueScopeKey(repoPath!)
    issuesChanged(scope)
    if (store && isViewingDeletedIssue(store.getState().view, target)) {
      store.getState().closeView()
    }

    const heading = `${noun[0].toUpperCase()}${noun.slice(1)} ${deleted.key ?? ref} deleted`
    const detail =
      target.provider === 'azure'
        ? 'Moved to the Azure DevOps recycle bin.'
        : deleted.title || target.issue.title
    toast('success', heading, detail)
    return deleted
  } catch (cause) {
    toast('error', `Could not delete ${noun} ${ref}`, errorMessage(cause))
    return null
  } finally {
    target.onFinish?.(deleted !== null)
  }
}
