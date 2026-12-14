/** Checking out, creating, renaming, moving and deleting branches. */
import type { CheckoutResult, Head, OperationOutcome, RebaseStep, Sha } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { api } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { headRef, isOverwriteError, offerAutostash, reportError, reportStashConflicts, restoreSnapshot, runOperation, runTracked, snapshotRefs } from '@renderer/state/run'
import { rebasingBranch, type RepoState } from '@renderer/state/repoStore'
import { GitBranch } from 'lucide-react'
import { notifyDone, toast } from '@renderer/state/uiStore'
import { branchMatchesWorktreeName, runningWorktreeCheckoutAgentsWarning } from '@shared/worktreeStatus'
import { countLabel, shortSha, baseName } from '@renderer/util/format'
import { samePath } from '@renderer/util/paths'
import { confirm } from '@renderer/ui/confirm'
import { prompt } from '@renderer/ui/prompt'
import { branchDeleteBody, worktreeRunningAgentsWarningBody } from '@renderer/ui/BranchCard'
import { refNameError, refNameTaken, spacesToDashes } from '@renderer/util/refs'
import { openWorktree, runningAgentsInWorktree } from './worktrees'
import { squashPlan } from '@renderer/util/squash'
import { rewritePlan, type Rewrite } from '@renderer/util/rewrite'

/** Whether a merge, rebase, cherry-pick or revert is still under way, e.g. paused at a commit to edit. */
async function operationInProgress(path: string): Promise<boolean> {
  return (await api.git.operation(path).catch(() => null)) !== null
}

/** Name of the checked-out branch; null on a detached HEAD. */
export function currentBranch(store: StoreApi<RepoState>): string | null {
  const head = store.getState().status?.head
  return head && (head.type === 'branch' || head.type === 'unborn') ? head.name : null
}

/** The sha `snapshot` recorded for a branch, by short name. */
function branchSha(snapshot: { refs: Record<string, string> }, branch: string): string {
  return shortSha(snapshot.refs[`refs/heads/${branch}`] ?? '')
}

/** Tell the user when a checkout autostash could not be re-applied and was kept in the stash. */
function reportCheckoutStash(result: CheckoutResult | undefined, target: string): void {
  if (!result?.stashKept) return
  if (result.stashConflicts && result.stashConflicts.length > 0) {
    reportStashConflicts({ conflicted: result.stashConflicts, stashConflicts: true }, 'checkout')
    return
  }
  toast(
    'warning',
    'Your saved changes need attention',
    `Checked out "${target}", but the stashed changes could not be re-applied automatically. They are kept in the stash.`,
  )
}

/**
 * Switch to a branch, remote branch, tag or commit. When local changes would
 * be lost, the user chooses between stashing them or discarding them.
 */
export async function checkout(
  store: StoreApi<RepoState>,
  ref: string,
  options: { createLocal?: boolean; skipWorktreeWarning?: boolean } = {},
): Promise<boolean> {
  const state = store.getState()
  const path = state.path
  const previous: Head | undefined = state.status?.head
  // "Checkout origin/x" means "checkout the local x" when that branch exists.
  const remote = options.createLocal ? state.branches.find((branch) => branch.isRemote && branch.name === ref) : undefined
  const local = state.branches.find((branch) => branch.isLocal && branch.name === (remote?.shortName ?? ref))
  const target = local?.name ?? ref
  // Already there: there is nothing to switch to, and for a branch without commits git knows no ref.
  if (target === currentBranch(store)) return true

  // git checks a branch out in one worktree at a time: offer the worktree that has it instead.
  const elsewhere = local && state.worktrees.find((worktree) => !worktree.isBare && worktree.branch === local.name && !samePath(worktree.path, path))
  if (elsewhere) {
    const open = await confirm({
      title: `${local.name} is checked out in another worktree`,
      description: `Git checks a branch out in only one worktree at a time, and "${local.name}" is checked out in the worktree "${elsewhere.name}" (${elsewhere.path}). Open that worktree instead?`,
      confirmLabel: 'Open worktree',
    })
    if (open) openWorktree(elsewhere)
    return false
  }

  const targetBranch = local?.name ?? (remote ? remote.shortName : null)
  if (!options.skipWorktreeWarning && targetBranch) {
    const currentWorktree = state.worktrees.find((worktree) => !worktree.isBare && samePath(worktree.path, path))
    const isLinkedWorktree = currentWorktree ? !currentWorktree.isMain : Boolean(state.info?.isLinkedWorktree)
    const worktreeName = currentWorktree?.name ?? baseName(path)
    if (isLinkedWorktree && !branchMatchesWorktreeName(targetBranch, worktreeName)) {
      const runningAgents = await runningAgentsInWorktree(path)
      const agentsWarning = runningWorktreeCheckoutAgentsWarning(runningAgents)
      const current = currentBranch(store)
      const confirmed = await confirm({
        title: `Check out "${targetBranch}" in worktree "${worktreeName}"?`,
        description: current
          ? `This linked worktree ("${worktreeName}") is currently on "${current}", and "${targetBranch}" does not match the worktree name. Switching branches here will change this worktree's checkout in place and could disrupt active work or agents, or affect the wrong branch if this worktree is deleted later.`
          : `This linked worktree ("${worktreeName}") does not match the branch "${targetBranch}". Switching branches here will change this worktree's checkout in place and could disrupt active work or agents, or affect the wrong branch if this worktree is deleted later.`,
        ...(agentsWarning ? { body: worktreeRunningAgentsWarningBody(agentsWarning) } : {}),
        confirmLabel: 'Check out anyway',
        danger: true,
      })
      if (!confirmed) return false
    }
  }

  const request = (extra: { autostash?: boolean; force?: boolean } = {}) =>
    api.git.checkout(path, { ref: target, createLocal: options.createLocal && target === ref, ...extra })

  const finish = (): boolean => {
    store.getState().pushUndo({
      label: `Checkout ${target}`,
      description: previous ? `Switch back to ${headRef(previous)}.` : '',
      undo: async () => {
        if (previous) {
          const prev = headRef(previous)
          const outcome = await api.git.checkout(path, { ref: prev, autostash: true })
          reportCheckoutStash(outcome, prev)
        }
        await store.getState().refresh('refs')
      },
      redo: async () => {
        await checkout(store, ref, { ...options, skipWorktreeWarning: true })
      },
    })
    return true
  }

  try {
    await request()
    await store.getState().refresh('refs')
    return finish()
  } catch (error) {
    if (!isOverwriteError(error)) {
      reportError(error, `Checkout ${target}`)
      return false
    }
  }

  const choice = await prompt<'autostash' | 'force'>({
    title: 'Local changes would be overwritten',
    description: `Checking out "${target}" would overwrite uncommitted changes. Stash them and re-apply them afterwards, or discard them.`,
    choices: [
      { value: 'autostash', label: 'Stash & checkout', primary: true },
      { value: 'force', label: 'Discard & checkout', danger: true },
    ],
  })
  if (!choice) return false
  let result: CheckoutResult | undefined
  const ok = await runOperation(store, `Checkout ${target}`, async () => {
    result = await request(choice === 'force' ? { force: true } : { autostash: true })
  })
  if (ok) reportCheckoutStash(result, target)
  return ok && finish()
}

/**
 * Switch to a local branch from the graph: open its worktree directly when it is
 * already checked out in another worktree, or check it out here otherwise.
 */
export async function switchToBranch(store: StoreApi<RepoState>, name: string): Promise<boolean> {
  const state = store.getState()
  const branch = state.branches.find((item) => item.isLocal && item.name === name)
  if (!branch) return false
  if (branch.isCurrent || branch.name === rebasingBranch(state)) return true

  const worktree = state.worktrees.find((item) => !item.isBare && item.branch === branch.name)
  if (worktree && !samePath(worktree.path, state.path)) {
    openWorktree(worktree)
    return true
  }

  return checkout(store, branch.name)
}

/** Create a branch, optionally starting at another commit and checking it out. */
export async function createBranch(
  store: StoreApi<RepoState>,
  options: { sha?: string; name?: string; checkout?: boolean } = {},
): Promise<void> {
  const state = store.getState()
  const path = state.path
  const localNames = state.branches.filter((branch) => branch.isLocal).map((branch) => branch.name)
  await prompt({
    title: 'Create a branch',
    description: options.sha ? `The branch starts at ${shortSha(options.sha)}.` : undefined,
    fields: [
      {
        name: 'name',
        type: 'text',
        label: 'Name',
        value: options.name ?? '',
        autoFocus: true,
        placeholder: 'feature/my-branch',
        transform: spacesToDashes,
        validate: (value) => refNameError(value) ?? refNameTaken(value, localNames),
      },
      { name: 'checkout', type: 'checkbox', label: 'Check out the new branch', value: options.checkout ?? true },
    ],
    submitLabel: 'Create branch',
    onSubmit: async (values) => {
      const name = String(values.name)
      const withCheckout = Boolean(values.checkout)
      const previous = store.getState().status?.head
      const snapshot = await snapshotRefs(store)
      const create = async () => {
        await api.git.createBranch(path, name, { sha: options.sha, checkout: withCheckout })
        await store.getState().refresh('refs')
      }
      const ok = await runOperation(store, `Create branch ${name}`, create)
      if (ok) {
        store.getState().pushUndo({
          label: `Create branch ${name}`,
          description:
            withCheckout && previous ? `Check out ${headRef(previous)} again, then delete the branch.` : `Delete the branch "${name}".`,
          undo: async () => {
            if (withCheckout && previous) {
              const prev = headRef(previous)
              const outcome = await api.git.checkout(path, { ref: prev, autostash: true })
              reportCheckoutStash(outcome, prev)
            }
            await restoreSnapshot(store, snapshot, 'refs')
          },
          redo: create,
        })
      }
      return ok
    },
  })
}

export async function renameBranch(store: StoreApi<RepoState>, oldName: string): Promise<void> {
  const path = store.getState().path
  const others = store
    .getState()
    .branches.filter((branch) => branch.isLocal && branch.name !== oldName)
    .map((branch) => branch.name)
  await prompt({
    title: `Rename "${oldName}"`,
    fields: [
      {
        name: 'name',
        type: 'text',
        label: 'New name',
        value: oldName,
        autoFocus: true,
        selectOnFocus: true,
        validate: (value) => refNameError(value) ?? refNameTaken(value, others),
      },
    ],
    submitLabel: 'Rename branch',
    onSubmit: async (values) => {
      const newName = String(values.name)
      await runTracked(store, {
        title: `Rename ${oldName} to ${newName}`,
        mode: 'refs',
        describe: () => `Rename the branch back to "${oldName}".`,
        run: async () => {
          await api.git.renameBranch(path, oldName, newName)
        },
      })
    },
  })
}

/** Delete a local or remote branch, warning about unmerged commits. */
export async function deleteBranch(store: StoreApi<RepoState>, name: string): Promise<void> {
  const state = store.getState()
  const path = state.path
  const branch = state.branches.find((item) => item.name === name)
  if (!branch) return
  const onRemote = branch.isRemote

  if (onRemote) {
    const confirmed = await prompt<boolean>({
      eyebrow: 'Delete branch',
      title: 'Delete this branch on the remote?',
      body: branchDeleteBody({ name: branch.shortName || name, sha: branch.sha, kind: 'remote', remote: branch.remote }),
      submitLabel: 'Delete branch',
      danger: true,
      onSubmit: () => true,
    })
    if (!confirmed) return
  } else {
    const head = state.status?.head
    const headSha = head && head.type !== 'unborn' ? head.sha : null
    const merged = headSha ? await api.git.isAncestor(path, branch.sha, headSha).catch(() => false) : false
    const unmergedCount = merged
      ? 0
      : headSha
        ? await api.git.revRange(path, `${headSha}..${branch.sha}`).then((shas) => shas.length, () => undefined)
        : undefined
    const currentName = head?.type === 'branch' ? head.name : head?.type === 'detached' ? `commit ${shortSha(head.sha)}` : null
    const confirmed = await prompt<boolean>({
      eyebrow: 'Delete branch',
      title: 'Delete this branch?',
      icon: merged ? GitBranch : undefined,
      body: branchDeleteBody({ name, sha: branch.sha, kind: 'local', merged, unmergedCount, currentName }),
      submitLabel: merged ? 'Delete branch' : 'Delete anyway',
      danger: !merged,
      onSubmit: () => true,
    })
    if (!confirmed) return
  }

  const remoteName = name.slice(0, name.indexOf('/'))
  await runTracked(store, {
    title: `Delete branch ${name}`,
    mode: 'refs',
    describe: () => (onRemote ? `Restore the remote-tracking ref "${name}".` : `Recreate "${name}" at ${shortSha(branch.sha)}.`),
    // The confirmation above has already weighed unmerged commits, against HEAD. A local delete is forced because
    // `git branch -d` judges a tracking branch against its upstream instead, and would refuse a branch merged locally
    // but never pushed.
    run: () => api.git.deleteBranch(path, onRemote ? branch.shortName : name, onRemote ? { remote: remoteName } : { force: true }),
  })
}

/** Point a branch's upstream at a remote branch, or clear it. */
export async function setUpstream(store: StoreApi<RepoState>, branch: string, upstream: string | null): Promise<void> {
  const path = store.getState().path
  const previous = store.getState().branches.find((item) => item.name === branch)?.upstream ?? null
  const apply = async (value: string | null) => {
    await api.git.setUpstream(path, branch, value)
    await store.getState().refresh('refs')
  }
  const ok = await runOperation(store, `Set upstream for ${branch}`, () => apply(upstream))
  if (ok) {
    store.getState().pushUndo({
      label: `Set upstream for ${branch}`,
      description: `Restore the upstream of "${branch}" to ${previous ?? '(none)'}.`,
      undo: () => apply(previous),
      redo: () => apply(upstream),
    })
  }
}

/**
 * Fast-forward a branch to another commit; false when it has diverged.
 * When `worktreePath` is given, the fast-forward runs inside that worktree so its working tree stays in sync.
 */
export async function fastForward(store: StoreApi<RepoState>, branch: string, to: string, worktreePath?: string): Promise<boolean> {
  if (worktreePath) {
    let moved = false
    const ok = await runOperation(store, `Fast-forward ${branch}`, async () => {
      moved = await api.git.fastForward(worktreePath, branch, to)
      if (!moved) toast('warning', `${branch} could not be fast-forwarded`, 'The branch has diverged; merge or rebase instead.')
    })
    if (ok && moved) {
      const otherStore = Object.entries(useApp.getState().repoStores).find(([openPath]) => samePath(openPath, worktreePath))?.[1]
      if (otherStore && otherStore !== store) await otherStore.getState().refresh('refs')
    }
    return ok && moved
  }
  const head = store.getState().status?.head
  const isCurrent = head?.type === 'branch' && head.name === branch
  const result = await runTracked(store, {
    title: `Fast-forward ${branch}`,
    mode: isCurrent ? 'merge' : 'refs',
    describe: (snapshot) => `Move "${branch}" back to ${branchSha(snapshot, branch)}.`,
    run: async () => {
      const moved = await api.git.fastForward(store.getState().path, branch, to)
      if (!moved) toast('warning', `${branch} could not be fast-forwarded`, 'The branch has diverged; merge or rebase instead.')
      return moved
    },
  })
  return result.ok && result.result
}

/** Move a branch pointer to a commit. The current branch asks how to reset. */
export async function moveBranchTo(store: StoreApi<RepoState>, branch: string, sha: string): Promise<void> {
  const state = store.getState()
  const isCurrent = state.status?.head.type === 'branch' && state.status?.head.name === branch
  if (isCurrent) {
    await resetTo(store, sha)
    return
  }
  await runTracked(store, {
    title: `Move ${branch} to ${shortSha(sha)}`,
    mode: 'refs',
    describe: (snapshot) => `Move "${branch}" back to ${branchSha(snapshot, branch)}.`,
    run: () => api.git.moveBranch(state.path, branch, sha, 'mixed'),
  })
}

export type ResetMode = 'soft' | 'mixed' | 'hard'

/**
 * Reset the current branch to a commit. Without a mode, ask which one. A hard reset that
 * would throw away uncommitted changes is confirmed first: undoing it cannot bring them back.
 */
export async function resetTo(store: StoreApi<RepoState>, sha: string, mode?: ResetMode): Promise<void> {
  const title = `Reset ${currentBranch(store) ?? 'HEAD'} to ${shortSha(sha)}`
  if (mode) {
    if (mode === 'hard' && !(await confirmHardReset(store, title))) return
    await runReset(store, sha, mode, title)
    return
  }
  await prompt({
    title,
    description: 'The current branch moves to this commit. Choose what happens to the index and working tree.',
    fields: [
      {
        name: 'mode',
        type: 'radio',
        value: 'mixed',
        options: [
          { value: 'soft', label: 'Soft', description: 'Keep every change staged.' },
          { value: 'mixed', label: 'Mixed', description: 'Keep every change, but unstaged.' },
          { value: 'hard', label: 'Hard', description: 'Discard every change. Untracked files are kept.' },
        ],
      },
    ],
    danger: true,
    submitLabel: 'Reset branch',
    onSubmit: (values) => runReset(store, sha, values.mode as ResetMode, title),
  })
}

/** Ask before a hard reset discards changes to tracked files; with none, there is nothing to ask. */
async function confirmHardReset(store: StoreApi<RepoState>, title: string): Promise<boolean> {
  const tracked = (store.getState().status?.files ?? []).filter((file) => !file.untracked).length
  if (tracked === 0) return true
  return confirm({
    title: `${title}?`,
    description: `Uncommitted changes to ${countLabel(tracked, 'file')} will be discarded, and undoing the reset will not bring them back. Untracked files are kept.`,
    confirmLabel: 'Reset hard',
    danger: true,
  })
}

async function runReset(store: StoreApi<RepoState>, sha: string, mode: ResetMode, title: string): Promise<void> {
  let indexTree: string | null = null
  await runTracked(store, {
    title,
    // After a hard reset the tree holds the target's content, so undoing must also bring the
    // old content back. After a soft or mixed reset the tree still has it, and must be kept.
    mode: mode === 'hard' ? 'merge' : 'soft',
    describe: () => 'Move the branch back to where it was before the reset.',
    run: async () => {
      // A mixed reset also clears the index: remember it so undo can stage the same changes again.
      if (mode === 'mixed') indexTree = await api.git.indexTree(store.getState().path)
      await api.git.reset(store.getState().path, sha, mode)
    },
    settle: (phase) => {
      if (phase === 'undo' && indexTree) return api.git.restoreIndex(store.getState().path, indexTree)
    },
  })
}

/** The commits of the current branch after `onto`, oldest first, without merge commits. */
export async function commitsAfter(store: StoreApi<RepoState>, onto: string): Promise<Sha[]> {
  const shas = await api.git.revRange(store.getState().path, `${onto}..HEAD`, { noMerges: true })
  return [...shas].reverse()
}

/**
 * Replay commits after `onto` onto `onto`, in the given order. Without steps,
 * replays the current branch's commits as they are.
 */
export async function rebaseOnto(
  store: StoreApi<RepoState>,
  onto: string,
  steps?: RebaseStep[],
  options: { announce?: boolean } = {},
): Promise<OperationOutcome | null> {
  const plan = steps ?? (await commitsAfter(store, onto)).map((sha) => ({ sha, action: 'pick' as const }))
  const title = `Rebase onto ${shortSha(onto)}`
  const path = store.getState().path
  const rebase = async (autostash: boolean): Promise<OperationOutcome> => {
    const outcome = await api.git.interactiveRebase(path, { onto, steps: plan, autostash })
    if (reportStashConflicts(outcome, 'rebase')) return outcome
    if (outcome.status === 'conflicts') {
      toast('warning', 'Rebase stopped on conflicts', `Resolve the ${countLabel(outcome.conflicted.length, 'file')}, then continue the rebase.`)
    }
    return outcome
  }
  const before = await api.git.revParse(path, 'HEAD').catch(() => null)
  const result = await runTracked(store, {
    title,
    mode: 'merge',
    describe: (snapshot) =>
      `Move ${headRef(snapshot.head)} back to ${snapshot.head.type === 'unborn' ? 'its start' : shortSha(snapshot.head.sha)} and discard the rebase.`,
    run: () => rebase(false),
    // Git refuses to rebase over uncommitted changes: offer to stash them first.
    recover: async (error) => ((await offerAutostash(error, `rebase ${currentBranch(store) ?? 'HEAD'} onto ${shortSha(onto)}`)) ? () => rebase(true) : undefined),
  })
  if (!result.ok) return null
  const outcome = result.result
  // A rebase that stopped at a commit to edit is clean too, but not done: the banner says what comes next.
  if (outcome.status === 'clean' && !outcome.stashConflicts && !(await operationInProgress(path))) {
    const branch = currentBranch(store) ?? 'HEAD'
    if (before && (await api.git.revParse(path, 'HEAD').catch(() => null)) === before) {
      // Replaying every commit as it was onto the commit the branch already starts from gives back the same commits.
      toast('info', 'Already up to date', `${branch} already contains ${shortSha(onto)}, and the plan keeps every commit as it is, so the rebase changed nothing.`)
    } else if (options.announce !== false) {
      notifyDone(`Rebased ${branch}`, `Its commits now sit on ${shortSha(onto)}.`)
    }
  }
  return outcome
}

/**
 * Squash the selected commits into one. The combined message is then put in the commit panel
 * with amending on, to be edited and committed over the squashed commit.
 */
export async function squashCommits(store: StoreApi<RepoState>, shas: readonly Sha[]): Promise<void> {
  const plan = squashPlan(store.getState(), shas)
  if (!plan) return
  // Squashing says what it did itself, and what comes next.
  const outcome = await rebaseOnto(store, plan.onto, plan.steps, { announce: false })
  if (outcome?.status === 'clean') {
    store.getState().setCommitMessage(plan.message, true)
    // The panel is closed until it is asked for, and the tree is clean after a squash, so there is no
    // WIP row to open it from: it is opened here, on the commit box that holds the message.
    store.getState().inspect(null)
    toast('info', `Squashed ${shas.length} commits into one`, 'Their messages are in the commit panel. Edit them, and commit to amend the squashed commit.')
  }
}

/** Whether a commit of the current branch can be given another message, dropped, or moved down, by `rewriteCommit`. */
export function canRewrite(store: StoreApi<RepoState>, sha: Sha, kind: Rewrite['kind']): boolean {
  const rewrite: Rewrite = kind === 'reword' ? { kind, message: '' } : { kind }
  return rewritePlan(store.getState(), sha, rewrite) !== null
}

/**
 * Rewrite one commit of the current branch with a rebase that replays the commits above it:
 * give it another message (asked for here), drop it, or swap it with its parent.
 */
export async function rewriteCommit(store: StoreApi<RepoState>, sha: Sha, kind: Rewrite['kind']): Promise<void> {
  const state = store.getState()
  const commit = state.commits.find((item) => item.sha === sha)
  if (!commit) return
  let rewrite: Rewrite
  if (kind === 'reword') {
    const message = await prompt<string>({
      title: `Edit the message of ${shortSha(sha)}`,
      description: 'The commit and those above it are rebuilt with the new message; their changes stay as they are.',
      width: 'lg',
      fields: [
        { name: 'message', type: 'textarea', label: 'Message', rows: 8, value: commit.message, autoFocus: true, validate: (value) => (!value.trim() ? 'Enter a message.' : undefined) },
      ],
      submitLabel: 'Save message',
      onSubmit: (values) => String(values.message),
    })
    if (message === null || message.trim() === commit.message.trim()) return
    rewrite = { kind, message }
  } else {
    if (kind === 'drop') {
      const confirmed = await confirm({
        title: `Drop "${commit.summary}"?`,
        description: 'The commit is taken out of the branch, and the commits above it are replayed without it. Undo brings it back.',
        confirmLabel: 'Drop commit',
        danger: true,
      })
      if (!confirmed) return
    }
    rewrite = { kind }
  }
  const plan = rewritePlan(store.getState(), sha, rewrite)
  if (!plan) return
  const outcome = await rebaseOnto(store, plan.onto, plan.steps, { announce: false })
  if (outcome?.status !== 'clean' || outcome.stashConflicts || (await operationInProgress(state.path))) return
  const branch = currentBranch(store) ?? 'HEAD'
  const done = { reword: 'Edited the commit message', drop: `Dropped ${shortSha(sha)}`, moveDown: `Moved ${shortSha(sha)} down` }[kind]
  notifyDone(done, `${branch} was rebuilt from ${shortSha(plan.onto)}.`)
}

/** Tell the user when a pick or revert had nothing to apply, or skipped a commit that had nothing to apply. */
function reportEmpty(verb: 'cherry-pick' | 'revert', outcome: { status: string; detail?: string }): void {
  if (outcome.detail !== 'empty') return
  if (outcome.status === 'noop') {
    toast('info', `Nothing to ${verb}`, 'This change is already in the current branch, so there was nothing to apply.')
  } else {
    const done = verb === 'cherry-pick' ? 'picked' : 'reverted'
    toast('warning', 'A commit had nothing to apply', `Its changes are already in this branch, so it was skipped and the rest was ${done}.`)
  }
}

/**
 * A merge commit has several parents, and git needs to be told which one to
 * work relative to: ask. Undefined when the commit has one parent; null when
 * the user cancels.
 */
async function mainlineFor(store: StoreApi<RepoState>, sha: Sha, purpose: 'cherry-pick' | 'revert'): Promise<number | null | undefined> {
  const commit = store.getState().commits.find((item) => item.sha === sha) ?? (await api.git.commit(store.getState().path, sha))
  if (!commit || commit.parents.length < 2) return undefined
  const choice = await prompt<number>({
    title: `${purpose === 'cherry-pick' ? 'Cherry-pick' : 'Revert'} "${commit.summary}"`,
    description:
      purpose === 'cherry-pick'
        ? 'A merge commit has several parents. Pick the one to compare it with: the changes the merge brought in on top of it are applied.'
        : 'A merge commit has several parents. Pick the one whose side is kept: the changes the merge brought in on top of it are undone.',
    choices: commit.parents.map((parent, index) => ({
      value: index + 1,
      label: `${purpose === 'revert' ? 'Keep' : 'Compare with'} parent ${index + 1} · ${shortSha(parent)}`,
      primary: index === 0,
    })),
  })
  return choice
}

export async function cherryPick(store: StoreApi<RepoState>, shas: readonly Sha[]): Promise<void> {
  if (shas.length === 0) return
  // Git applies a sequence oldest first; a selection in the graph is newest first.
  const ordered = [...new Set(shas)].reverse()
  const title = `Cherry-pick ${shortSha(ordered[0])}`
  // A merge commit on its own can be asked about its parent; a sequence with one in it is left to git to refuse.
  const mainline = ordered.length === 1 ? await mainlineFor(store, ordered[0], 'cherry-pick') : undefined
  if (mainline === null) return
  const result = await runTracked(store, {
    title,
    mode: 'merge',
    describe: () => 'Move the branch back to where it was, removing the cherry-picked commit(s).',
    run: async () => {
      const outcome = await api.git.cherryPick(store.getState().path, ordered, { mainline })
      reportEmpty('cherry-pick', outcome)
      return outcome
    },
  })
  if (result.ok && result.result.status === 'clean' && result.result.detail !== 'empty') {
    notifyDone(`Cherry-picked ${countLabel(ordered.length, 'commit')}`, `Applied onto ${currentBranch(store) ?? 'HEAD'}.`)
  }
}

export async function revertCommits(store: StoreApi<RepoState>, shas: readonly Sha[]): Promise<void> {
  if (shas.length === 0) return
  const ordered = [...new Set(shas)].reverse()
  const title = `Revert ${shortSha(ordered[0])}`
  const mainline = ordered.length === 1 ? await mainlineFor(store, ordered[0], 'revert') : undefined
  if (mainline === null) return
  const result = await runTracked(store, {
    title,
    mode: 'merge',
    describe: () => 'Move the branch back to where it was, removing the revert commit(s).',
    run: async () => {
      const outcome = await api.git.revert(store.getState().path, ordered, { mainline })
      reportEmpty('revert', outcome)
      return outcome
    },
  })
  if (result.ok && result.result.status === 'clean' && result.result.detail !== 'empty') {
    notifyDone(`Reverted ${countLabel(ordered.length, 'commit')}`, `${currentBranch(store) ?? 'HEAD'} has a commit undoing each one.`)
  }
}

/** Refresh open repository stores matching `repoPath` or sharing `commonDir`. */
export function refreshStoresForRepo(repoPath: string, commonDir?: string, excludeStore?: StoreApi<RepoState>): void {
  const stores = Object.entries(useApp.getState().repoStores)
  const resolvedCommonDir =
    commonDir ??
    stores.find(([openPath]) => samePath(openPath, repoPath))?.[1].getState().info?.commonDir
  for (const [openPath, candidateStore] of stores) {
    if (candidateStore === excludeStore) continue
    const candidateCommonDir = candidateStore.getState().info?.commonDir
    const matchesPath = samePath(openPath, repoPath)
    const matchesCommon = Boolean(resolvedCommonDir && candidateCommonDir && samePath(candidateCommonDir, resolvedCommonDir))
    if (matchesPath || matchesCommon) {
      void candidateStore.getState().refresh('refs')
    }
  }
}

/** Set or clear (`null`) the per-repository default branch override and refresh open tabs. */
export async function setDefaultBranchOverride(store: StoreApi<RepoState>, branch: string | null): Promise<void> {
  const path = store.getState().path
  const label = branch ? `Set default branch to ${branch}` : 'Clear default branch override'
  const ok = await runOperation(store, label, async () => {
    await api.git.setDefaultBranchOverride(path, branch)
  })
  if (!ok) return
  refreshStoresForRepo(path, store.getState().info?.commonDir, store)
  if (branch) {
    toast('success', `Default branch set to "${branch}"`)
  } else {
    toast('success', 'Default branch override cleared', 'Using automatic detection.')
  }
}
