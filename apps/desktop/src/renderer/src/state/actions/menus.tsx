/**
 * Context menus for the objects in the left panel and on the commit graph:
 * branches, remote branches, tags, stashes, remotes and commits.
 */
import type { Branch, Remote, Sha, Stash, Tag } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { Cherry, ExternalLink, GitBranch, GitCompareArrows, GitPullRequest, MessageSquarePlus, Pin, PinOff, RotateCcw, Sparkles, Star, StarOff, Trash2, Undo2 } from 'lucide-react'
import type { RepoState } from '@renderer/state/repoStore'
import { addBranchToChat, addCommitsToChat, addTagToChat, explainBranchChanges, explainTagChanges } from '@renderer/state/actions/chatContext'
import { openBranchCompare, promptCompareBranches } from '@renderer/state/actions/compare'
import { addRemote, defaultRemote, editRemote, fetch, openRemoteInBrowser, pullBranch, pullWorktreeBranch, remoteWebUrl, removeRemote } from '@renderer/state/actions/remote'
import { hideRef, showRef, soloRef, unsoloRef } from '@renderer/state/actions/refVisibility'
import { pinRef, unpinRef } from '@renderer/state/actions/pinnedRefs'
import { isPinned } from '@renderer/state/pinnedRefs'
import { covers, stashRef } from '@renderer/state/refVisibility'
import { githubSlug } from '@shared/github'
import { branchPage, commitPage, tagPage } from '@shared/remotePages'
import { addWorktreeAt, addWorktreeFromBranch, openWorktree, removeWorktree, removeWorktreeAndDeleteBranch } from '@renderer/state/actions/worktrees'
import { samePath } from '@renderer/util/paths'
import { forkOnGitHub, publishToGitHub, pushAndCreatePullRequest } from '@renderer/state/actions/github'
import { applyPatchFile, savePatch } from '@renderer/state/actions/patches'
import { forgeOf } from '@renderer/state/forge'
import { squashPlan } from '@renderer/util/squash'
import { orderCommitShas } from '@renderer/util/commits'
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
  canRewrite,
  createTag,
  currentBranch,
  deleteBranch,
  deleteTag,
  fastForward,
  fastForwardTag,
  forcePush,
  forcePushBranch,
  mergeDialog,
  openBranchCleanup,
  pull,
  push,
  pushBranch,
  pushTags,
  rebaseOnto,
  renameBranch,
  resetTo,
  revertCommits,
  rewriteCommit,
  setDefaultBranchOverride,
  setUpstream,
  squashCommits,
  startRebase,
  stashApply,
  stashDrop,
  editStashMessage,
} from '@renderer/state/actions'

/**
 * Menu for a commit row; `selected` includes it when several rows are
 * selected. What only makes sense for another commit than HEAD is left out on HEAD itself,
 * and what rewrites a commit only shows on the current branch's own line of commits.
 */
export async function openCommitMenu(
  store: StoreApi<RepoState>,
  sha: Sha,
  event: { clientX: number; clientY: number },
  selected: readonly Sha[] = [sha],
): Promise<void> {
  const state = store.getState()
  const multi = selected.length > 1

  if (multi) {
    const shas = orderCommitShas(state.commits, selected)
    openMenuAt(event.clientX, event.clientY, [
      { label: `Cherry-pick ${selected.length} commits`, icon: <Cherry />, onSelect: () => void cherryPick(store, selected) },
      { label: `Revert ${selected.length} commits`, icon: <RotateCcw />, onSelect: () => void revertCommits(store, selected) },
      // Only a straight, consecutive line of commits below HEAD can be squashed: see `squashPlan`.
      { label: `Squash ${selected.length} commits`, disabled: squashPlan(state, selected) === null, onSelect: () => void squashCommits(store, selected) },
      { type: 'separator' },
      { label: 'Add to chat', icon: <MessageSquarePlus />, onSelect: () => addCommitsToChat(store, shas) },
      { type: 'separator' },
      { label: `Copy ${shas.length} commit shas`, onSelect: () => void copyText(shas.join('\n'), `${shas.length} commit shas`) },
    ])
    return
  }

  const remote = state.remotes.find((item) => item.isDefault) ?? state.remotes[0]
  const remotePage = remote ? commitPage(remote.fetchUrl ?? remote.pushUrl ?? '', sha) : null

  const items: MenuItem[] = [
    ...commitActions(store, sha),
    { type: 'separator' },
    { label: 'Add to chat', icon: <MessageSquarePlus />, onSelect: () => addCommitsToChat(store, [sha]) },
    { type: 'separator' },
    { label: 'Copy commit sha', onSelect: () => void copyText(sha, 'Commit sha') },
    ...(remote && remotePage ? [{ label: `Copy link to this commit on remote: ${remote.name}`, onSelect: () => void copyText(remotePage, 'Link to the commit') }] : []),
    ...linkItems(store, { commit: sha }, 'commit'),
    { label: 'Create patch from commit…', onSelect: () => void savePatch(store, sha) },
    { type: 'separator' },
    { label: 'Compare commit against working directory', onSelect: () => compareWithWorkingDirectory(store, sha) },
    { type: 'separator' },
    ...tagItems(store, sha),
  ]
  openMenuAt(event.clientX, event.clientY, tidy(items))
}

/**
 * What can be done with one commit: check it out or start from it, move the current branch to it,
 * and change it where it is on the current branch. Shared by its row's menu and its branches' menus.
 */
function commitActions(store: StoreApi<RepoState>, sha: Sha, options: { includeRebase?: boolean; worktreeFromBranch?: Branch } = {}): MenuItem[] {
  const state = store.getState()
  const branch = currentBranch(store) ?? 'HEAD'
  const head = state.status?.head
  const isHead = head !== undefined && head.type !== 'unborn' && head.sha === sha
  return [
    { label: 'Checkout this commit', onSelect: () => void checkout(store, sha) },
    { type: 'separator' },
    ...(options.worktreeFromBranch
      ? [{ label: `Create worktree from ${options.worktreeFromBranch.name}…`, onSelect: () => void addWorktreeFromBranch(store, options.worktreeFromBranch!) }]
      : []),
    { label: 'Create worktree from this commit…', onSelect: () => void addWorktreeAt(store, sha) },
    { type: 'separator' },
    { label: 'Create branch here…', icon: <GitBranch />, onSelect: () => void createBranch(store, { sha }) },
    ...(isHead ? [] : [{ label: 'Cherry-pick commit', icon: <Cherry />, onSelect: () => void cherryPick(store, [sha]) }]),
    ...(isHead
      ? []
      : [
          ...(options.includeRebase === false ? [] : [{ label: `Rebase ${branch} onto this commit…`, onSelect: () => void startRebase(store, sha) }]),
          resetItem(store, sha, branch),
        ]),
    ...(canRewrite(store, sha, 'reword') ? [{ label: 'Edit commit message…', onSelect: () => void rewriteCommit(store, sha, 'reword') }] : []),
    { label: 'Revert commit', icon: <RotateCcw />, onSelect: () => void revertCommits(store, [sha]) },
    { type: 'separator' },
    ...(canRewrite(store, sha, 'drop') ? [{ label: 'Drop commit…', danger: true, onSelect: () => void rewriteCommit(store, sha, 'drop') }] : []),
    ...(canRewrite(store, sha, 'moveDown') ? [{ label: 'Move commit down', onSelect: () => void rewriteCommit(store, sha, 'moveDown') }] : []),
  ]
}

/** Tag a commit, lightly or with a message. */
function tagItems(store: StoreApi<RepoState>, sha: Sha): MenuItem[] {
  return [
    { label: 'Create tag here…', onSelect: () => void createTag(store, { sha, annotated: false }) },
    { label: 'Create annotated tag here…', onSelect: () => void createTag(store, { sha, annotated: true }) },
  ]
}

/** A menu without separators at its ends or next to each other, as leaving out what does not apply can leave them. */
export function tidy(items: readonly MenuItem[]): MenuItem[] {
  const kept: MenuItem[] = []
  for (const item of items) {
    if (item.type === 'separator' && (kept.length === 0 || kept.at(-1)?.type === 'separator')) continue
    kept.push(item)
  }
  while (kept.at(-1)?.type === 'separator') kept.pop()
  return kept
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

/** Show every change in the working directory since a commit or branch, committed since or not. */
export function compareWithWorkingDirectory(store: StoreApi<RepoState>, sha: Sha, label?: string): void {
  store.getState().openView({ kind: 'diff', target: { kind: 'againstWorktree', sha, ...(label ? { label } : {}) } })
}

/** Compare a branch against the current branch, any chosen branch, or the working directory. */
function branchCompareItems(store: StoreApi<RepoState>, branch: Branch): MenuItem[] {
  const current = currentBranch(store)
  return [
    ...(!branch.isCurrent && current
      ? [{ label: `Compare with ${current}`, icon: <GitCompareArrows />, onSelect: () => openBranchCompare(store, current, branch.name) }]
      : []),
    { label: 'Compare with…', icon: <GitCompareArrows />, onSelect: () => void promptCompareBranches(store, branch.name) },
    { label: 'Compare with working directory', onSelect: () => compareWithWorkingDirectory(store, branch.sha, branch.name) },
    { label: `Clean up branches merged into ${branch.name}…`, icon: <Trash2 />, onSelect: () => openBranchCleanup(store, branch.name) },
  ]
}

/**
 * Pin to Left, Hide and Solo for a ref by its full name, from the left panel or from its label in the graph.
 * While something is soloed the other refs are out of the graph already, so they are offered Solo.
 */
function visibilityMenu(store: StoreApi<RepoState>, name: string, options: { pin?: boolean } = {}): MenuItem[] {
  const state = store.getState()
  const { hidden, solo } = state.refVisibility
  const soloed = covers(solo, name)
  const pinned = options.pin ? isPinned(state.pinnedRefs, name) : false
  return [
    { type: 'separator' },
    ...(options.pin
      ? [
          {
            label: pinned ? 'Unpin from Left' : 'Pin to Left',
            icon: pinned ? <PinOff /> : <Pin />,
            onSelect: () => (pinned ? unpinRef : pinRef)(store, name),
          },
        ]
      : []),
    ...(covers(hidden, name)
      ? [{ label: 'Show in graph', onSelect: () => showRef(store, name) }]
      : solo.length > 0
        ? []
        : [{ label: 'Hide', onSelect: () => hideRef(store, name) }]),
    { label: soloed ? 'Un-solo' : 'Solo', onSelect: () => (soloed ? unsoloRef : soloRef)(store, name) },
  ]
}

/** Web links to a branch and its tip commit on the hosting service, where the remote's address names one. */
function remoteWebLinkItems(store: StoreApi<RepoState>, branch: Branch): MenuItem[] {
  const { remotes } = store.getState()
  const items: MenuItem[] = []
  let commitRemote: Remote | undefined

  if (branch.isRemote) {
    const remote = remotes.find((item) => item.name === branch.remote)
    commitRemote = remote
    const url = remote?.fetchUrl ?? remote?.pushUrl ?? ''
    const page = url ? branchPage(url, branch.shortName) : null
    if (page) {
      items.push({ label: `Copy link to branch: ${branch.name}`, onSelect: () => void copyText(page, 'Link to the branch') })
    }
  } else {
    if (branch.upstream) {
      const slash = branch.upstream.indexOf('/')
      const remoteName = slash > 0 ? branch.upstream.slice(0, slash) : ''
      const shortName = slash > 0 ? branch.upstream.slice(slash + 1) : ''
      const upstreamRemote = remotes.find((item) => item.name === remoteName)
      commitRemote = upstreamRemote
      const url = upstreamRemote?.fetchUrl ?? upstreamRemote?.pushUrl ?? ''
      const page = url && shortName ? branchPage(url, shortName) : null
      if (page) {
        items.push({ label: `Copy link to branch: ${branch.upstream}`, onSelect: () => void copyText(page, 'Link to the branch') })
      }
    }
    commitRemote ??= remotes.find((item) => item.isDefault) ?? remotes[0]
  }

  const commitUrl = commitRemote ? commitPage(commitRemote.fetchUrl ?? commitRemote.pushUrl ?? '', branch.sha) : null
  if (commitRemote && commitUrl) {
    items.push({ label: `Copy link to this commit on remote: ${commitRemote.name}`, onSelect: () => void copyText(commitUrl, 'Link to the commit') })
  }
  return items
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

/** Point a local branch's upstream at a remote branch, or at none. */
function upstreamItems(store: StoreApi<RepoState>, branch: Branch): MenuItem[] {
  const remoteBranches = store.getState().branches.filter((item) => item.isRemote)
  if (remoteBranches.length === 0) return []
  return [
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
}

/** Push a local branch and start a pull request of it, where the repository is on a service that has them. */
async function pullRequestItems(store: StoreApi<RepoState>, branch: Branch): Promise<MenuItem[]> {
  if (store.getState().remotes.length === 0) return []
  const forge = await forgeOf(store.getState().path).catch(() => null)
  if (!forge) return []
  return [
    {
      label: `Push ${branch.name} and start a ${forge.words.one}…`,
      icon: <GitPullRequest />,
      onSelect: () => void pushAndCreatePullRequest(store, branch.name),
    },
  ]
}

/** Set or clear the per-repository default branch override (`opengit.defaultBranch`). */
function defaultBranchMenuItems(store: StoreApi<RepoState>, branch: Branch): MenuItem[] {
  const isOverride = store.getState().defaultBranchOverride === branch.shortName
  if (isOverride) {
    return [
      {
        label: 'Clear default branch override',
        icon: <StarOff />,
        onSelect: () => void setDefaultBranchOverride(store, null),
      },
    ]
  }
  return [
    {
      label: 'Set as default branch',
      icon: <Star />,
      onSelect: () => void setDefaultBranchOverride(store, branch.shortName),
    },
  ]
}

/**
 * Menu for a local branch: what to do with the branch, and with the commit at its tip.
 * The current branch is pulled and pushed as the toolbar does it; another is checked out,
 * or merged or rebased with the current one. A branch checked out in a linked worktree
 * offers its worktree actions (open, remove, or remove and delete branch) instead of checkout/delete.
 */
export async function localBranchMenu(store: StoreApi<RepoState>, branch: Branch): Promise<MenuItem[]> {
  const state = store.getState()
  const current = currentBranch(store)
  const currentBranchState = state.branches.find((item) => item.isLocal && item.isCurrent)
  const upstreamBranch = branch.upstream ? state.branches.find((item) => item.name === branch.upstream) : undefined
  const worktree = state.worktrees.find((item) => !item.isBare && item.branch === branch.name)
  const otherWorktree = worktree && !samePath(worktree.path, state.path) ? worktree : undefined
  const linkedWorktree = worktree && !worktree.isMain ? worktree : undefined
  const [currentCanMove, branchCanMoveToCurrent, canMoveToUpstream, pullRequest] = await Promise.all([
    !branch.isCurrent && current && currentBranchState && branch.sha !== currentBranchState.sha ? canFastForward(store, current, branch.sha) : false,
    !branch.isCurrent && current && currentBranchState && branch.sha !== currentBranchState.sha ? canFastForward(store, branch.name, currentBranchState.sha) : false,
    !branch.isCurrent && branch.behind > 0 && upstreamBranch ? canFastForward(store, branch.name, upstreamBranch.sha) : false,
    pullRequestItems(store, branch),
  ])
  const fastForwardItems: MenuItem[] =
    current && currentCanMove
      ? [{ label: `Fast-forward ${current} to ${branch.name}`, onSelect: () => void fastForward(store, current, branch.sha) }]
      : current && currentBranchState && branchCanMoveToCurrent
        ? [{ label: `Fast-forward ${branch.name} to ${current}`, onSelect: () => void fastForward(store, branch.name, currentBranchState.sha, otherWorktree?.path) }]
        : []
  const integrationItems: MenuItem[] = current
    ? [
        ...fastForwardItems,
        { label: `Merge ${branch.name} into ${current}…`, onSelect: () => void mergeDialog(store, branch.name) },
        { label: `Rebase ${current} onto ${branch.name}…`, onSelect: () => void startRebase(store, branch.sha) },
      ]
    : []
  const branchItems: MenuItem[] = branch.isCurrent
    ? [
        { label: 'Pull', onSelect: () => void pull(store) },
        { label: 'Push', onSelect: () => void push(store) },
        { label: 'Force push…', danger: true, onSelect: () => void forcePush(store) },
        ...upstreamItems(store, branch),
      ]
    : otherWorktree
      ? [
          { label: 'Pull', onSelect: () => void pullWorktreeBranch(store, branch.name, otherWorktree) },
          { label: 'Push', onSelect: () => void pushBranch(store, branch.name) },
          { label: 'Force push…', danger: true, onSelect: () => void forcePushBranch(store, branch.name) },
          ...(upstreamBranch && canMoveToUpstream
            ? [{ label: `Fast-forward from ${branch.upstream}`, onSelect: () => void fastForward(store, branch.name, upstreamBranch.sha, otherWorktree.path) }]
            : []),
          ...upstreamItems(store, branch),
          { type: 'separator' },
          ...integrationItems,
          { type: 'separator' },
          { label: `Open worktree from ${branch.name}`, onSelect: () => openWorktree(otherWorktree) },
        ]
      : [
          { label: 'Checkout', onSelect: () => void checkout(store, branch.name) },
          ...integrationItems,
          { type: 'separator' },
          { label: 'Push', onSelect: () => void pushBranch(store, branch.name) },
          { label: 'Force push…', danger: true, onSelect: () => void forcePushBranch(store, branch.name) },
          ...(upstreamBranch && canMoveToUpstream
            ? [{ label: `Fast-forward from ${branch.upstream}`, onSelect: () => void fastForward(store, branch.name, upstreamBranch.sha) }]
            : []),
          ...upstreamItems(store, branch),
        ]
  return tidy([
    ...branchItems,
    ...(otherWorktree ? [] : [{ type: 'separator' as const }]),
    ...commitActions(store, branch.sha, { includeRebase: !current, worktreeFromBranch: !worktree ? branch : undefined }),
    { type: 'separator' },
    ...branchCompareItems(store, branch),
    { type: 'separator' },
    { label: 'Add to chat', icon: <MessageSquarePlus />, onSelect: () => addBranchToChat(store, branch) },
    { label: 'Explain branch changes…', icon: <Sparkles />, onSelect: () => explainBranchChanges(store, branch) },
    ...pullRequest,
    { type: 'separator' },
    ...defaultBranchMenuItems(store, branch),
    { type: 'separator' },
    { label: 'Apply patch…', onSelect: () => void applyPatchFile(store) },
    { label: 'Rename branch…', onSelect: () => void renameBranch(store, branch.name) },
    ...(linkedWorktree
      ? [
          { label: 'Remove this worktree…', danger: true, onSelect: () => void removeWorktree(store, linkedWorktree) },
          { label: 'Remove worktree and delete branch…', danger: true, onSelect: () => void removeWorktreeAndDeleteBranch(store, linkedWorktree, branch.name) },
        ]
      : branch.isCurrent || otherWorktree
        ? [{ label: 'Delete branch…', disabled: true }]
        : [{ label: 'Delete branch…', danger: true, onSelect: () => void deleteBranch(store, branch.name) }]),
    ...finishItem(store, branch),
    { type: 'separator' },
    { label: 'Copy branch name', onSelect: () => void copyText(branch.name, 'Branch name') },
    { label: 'Copy commit sha', onSelect: () => void copyText(branch.sha, 'Commit sha') },
    ...remoteWebLinkItems(store, branch),
    ...linkItems(store, { branch: branch.name }, 'branch'),
    { label: 'Create patch from commit…', onSelect: () => void savePatch(store, branch.sha) },
    ...visibilityMenu(store, `refs/heads/${branch.name}`, { pin: true }),
    { type: 'separator' },
    ...tagItems(store, branch.sha),
  ])
}

/** Menu for a remote-tracking branch such as `origin/main`. */
export async function remoteBranchMenu(store: StoreApi<RepoState>, branch: Branch): Promise<MenuItem[]> {
  const current = currentBranch(store)
  const local = store.getState().branches.find((item) => item.isLocal && item.name === branch.shortName)
  const localCanMove = local && local.sha !== branch.sha ? await canFastForward(store, local.name, branch.sha) : false
  return tidy([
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
    ...commitActions(store, branch.sha, { includeRebase: !current, worktreeFromBranch: branch }),
    { type: 'separator' },
    ...branchCompareItems(store, branch),
    { type: 'separator' },
    { label: 'Add to chat', icon: <MessageSquarePlus />, onSelect: () => addBranchToChat(store, branch) },
    { label: 'Explain branch changes…', icon: <Sparkles />, onSelect: () => explainBranchChanges(store, branch) },
    { type: 'separator' },
    ...defaultBranchMenuItems(store, branch),
    { type: 'separator' },
    { label: 'Delete on remote…', danger: true, onSelect: () => void deleteBranch(store, branch.name) },
    { type: 'separator' },
    { label: 'Copy branch name', onSelect: () => void copyText(branch.name, 'Branch name') },
    { label: 'Copy commit sha', onSelect: () => void copyText(branch.sha, 'Commit sha') },
    ...remoteWebLinkItems(store, branch),
    ...linkItems(store, { branch: branch.shortName }, 'branch'),
    { label: 'Create patch from commit…', onSelect: () => void savePatch(store, branch.sha) },
    ...visibilityMenu(store, `refs/remotes/${branch.name}`, { pin: true }),
    { type: 'separator' },
    ...tagItems(store, branch.sha),
  ])
}

/** Menu for a tag, in the left panel or on its label in the graph. */
export async function tagMenu(store: StoreApi<RepoState>, tag: Tag): Promise<MenuItem[]> {
  const state = store.getState()
  const current = currentBranch(store)
  const branch = current ?? 'HEAD'
  const remote = defaultRemote(store)
  const remoteObj = remote ? state.remotes.find((item) => item.name === remote) : undefined
  const remoteUrl = remoteObj ? (remoteObj.fetchUrl ?? remoteObj.pushUrl ?? '') : ''
  const remoteTagUrl = remoteUrl ? tagPage(remoteUrl, tag.name) : null
  const remoteCommitUrl = remoteUrl ? commitPage(remoteUrl, tag.sha) : null
  const head = state.status?.head
  const isHead = head !== undefined && head.type !== 'unborn' && head.sha === tag.sha
  const currentBranchState = state.branches.find((item) => item.isLocal && item.isCurrent)
  const canCheckFastForward = Boolean(current && currentBranchState && currentBranchState.sha !== tag.sha)
  const [currentCanMove, tagCanMoveToCurrent] = await Promise.all([
    canCheckFastForward ? canFastForward(store, current!, tag.sha) : false,
    canCheckFastForward ? canFastForward(store, tag.sha, currentBranchState!.sha) : false,
  ])
  const fastForwardItems: MenuItem[] =
    current && currentCanMove
      ? [{ label: `Fast-forward ${current} to ${tag.name}`, onSelect: () => void fastForward(store, current, tag.sha) }]
      : current && currentBranchState && tagCanMoveToCurrent
        ? [{ label: `Fast-forward ${tag.name} to ${current}`, onSelect: () => void fastForwardTag(store, tag, currentBranchState.sha, current) }]
        : []
  return tidy([
    ...(remote ? [{ label: `Push ${tag.name} to ${remote}`, onSelect: () => void pushTags(store, [tag.name]) }, { type: 'separator' as const }] : []),
    ...fastForwardItems,
    ...(current && !isHead
      ? [
          { label: `Merge ${tag.name} into ${current}…`, onSelect: () => void mergeDialog(store, tag.name) },
          { label: `Rebase ${current} onto ${tag.name}`, onSelect: () => void rebaseOnto(store, tag.sha) },
          { label: `Interactive rebase ${current} onto ${tag.name}…`, onSelect: () => void startRebase(store, tag.sha) },
          { type: 'separator' as const },
        ]
      : []),
    { label: 'View commit', onSelect: () => void viewCommit(store, tag.sha) },
    { label: 'Checkout tag (detached HEAD)', onSelect: () => void checkout(store, tag.name) },
    { label: 'Create worktree from this tag…', onSelect: () => void addWorktreeAt(store, tag.sha) },
    { type: 'separator' },
    { label: 'Add to chat', icon: <MessageSquarePlus />, onSelect: () => addTagToChat(store, tag) },
    { label: 'Explain tag changes…', icon: <Sparkles />, onSelect: () => explainTagChanges(store, tag) },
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
    ...(remoteObj && remoteTagUrl ? [{ label: `Copy link to tag on remote: ${remoteObj.name}`, onSelect: () => void copyText(remoteTagUrl, 'Link to the tag') }] : []),
    ...(remoteObj && remoteCommitUrl
      ? [{ label: `Copy link to this commit on remote: ${remoteObj.name}`, onSelect: () => void copyText(remoteCommitUrl, 'Link to the commit') }]
      : []),
    ...linkItems(store, { tag: tag.name }, 'tag'),
    { label: 'Create patch from commit…', onSelect: () => void savePatch(store, tag.sha) },
    ...visibilityMenu(store, `refs/tags/${tag.name}`),
  ])
}

/** Menu for a stash entry. */
export function stashMenu(store: StoreApi<RepoState>, stash: Stash): MenuItem[] {
  const { hidden } = store.getState().refVisibility
  const refName = stashRef(stash)
  const isHidden = covers(hidden, refName)
  return tidy([
    { label: 'Apply Stash', onSelect: () => void stashApply(store, stash.index) },
    { label: 'Pop Stash', onSelect: () => void stashApply(store, stash.index, { pop: true }) },
    { label: 'Delete Stash', danger: true, onSelect: () => void stashDrop(store, stash.index) },
    { type: 'separator' },
    { label: 'Edit stash message', onSelect: () => void editStashMessage(store, stash.index) },
    { type: 'separator' },
    isHidden
      ? { label: 'Show in graph', onSelect: () => showRef(store, refName) }
      : { label: 'Hide', onSelect: () => hideRef(store, refName) },
  ])
}

/** Menu for a remote, e.g. `origin`. */
export function remoteMenu(store: StoreApi<RepoState>, remote: Remote): MenuItem[] {
  const current = currentBranch(store)
  const webUrl = remoteWebUrl(remote)
  return tidy([
    { label: `Fetch ${remote.name}`, onSelect: () => void fetch(store, { remote: remote.name }) },
    ...(current ? [{ label: 'Pull', onSelect: () => void pull(store) }] : []),
    ...(current ? [{ label: 'Push', onSelect: () => void push(store) }] : []),
    ...(webUrl
      ? [
          { type: 'separator' as const },
          { label: 'Open in browser', icon: <ExternalLink />, onSelect: () => void openRemoteInBrowser(remote) },
        ]
      : []),
    { type: 'separator' },
    { label: `Edit ${remote.name}…`, onSelect: () => void editRemote(store, remote.name) },
    { label: `Remove ${remote.name}…`, danger: true, onSelect: () => void removeRemote(store, remote.name) },
    ...(remote.fetchUrl && githubSlug(remote.fetchUrl) ? [{ label: 'Fork on GitHub…', onSelect: () => void forkOnGitHub(store, remote) }] : []),
    ...visibilityMenu(store, `refs/remotes/${remote.name}`),
    { type: 'separator' },
    { label: 'Add remote…', onSelect: () => void addRemote(store) },
    { label: 'Publish to GitHub…', onSelect: () => void publishToGitHub(store) },
  ])
}

/** Go to a commit in the graph, and show it in the right panel. */
export function viewCommit(store: StoreApi<RepoState>, sha: Sha): void {
  store.getState().showCommit(sha)
}
