/**
 * Context menus for the objects in the left panel and on the commit graph:
 * branches, remote branches, tags, stashes, remotes and commits.
 */
import type { Branch, Remote, Sha, Stash, Tag } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { Cherry, GitBranch, RotateCcw, Undo2 } from 'lucide-react'
import type { RepoState } from '@renderer/state/repoStore'
import { addRemote, defaultRemote, editRemote, fetch, pullBranch, removeRemote } from '@renderer/state/actions/remote'
import { hideRef, showRef, soloRef, unsoloRef } from '@renderer/state/actions/refVisibility'
import { covers, stashRef } from '@renderer/state/refVisibility'
import { githubSlug } from '@shared/github'
import { commitPage } from '@shared/remotePages'
import { addWorktreeAt } from '@renderer/state/actions/worktrees'
import { forkOnGitHub, publishToGitHub } from '@renderer/state/actions/github'
import { squashPlan } from '@renderer/util/squash'
import { copyRepoLink, remoteAddress } from '@renderer/state/actions/links'
import { finishGitflow } from '@renderer/state/actions/gitflow'
import { gitflowKindOf } from '@opengit/core'
import { openMenuAt, type MenuItem } from '@renderer/state/uiStore'
import { api } from '@renderer/api/client'
import {
  cherryPick,
  checkout,
  copyText,
  createBranch,
  annotateTag,
  createTag,
  currentBranch,
  deleteBranch,
  deleteTag,
  fastForward,
  mergeDialog,
  pull,
  push,
  pushBranch,
  pushTags,
  renameBranch,
  resetTo,
  revertCommits,
  setUpstream,
  squashCommits,
  startRebase,
  stashApply,
  stashDrop,
  viewStash,
} from '@renderer/state/actions'

/**
 * Menu for a commit row; `selected` includes it when several rows are
 * selected. What only makes sense for another commit than HEAD is left out on HEAD itself.
 */
export async function openCommitMenu(
  store: StoreApi<RepoState>,
  sha: Sha,
  event: { clientX: number; clientY: number },
  selected: readonly Sha[] = [sha],
): Promise<void> {
  const state = store.getState()
  const branch = currentBranch(store) ?? 'HEAD'
  const multi = selected.length > 1
  const head = state.status?.head
  const isHead = head !== undefined && head.type !== 'unborn' && head.sha === sha

  if (multi) {
    openMenuAt(event.clientX, event.clientY, [
      { label: `Cherry-pick ${selected.length} commits`, icon: <Cherry />, onSelect: () => void cherryPick(store, selected) },
      { label: `Revert ${selected.length} commits`, icon: <RotateCcw />, onSelect: () => void revertCommits(store, selected) },
      // Only a straight, consecutive line of commits below HEAD can be squashed: see `squashPlan`.
      { label: `Squash ${selected.length} commits`, disabled: squashPlan(state, selected) === null, onSelect: () => void squashCommits(store, selected) },
    ])
    return
  }

  const remote = state.remotes.find((item) => item.isDefault) ?? state.remotes[0]
  const remotePage = remote ? commitPage(remote.fetchUrl ?? remote.pushUrl ?? '', sha) : null

  const items: MenuItem[] = [
    { label: 'Checkout this commit', onSelect: () => void checkout(store, sha) },
    { type: 'separator' },
    { label: 'Create worktree from this commit…', onSelect: () => void addWorktreeAt(store, sha) },
    { type: 'separator' },
    { label: 'Create branch here…', icon: <GitBranch />, onSelect: () => void createBranch(store, { sha }) },
    ...(isHead ? [] : [{ label: 'Cherry-pick commit', icon: <Cherry />, onSelect: () => void cherryPick(store, [sha]) }]),
    ...(isHead ? [] : [{ label: `Rebase ${branch} onto this commit…`, onSelect: () => void startRebase(store, sha) }, resetItem(store, sha, branch)]),
    { label: 'Revert commit', icon: <RotateCcw />, onSelect: () => void revertCommits(store, [sha]) },
    { type: 'separator' },
    { label: 'Copy commit sha', onSelect: () => void copyText(sha, 'Commit sha') },
    ...(remote && remotePage ? [{ label: `Copy link to this commit on remote: ${remote.name}`, onSelect: () => void copyText(remotePage, 'Link to the commit') }] : []),
    ...linkItems(store, { commit: sha }, 'commit'),
    { type: 'separator' },
    { label: 'Compare commit against working directory', onSelect: () => compareWithWorkingDirectory(store, sha) },
    { type: 'separator' },
    { label: 'Create tag here…', onSelect: () => void createTag(store, { sha, annotated: false }) },
    { label: 'Create annotated tag here…', onSelect: () => void createTag(store, { sha, annotated: true }) },
  ]
  openMenuAt(event.clientX, event.clientY, items)
}

/** Reset the current branch to a commit, with a submenu for how much of the work to keep. */
function resetItem(store: StoreApi<RepoState>, sha: Sha, branch: string): MenuItem {
  return {
    label: `Reset ${branch} to this commit`,
    icon: <Undo2 />,
    submenu: [
      { label: 'Soft - keep all changes', onSelect: () => void resetTo(store, sha, 'soft') },
      { label: 'Mixed - keep working copy but reset index', onSelect: () => void resetTo(store, sha, 'mixed') },
      { label: 'Hard - discard all changes', danger: true, onSelect: () => void resetTo(store, sha, 'hard') },
    ],
  }
}

/** Show every change in the working directory since a commit, committed since or not. */
export function compareWithWorkingDirectory(store: StoreApi<RepoState>, sha: Sha): void {
  store.getState().openView({ kind: 'diff', target: { kind: 'againstWorktree', sha } })
}

/**
 * Hide and Solo for a ref by its full name, from the left panel or from its label in the graph.
 * While something is soloed the other refs are out of the graph already, so they are offered Solo.
 */
function visibilityMenu(store: StoreApi<RepoState>, name: string): MenuItem[] {
  const { hidden, solo } = store.getState().refVisibility
  const soloed = covers(solo, name)
  return [
    { type: 'separator' },
    ...(covers(hidden, name)
      ? [{ label: 'Show in graph', onSelect: () => showRef(store, name) }]
      : solo.length > 0
        ? []
        : [{ label: 'Hide', onSelect: () => hideRef(store, name) }]),
    { label: soloed ? 'Un-solo' : 'Solo', onSelect: () => (soloed ? unsoloRef : soloRef)(store, name) },
  ]
}

/** The link to a commit, a branch or a tag, when the repository has an address to link to. */
function linkItems(store: StoreApi<RepoState>, target: Parameters<typeof copyRepoLink>[1], what: string): MenuItem[] {
  return remoteAddress(store) ? [{ label: `Copy link to the ${what}`, onSelect: () => copyRepoLink(store, target, what) }] : []
}

/** Finish a Gitflow branch, when the branch is one. */
function finishItem(store: StoreApi<RepoState>, branch: Branch): MenuItem[] {
  const config = store.getState().gitflow
  return config && gitflowKindOf(config, branch.name) ? [{ label: `Finish ${branch.name}…`, onSelect: () => void finishGitflow(store, branch.name) }] : []
}

/** True when git can move `branch` forward to `to`; a branch ahead of or diverged from `to` cannot. */
function canFastForward(store: StoreApi<RepoState>, branch: string, to: Sha): Promise<boolean> {
  return api.git.canFastForward(store.getState().path, branch, to).catch(() => false)
}

/** Menu for a local branch. */
export async function localBranchMenu(store: StoreApi<RepoState>, branch: Branch): Promise<MenuItem[]> {
  const state = store.getState()
  const current = currentBranch(store)
  if (branch.isCurrent) {
    return [
      { label: 'Pull', onSelect: () => void pull(store) },
      { label: 'Push', onSelect: () => void push(store) },
      { type: 'separator' },
      { label: 'Rename branch…', onSelect: () => void renameBranch(store, branch.name) },
      { label: 'Delete branch…', disabled: true },
      ...finishItem(store, branch),
      { type: 'separator' },
      { label: 'Copy branch name', onSelect: () => void copyText(branch.name, 'Branch name') },
      ...linkItems(store, { branch: branch.name }, 'branch'),
      ...visibilityMenu(store, `refs/heads/${branch.name}`),
    ]
  }

  const currentBranchState = state.branches.find((item) => item.isLocal && item.isCurrent)
  const remoteBranches = state.branches.filter((item) => item.isRemote)
  const upstreamBranch = branch.upstream ? state.branches.find((item) => item.name === branch.upstream) : undefined
  const [currentCanMove, canMoveToUpstream] = await Promise.all([
    current && currentBranchState && branch.sha !== currentBranchState.sha ? canFastForward(store, current, branch.sha) : false,
    branch.behind > 0 && upstreamBranch ? canFastForward(store, branch.name, upstreamBranch.sha) : false,
  ])
  return [
    { label: 'Checkout', onSelect: () => void checkout(store, branch.name) },
    ...(current && currentCanMove
      ? [{ label: `Fast-forward ${current} to ${branch.name}`, onSelect: () => void fastForward(store, current, branch.sha) }]
      : []),
    ...(current
      ? [
          { label: `Merge ${branch.name} into ${current}…`, onSelect: () => void mergeDialog(store, branch.name) },
          { label: `Rebase ${current} onto ${branch.name}…`, onSelect: () => void startRebase(store, branch.sha) },
        ]
      : []),
    { type: 'separator' },
    { label: 'Push', onSelect: () => void pushBranch(store, branch.name) },
    ...(upstreamBranch && canMoveToUpstream
      ? [{ label: `Fast-forward from ${branch.upstream}`, onSelect: () => void fastForward(store, branch.name, upstreamBranch.sha) }]
      : []),
    ...(remoteBranches.length > 0
      ? [
          {
            label: 'Set upstream',
            submenu: remoteBranches.map((remoteBranch) => ({
              label: remoteBranch.name,
              checked: branch.upstream === remoteBranch.name,
              onSelect: () => void setUpstream(store, branch.name, remoteBranch.name),
            })),
          },
          ...(branch.upstream ? [{ label: 'Unset upstream', onSelect: () => void setUpstream(store, branch.name, null) }] : []),
        ]
      : []),
    { type: 'separator' },
    { label: 'Rename branch…', onSelect: () => void renameBranch(store, branch.name) },
    { label: 'Delete branch…', danger: true, onSelect: () => void deleteBranch(store, branch.name) },
    ...finishItem(store, branch),
    { type: 'separator' },
    { label: 'Copy branch name', onSelect: () => void copyText(branch.name, 'Branch name') },
    ...linkItems(store, { branch: branch.name }, 'branch'),
    ...visibilityMenu(store, `refs/heads/${branch.name}`),
  ]
}

/** Menu for a remote-tracking branch such as `origin/main`. */
export async function remoteBranchMenu(store: StoreApi<RepoState>, branch: Branch): Promise<MenuItem[]> {
  const current = currentBranch(store)
  const local = store.getState().branches.find((item) => item.isLocal && item.name === branch.shortName)
  const localCanMove = local && local.sha !== branch.sha ? await canFastForward(store, local.name, branch.sha) : false
  return [
    { label: local ? `Checkout ${local.name}` : `Checkout ${branch.name}`, onSelect: () => void checkout(store, branch.name, { createLocal: true }) },
    ...(local && localCanMove
      ? [{ label: `Fast-forward ${local.name} to ${branch.name}`, onSelect: () => void fastForward(store, local.name, branch.sha) }]
      : []),
    ...(current
      ? [
          { label: `Merge ${branch.name} into ${current}…`, onSelect: () => void mergeDialog(store, branch.name) },
          { label: `Pull ${branch.name} into ${current}…`, onSelect: () => void pullBranch(store, branch.name) },
          { label: `Rebase ${current} onto ${branch.name}…`, onSelect: () => void startRebase(store, branch.sha) },
        ]
      : []),
    { type: 'separator' },
    { label: 'Delete on remote…', danger: true, onSelect: () => void deleteBranch(store, branch.name) },
    { label: 'Copy branch name', onSelect: () => void copyText(branch.name, 'Branch name') },
    ...visibilityMenu(store, `refs/remotes/${branch.name}`),
  ]
}

/** Menu for a tag, in the left panel or on its label in the graph. */
export async function tagMenu(store: StoreApi<RepoState>, tag: Tag): Promise<MenuItem[]> {
  const state = store.getState()
  const current = currentBranch(store)
  const branch = current ?? 'HEAD'
  const remote = defaultRemote(store)
  const head = state.status?.head
  const isHead = head !== undefined && head.type !== 'unborn' && head.sha === tag.sha
  const currentBranchState = state.branches.find((item) => item.isLocal && item.isCurrent)
  const currentCanMove = current && currentBranchState && currentBranchState.sha !== tag.sha ? await canFastForward(store, current, tag.sha) : false
  return [
    ...(remote ? [{ label: `Push ${tag.name} to ${remote}`, onSelect: () => void pushTags(store, [tag.name]) }, { type: 'separator' as const }] : []),
    ...(current && currentCanMove ? [{ label: `Fast-forward ${current} to ${tag.name}`, onSelect: () => void fastForward(store, current, tag.sha) }] : []),
    ...(current && !isHead
      ? [
          { label: `Merge ${tag.name} into ${current}…`, onSelect: () => void mergeDialog(store, tag.name) },
          { label: `Rebase ${current} onto ${tag.name}…`, onSelect: () => void startRebase(store, tag.sha) },
          { type: 'separator' as const },
        ]
      : []),
    { label: 'View commit', onSelect: () => void viewCommit(store, tag.sha) },
    { label: 'Checkout tag (detached HEAD)', onSelect: () => void checkout(store, tag.name) },
    { label: 'Create worktree from this tag…', onSelect: () => void addWorktreeAt(store, tag.sha) },
    { type: 'separator' },
    { label: 'Create branch here…', icon: <GitBranch />, onSelect: () => void createBranch(store, { sha: tag.sha }) },
    ...(isHead ? [] : [{ label: 'Cherry-pick commit', icon: <Cherry />, onSelect: () => void cherryPick(store, [tag.sha]) }, resetItem(store, tag.sha, branch)]),
    { label: 'Revert commit', icon: <RotateCcw />, onSelect: () => void revertCommits(store, [tag.sha]) },
    { type: 'separator' },
    ...(tag.annotated ? [] : [{ label: `Annotate ${tag.name}…`, onSelect: () => void annotateTag(store, tag) }]),
    { label: 'Delete tag…', danger: true, onSelect: () => void deleteTag(store, tag) },
    { type: 'separator' },
    { label: 'Copy tag name', onSelect: () => void copyText(tag.name, 'Tag name') },
    { label: 'Copy commit sha', onSelect: () => void copyText(tag.sha, 'Commit sha') },
    ...linkItems(store, { tag: tag.name }, 'tag'),
    ...visibilityMenu(store, `refs/tags/${tag.name}`),
  ]
}

/** Menu for a stash entry. */
export function stashMenu(store: StoreApi<RepoState>, stash: Stash): MenuItem[] {
  const label = `stash@{${stash.index}}`
  return [
    { label: 'View changes', onSelect: () => viewStash(store, stash.index) },
    { type: 'separator' },
    { label: `Apply ${label}`, onSelect: () => void stashApply(store, stash.index) },
    { label: `Pop ${label}`, onSelect: () => void stashApply(store, stash.index, { pop: true }) },
    { label: `Drop ${label}`, danger: true, onSelect: () => void stashDrop(store, stash.index) },
    { type: 'separator' },
    { label: 'Copy message', onSelect: () => void copyText(stash.message, 'Stash message') },
    ...visibilityMenu(store, stashRef(stash)),
  ]
}

/** Menu for a remote, e.g. `origin`. */
export function remoteMenu(store: StoreApi<RepoState>, remote: Remote): MenuItem[] {
  const current = currentBranch(store)
  return [
    { label: `Fetch ${remote.name}`, onSelect: () => void fetch(store, { remote: remote.name }) },
    ...(current ? [{ label: 'Pull', onSelect: () => void pull(store) }] : []),
    ...(current ? [{ label: 'Push', onSelect: () => void push(store) }] : []),
    { type: 'separator' },
    { label: `Edit ${remote.name}…`, onSelect: () => void editRemote(store, remote.name) },
    { label: `Remove ${remote.name}…`, danger: true, onSelect: () => void removeRemote(store, remote.name) },
    ...(remote.fetchUrl && githubSlug(remote.fetchUrl) ? [{ label: 'Fork on GitHub…', onSelect: () => void forkOnGitHub(store, remote) }] : []),
    ...visibilityMenu(store, `refs/remotes/${remote.name}`),
    { type: 'separator' },
    { label: 'Add remote…', onSelect: () => void addRemote(store) },
    { label: 'Publish to GitHub…', onSelect: () => void publishToGitHub(store) },
  ]
}

/** Go to a commit in the graph, and show it in the right panel. */
export function viewCommit(store: StoreApi<RepoState>, sha: Sha): void {
  store.getState().showCommit(sha)
}
