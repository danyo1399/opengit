/** Linked worktrees: a second checkout of the repository in its own folder. */
import type { Branch, Worktree } from '@opengit/core'
import type { DeleteForCwdOptions } from '@shared/api'
import type { WorktreeRemovedEvent } from '@shared/cliAgents'
import type { SavedAgentSession } from '@shared/types'
import type { StoreApi } from 'zustand'
import { isTerminalAgentRunning } from '@shared/runningAgents'
import { runningWorktreeAgentsWarning, type RunningWorktreeAgents } from '@shared/worktreeStatus'
import { api } from '@renderer/api/client'
import { liveSessionsOf, useApp, type Tab } from '@renderer/state/appStore'
import { syncAutoModeAcrossRepo } from '@renderer/state/actions/refVisibility'
import { activeBranchForAuto, resolveAutoRefs, visibilityIncludingRef } from '@renderer/state/refVisibility'
import { reportError, runOperation } from '@renderer/state/run'
import { rebasingBranch, type RepoState } from '@renderer/state/repoStore'
import { useRunningChats } from '@renderer/state/runningAgentsStore'
import { baseName, dirName, shortSha } from '@renderer/util/format'
import { isSameOrSubpath, samePath } from '@renderer/util/paths'
import { linkedRemoteBranches, refNameError, refNameTaken, spacesToDashes, type LinkedRemoteBranch } from '@renderer/util/refs'
import { worktreeRunningAgentsWarningBody } from '@renderer/ui/BranchCard'
import { confirm } from '@renderer/ui/confirm'
import { prompt } from '@renderer/ui/prompt'
import { closeTerminal } from './terminal'

/** The main checkout's path, so git commands survive even when removing the worktree currently open. */
function mainRepoPath(state: RepoState): string {
  return state.worktrees.find((item) => item.isMain)?.path ?? state.info?.mainWorktreePath ?? state.path
}

/** Count live AI agent sessions and running built-in agent chats in `worktreePath`. */
export async function runningAgentsInWorktree(worktreePath: string): Promise<RunningWorktreeAgents> {
  const seenTabIds = new Set<string>()
  for (const [repoPath, repoStore] of Object.entries(useApp.getState().repoStores ?? {})) {
    for (const tab of repoStore.getState().terminals) {
      if (seenTabIds.has(tab.id)) continue
      if (!isSameOrSubpath(tab.cwd ?? repoPath, worktreePath)) continue
      if (isTerminalAgentRunning(tab)) seenTabIds.add(tab.id)
    }
  }

  let agentChats = 0
  const runningChats = api.chat?.listRunning ? await api.chat.listRunning().catch(() => null) : null
  if (runningChats !== null) {
    const seenChatIds = new Set<string>()
    for (const session of runningChats) {
      if (!session.busy || seenChatIds.has(session.id)) continue
      if (isSameOrSubpath(session.checkoutPath ?? session.cwd, worktreePath) || isSameOrSubpath(session.cwd, worktreePath)) {
        seenChatIds.add(session.id)
        agentChats++
      }
    }
  } else {
    for (const entry of Object.values(useRunningChats.getState().sessions)) {
      if (isSameOrSubpath(entry.checkoutPath ?? entry.cwd, worktreePath) || isSameOrSubpath(entry.cwd, worktreePath)) {
        agentChats++
      }
    }
  }

  return { agentSessions: seenTabIds.size, agentChats }
}

/** Close any terminal shells whose working directory is inside `worktreePath`, returning resumable sessions that were running there. */
export function closeWorktreeTerminals(worktreePath: string): SavedAgentSession[] {
  const closed: SavedAgentSession[] = []
  for (const [repoPath, repoStore] of Object.entries(useApp.getState().repoStores ?? {})) {
    const liveById = new Map(liveSessionsOf(repoPath, repoStore).map((session) => [session.id, session]))
    for (const tab of repoStore.getState().terminals) {
      if (!isSameOrSubpath(tab.cwd ?? repoPath, worktreePath)) continue
      const saved = liveById.get(tab.id)
      if (saved) closed.push(saved)
      closeTerminal(repoStore, tab.id)
    }
  }
  return closed
}

/** Stop any live built-in Agent Chat runs in `worktreePath` and clear them from the global running-agents store. */
export async function stopWorktreeAgentChats(worktreePath: string): Promise<void> {
  await api.chat?.stopForCwd?.(worktreePath).catch(() => undefined)
  useRunningChats.getState().clearForCwd(worktreePath)
}

/** Relocate (or drop) chats, close open tabs, and forget cached repo state associated with a removed worktree. */
export async function cleanupRemovedWorktree(worktreePath: string, options?: DeleteForCwdOptions): Promise<void> {
  await api.chat?.deleteForCwd?.(worktreePath, options).catch(() => undefined)
  useRunningChats.getState().clearForCwd(worktreePath)
  const app = useApp.getState()
  const tab = app.tabs?.find((item) => item.kind === 'repo' && samePath(item.repoPath, worktreePath))
  if (tab) app.closeTab(tab.id)
  app.forgetRepoStore?.(worktreePath)
}

/** Redirect a surviving tab for the removed worktree to the main checkout, drop its store, and refresh surviving stores. */
async function settleRemovedWorktree(
  store: StoreApi<RepoState>,
  worktreePath: string,
  mainPath: string,
  origin?: { branch?: string; worktreeName?: string },
): Promise<void> {
  const removingOriginStore = samePath(worktreePath, store.getState().path)
  const app = useApp.getState()
  const openTabForRemoved = app.tabs?.find(
    (item): item is Extract<Tab, { kind: 'repo' }> => item.kind === 'repo' && samePath(item.repoPath, worktreePath),
  )
  const commonDir = store.getState().info?.commonDir ?? openTabForRemoved?.commonDir
  if (openTabForRemoved && !samePath(mainPath, worktreePath)) {
    await app.openRepo(mainPath, { activate: false, replaceRepoPath: worktreePath })
  }
  await cleanupRemovedWorktree(worktreePath, {
    mainCwd: mainPath,
    ...(origin?.branch ? { branch: origin.branch } : {}),
    ...(origin?.worktreeName ? { worktreeName: origin.worktreeName } : {}),
  })
  const stores = new Set<StoreApi<RepoState>>()
  if (!removingOriginStore) stores.add(store)
  const postApp = useApp.getState()
  const survivingTab = commonDir
    ? postApp.tabs?.find(
        (item): item is Extract<Tab, { kind: 'repo' }> => item.kind === 'repo' && samePath(item.commonDir, commonDir),
      )
    : undefined
  for (const [openPath, openStore] of Object.entries(postApp.repoStores ?? {})) {
    if (samePath(openPath, worktreePath)) continue
    const openInfo = openStore.getState().info
    if (
      samePath(openPath, mainPath) ||
      (survivingTab && samePath(openPath, survivingTab.repoPath)) ||
      (commonDir && openInfo?.commonDir && samePath(openInfo.commonDir, commonDir)) ||
      (openInfo?.mainWorktreePath && samePath(openInfo.mainWorktreePath, mainPath))
    ) {
      stores.add(openStore)
    }
  }
  await Promise.all([...stores].map((target) => target.getState().refresh('refs')))
}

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
        filterable: true,
        filterPlaceholder: 'Filter branches…',
        options: [
          { value: '', label: 'Create a new branch' },
          ...state.branches
            .filter((branch) => branch.isLocal)
            .map((branch) => ({ value: branch.name, label: inUse.has(`refs/heads/${branch.name}`) ? `${branch.name} (already checked out)` : branch.name, disabled: inUse.has(`refs/heads/${branch.name}`) })),
        ],
      },
      { name: 'newBranch', type: 'text', label: 'New branch name', placeholder: 'feature/parallel-work', transform: spacesToDashes },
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
        transform: spacesToDashes,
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

/**
 * Add a worktree from a branch: checking out an existing local branch directly, or creating a
 * new local branch starting from a remote-tracking branch (or detaching HEAD if left empty).
 */
export async function addWorktreeFromBranch(store: StoreApi<RepoState>, branch: Branch): Promise<void> {
  const state = store.getState()
  const repoPath = state.path
  const suffix = branch.shortName.replace(/[\\/]+/g, '-')
  const defaultPath = `${dirName(repoPath)}/${baseName(repoPath)}-${suffix}`

  if (branch.isLocal) {
    await prompt({
      title: `Create a worktree from ${branch.name}`,
      description: `A worktree is another checkout of this repository in its own folder, checking out "${branch.name}".`,
      fields: [
        {
          name: 'path',
          type: 'path',
          label: 'Folder',
          value: defaultPath,
          pick: 'directory',
          pickTitle: 'Choose a folder for the worktree',
        },
      ],
      submitLabel: 'Create worktree',
      validate: (values) => (!String(values.path).trim() ? 'Choose a folder.' : undefined),
      onSubmit: async (values) => {
        const worktree = await api.git.addWorktree(repoPath, { path: String(values.path), branch: branch.name })
        await store.getState().refresh('refs')
        void useApp.getState().openRepo(worktree.path)
      },
    })
    return
  }

  const localNames = state.branches.filter((item) => item.isLocal).map((item) => item.name)
  const suggestedBranch = localNames.includes(branch.shortName) ? '' : branch.shortName
  await prompt({
    title: `Create a worktree from ${branch.name}`,
    description: `A worktree is another checkout of this repository in its own folder, starting from "${branch.name}".`,
    fields: [
      {
        name: 'path',
        type: 'path',
        label: 'Folder',
        value: defaultPath,
        pick: 'directory',
        pickTitle: 'Choose a folder for the worktree',
      },
      {
        name: 'newBranch',
        type: 'text',
        label: 'New branch name',
        value: suggestedBranch,
        placeholder: 'feature/parallel-work',
        hint: `Leave it empty to check out ${branch.name} on a detached HEAD.`,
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
      const worktree = await api.git.addWorktree(repoPath, {
        path: String(values.path),
        sha: newBranch ? branch.name : branch.sha,
        ...(newBranch ? { newBranch } : { detach: true }),
      })
      await store.getState().refresh('refs')
      void useApp.getState().openRepo(worktree.path)
    },
  })
}

/** Settle open tabs, terminals, running chats, and stores when a linked worktree is removed by the main-process runtime. */
export async function handleExternalWorktreeRemoved(event: WorktreeRemovedEvent): Promise<void> {
  const { worktreePath, repoPath: mainPath, closedTerminalIds } = event
  const closedSet = new Set(closedTerminalIds)
  const app = useApp.getState()

  for (const [repoPath, repoStore] of Object.entries(app.repoStores ?? {})) {
    for (const tab of repoStore.getState().terminals) {
      if (closedSet.has(tab.id) || isSameOrSubpath(tab.cwd ?? repoPath, worktreePath)) {
        closeTerminal(repoStore, tab.id)
      }
    }
  }
  if (app.adoptedTerminals?.length) {
    useApp.setState((state) => ({
      adoptedTerminals: state.adoptedTerminals.filter(
        (entry) => !closedSet.has(entry.tab.id) && !isSameOrSubpath(entry.tab.cwd ?? entry.repoPath, worktreePath),
      ),
    }))
  }

  useRunningChats.getState().clearForCwd(worktreePath)

  const openTabForRemoved = app.tabs?.find(
    (item): item is Extract<Tab, { kind: 'repo' }> => item.kind === 'repo' && samePath(item.repoPath, worktreePath),
  )
  const commonDir = openTabForRemoved?.commonDir ?? app.repoStores?.[worktreePath]?.getState().info?.commonDir
  if (openTabForRemoved && !samePath(mainPath, worktreePath)) {
    await app.openRepo(mainPath, { activate: false, replaceRepoPath: worktreePath })
  }
  const latestApp = useApp.getState()
  const remainingTab = latestApp.tabs?.find((item) => item.kind === 'repo' && samePath(item.repoPath, worktreePath))
  if (remainingTab) latestApp.closeTab(remainingTab.id)
  latestApp.forgetRepoStore?.(worktreePath)

  const postApp = useApp.getState()
  const storesToRefresh = new Set<StoreApi<RepoState>>()
  for (const [openPath, openStore] of Object.entries(postApp.repoStores ?? {})) {
    if (samePath(openPath, worktreePath)) continue
    const openInfo = openStore.getState().info
    if (
      samePath(openPath, mainPath) ||
      (commonDir && openInfo?.commonDir && samePath(openInfo.commonDir, commonDir)) ||
      (openInfo?.mainWorktreePath && samePath(openInfo.mainWorktreePath, mainPath))
    ) {
      storesToRefresh.add(openStore)
    }
  }
  await Promise.all([...storesToRefresh].map((target) => target.getState().refresh('refs')))
}

export async function removeWorktree(store: StoreApi<RepoState>, worktree: Worktree): Promise<boolean> {
  const runningAgents = await runningAgentsInWorktree(worktree.path)
  const warning = runningWorktreeAgentsWarning(runningAgents)
  const choice = await prompt<boolean>({
    title: `Remove the worktree "${worktree.name}"?`,
    description: 'Its folder and its checkout are deleted from this computer. The branch and its commits are kept.',
    ...(warning ? { body: worktreeRunningAgentsWarningBody(warning) } : {}),
    fields: [{ name: 'force', type: 'checkbox', label: 'Remove it even if it has uncommitted or unpushed changes', value: false }],
    danger: true,
    submitLabel: 'Remove worktree',
    onSubmit: (values) => Boolean(values.force),
  })
  if (choice === null) return false
  const state = store.getState()
  const targetRepo = mainRepoPath(state)
  const removingCurrent = samePath(worktree.path, state.path)
  const closedSessions = closeWorktreeTerminals(worktree.path)
  await stopWorktreeAgentChats(worktree.path)
  if (api.cliAgents?.removeWorktree) {
    try {
      const res = await api.cliAgents.removeWorktree({
        repoPath: targetRepo,
        worktreePath: worktree.path,
        deleteBranch: false,
        force: choice,
        origin: 'user',
      })
      if (res.refused) {
        if (closedSessions.length > 0) useApp.getState().preserveSavedAgentSessions(closedSessions)
        reportError(new Error(res.guard?.reasons.join(' ') || 'Worktree has uncommitted or unpushed changes.'), 'Remove worktree')
        if (!removingCurrent) await store.getState().refresh('worktree')
        return false
      }
      for (const failure of res.partialFailures) {
        reportError(new Error(failure.error), `${failure.step}: ${failure.target}`)
      }
    } catch (error) {
      if (closedSessions.length > 0) useApp.getState().preserveSavedAgentSessions(closedSessions)
      reportError(error, 'Remove worktree')
      if (!removingCurrent) await store.getState().refresh('worktree')
      return false
    }
    await settleRemovedWorktree(store, worktree.path, targetRepo, { branch: worktree.branch, worktreeName: worktree.name })
    return true
  }
  try {
    await api.git.removeWorktree(targetRepo, worktree.path, { force: choice })
  } catch (error) {
    if (closedSessions.length > 0) useApp.getState().preserveSavedAgentSessions(closedSessions)
    reportError(error, 'Remove worktree')
    if (!removingCurrent) await store.getState().refresh('worktree')
    return false
  }
  await settleRemovedWorktree(store, worktree.path, targetRepo, { branch: worktree.branch, worktreeName: worktree.name })
  return true
}

/** Remove a linked worktree and delete the local branch checked out in it, optionally deleting linked remote branches. */
export async function removeWorktreeAndDeleteBranch(store: StoreApi<RepoState>, worktree: Worktree, branchName: string): Promise<boolean> {
  const state = store.getState()
  const targetRepo = mainRepoPath(state)
  const removingCurrent = samePath(worktree.path, state.path)
  const branches = await api.git.branches(targetRepo).catch(() => state.branches)
  const branch = branches.find((item) => item.isLocal && item.name === branchName)
  const linkedRemotes = linkedRemoteBranches(branches, branchName, state.remotes)
  const head = state.status?.head
  const compareSha = removingCurrent
    ? state.worktrees.find((item) => item.isMain)?.sha
    : head && head.type !== 'unborn'
      ? head.sha
      : undefined
  const merged = branch && compareSha ? await api.git.isAncestor(targetRepo, branch.sha, compareSha).catch(() => false) : false
  const runningAgents = await runningAgentsInWorktree(worktree.path)
  const warning = runningWorktreeAgentsWarning(runningAgents)
  const choice = await prompt<{ force: boolean; remotes: LinkedRemoteBranch[] }>({
    title: `Remove "${worktree.name}" and delete "${branchName}"?`,
    description: merged
      ? `Its folder and its checkout are deleted from this computer, and the local branch "${branchName}" is deleted.`
      : `Its folder and its checkout are deleted from this computer, and the local branch "${branchName}" has commits that are not merged. They will no longer be reachable from any branch.`,
    ...(warning ? { body: worktreeRunningAgentsWarningBody(warning) } : {}),
    fields: [
      { name: 'force', type: 'checkbox', label: 'Remove it even if it has uncommitted or unpushed changes', value: false },
      ...linkedRemotes.map((remote) => ({
        name: `remote:${remote.name}`,
        type: 'checkbox' as const,
        label: `Also delete remote branch "${remote.name}"`,
        hint:
          linkedRemotes.length > 1 && remote.isUpstream
            ? `Upstream · deletes the branch on ${remote.remote}. This cannot be undone.`
            : `Deletes the branch on ${remote.remote}. This cannot be undone.`,
        value: false,
      })),
    ],
    danger: true,
    submitLabel: 'Remove and delete branch',
    onSubmit: (values) => ({
      force: Boolean(values.force),
      remotes: linkedRemotes.filter((remote) => Boolean(values[`remote:${remote.name}`])),
    }),
  })
  if (choice === null) return false
  const closedSessions = closeWorktreeTerminals(worktree.path)
  await stopWorktreeAgentChats(worktree.path)
  if (api.cliAgents?.removeWorktree) {
    let ok = true
    try {
      const res = await api.cliAgents.removeWorktree({
        repoPath: targetRepo,
        worktreePath: worktree.path,
        deleteBranch: true,
        deleteRemoteBranches: choice.remotes.map((remote) => remote.name),
        force: choice.force,
        origin: 'user',
      })
      if (res.refused) {
        if (closedSessions.length > 0) useApp.getState().preserveSavedAgentSessions(closedSessions)
        reportError(new Error(res.guard?.reasons.join(' ') || 'Worktree has uncommitted or unpushed changes.'), 'Remove worktree')
        if (!removingCurrent) await store.getState().refresh('worktree')
        return false
      }
      for (const failure of res.partialFailures) {
        ok = false
        reportError(new Error(failure.error), `${failure.step}: ${failure.target}`)
      }
    } catch (error) {
      if (closedSessions.length > 0) useApp.getState().preserveSavedAgentSessions(closedSessions)
      reportError(error, 'Remove worktree')
      if (!removingCurrent) await store.getState().refresh('worktree')
      return false
    }
    await settleRemovedWorktree(store, worktree.path, targetRepo, { branch: branchName || worktree.branch, worktreeName: worktree.name })
    return ok
  }
  try {
    await api.git.removeWorktree(targetRepo, worktree.path, { force: choice.force })
  } catch (error) {
    if (closedSessions.length > 0) useApp.getState().preserveSavedAgentSessions(closedSessions)
    reportError(error, 'Remove worktree')
    if (!removingCurrent) await store.getState().refresh('worktree')
    return false
  }
  try {
    await api.git.deleteBranch(targetRepo, branchName, { force: true })
  } catch (error) {
    reportError(error, `Delete branch ${branchName}`)
    await settleRemovedWorktree(store, worktree.path, targetRepo, { branch: branchName || worktree.branch, worktreeName: worktree.name })
    return false
  }
  let remoteFailed = false
  for (const remote of choice.remotes) {
    try {
      await api.git.deleteBranch(targetRepo, remote.branch, { remote: remote.remote })
    } catch (error) {
      remoteFailed = true
      reportError(error, `Delete remote branch ${remote.name}`)
    }
  }
  await settleRemovedWorktree(store, worktree.path, targetRepo, { branch: branchName || worktree.branch, worktreeName: worktree.name })
  return !remoteFailed
}

export async function pruneWorktrees(store: StoreApi<RepoState>): Promise<void> {
  const confirmed = await confirm({
    title: 'Prune worktrees?',
    description: 'Removes the records of worktrees whose folders were deleted by hand.',
    confirmLabel: 'Prune',
  })
  if (confirmed) await runOperation(store, 'Prune worktrees', () => api.git.pruneWorktrees(store.getState().path))
}

/** Open a worktree, switching the repository's tab to it in place. */
export function openWorktree(worktree: Worktree): void {
  void useApp.getState().openRepo(worktree.path)
}

export interface WorktreeGraphTarget {
  path: string
  branch?: string
  sha?: string
}

/** Resolve the commit SHA for a worktree target, falling back to `worktrees` or local `branches`. */
export function resolveWorktreeSha(state: Pick<RepoState, 'worktrees' | 'branches'>, target: WorktreeGraphTarget): string {
  if (target.sha) return target.sha
  const wt = state.worktrees.find((item) => samePath(item.path, target.path))
  if (wt?.sha) return wt.sha
  const branchName = target.branch ?? wt?.branch
  if (branchName) return state.branches.find((b) => b.isLocal && b.name === branchName)?.sha ?? ''
  return ''
}

/** Reveal and select a worktree's commit in the commit graph, expanding ref visibility if needed. */
export async function findWorktreeInCommitGraph(store: StoreApi<RepoState>, target: WorktreeGraphTarget): Promise<void> {
  const state = store.getState()
  const sha = resolveWorktreeSha(state, target)
  if (!sha) return

  const branchName = target.branch ?? state.worktrees.find((item) => samePath(item.path, target.path))?.branch
  const refName = branchName ? `refs/heads/${branchName}` : null
  const inLoadedCommits = state.commits.some((commit) => commit.sha === sha)

  if (!inLoadedCommits) {
    let coveredByAuto = false
    if (state.refVisibility.auto && refName) {
      const rebasing = rebasingBranch(state)
      const activeBranch = activeBranchForAuto(state.status?.head ?? null, rebasing)
      const baseRef = state.branchBase && state.branchBase.branch === activeBranch ? state.branchBase.ref : null
      coveredByAuto = resolveAutoRefs({
        head: state.status?.head ?? null,
        rebasing,
        branches: state.branches,
        refs: state.refs,
        baseRef,
        pinnedRefs: state.pinnedRefs,
      }).refNames.includes(refName)
    }

    const nextVisibility = coveredByAuto ? state.refVisibility : visibilityIncludingRef(state.refVisibility, refName)
    if (!coveredByAuto && nextVisibility !== state.refVisibility) {
      state.setRefVisibility(nextVisibility)
      if (nextVisibility.auto !== state.refVisibility.auto) {
        syncAutoModeAcrossRepo(store, nextVisibility.auto)
      }
      await store.getState().refresh('refs')
    } else if (state.commitsExhausted) {
      await store.getState().refresh('refs')
    }
  }

  store.getState().showCommit(sha)
}
