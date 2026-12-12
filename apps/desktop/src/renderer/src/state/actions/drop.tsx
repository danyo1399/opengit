/**
 * Drag and drop in the commit graph: dropping a commit or a branch on another
 * row offers the actions that make sense for that pair.
 */
import { ArrowDownToLine, Cherry, GitBranch, GitMerge, GitPullRequest, Milestone } from 'lucide-react'
import type { RebaseStep, Sha } from '@opengit/core'
import type { StoreApi } from 'zustand'
import type { DragSource, DragTarget } from '@renderer/components/graph/graphTypes'
import { api } from '@renderer/api/client'
import type { RepoState } from '@renderer/state/repoStore'
import { openMenuAt, toast, type MenuItem } from '@renderer/state/uiStore'
import { shortSha } from '@renderer/util/format'
import { confirm } from '@renderer/ui/confirm'
import { cherryPick, checkout, commitsAfter, currentBranch, fastForward, moveBranchTo } from './branch'
import { mergeDialog } from './merge'
import { createPullRequestDialog } from './github'
import { forgeOf } from '@renderer/state/forge'

const pointer = { x: 0, y: 0 }

/** Remember where the pointer last was released, so a drop menu opens there. Call once at startup. */
export function trackPointer(): void {
  window.addEventListener(
    'pointerup',
    (event) => {
      pointer.x = event.clientX
      pointer.y = event.clientY
    },
    true,
  )
}

/** Open the interactive rebase editor for the current branch's commits after `onto`. */
export async function startRebase(store: StoreApi<RepoState>, onto: string): Promise<void> {
  let shas: Sha[]
  try {
    shas = await commitsAfter(store, onto)
  } catch {
    shas = []
  }
  if (shas.length === 0) {
    // With no commits of its own, the branch sits behind the target: offer the fast-forward a
    // rebase would have performed, rather than leaving the user with a bare refusal.
    const branch = currentBranch(store)
    const head = store.getState().status?.head
    if (branch && head && head.type === 'branch' && head.sha !== onto) {
      const ff = await api.git.canFastForward(store.getState().path, branch, onto).catch(() => false)
      if (ff) {
        const ok = await confirm({
          title: `Fast-forward ${branch}?`,
          description: 'The branch has no commits of its own to replay onto the target. Fast-forwarding moves the branch up to it, which is all a rebase would do here.',
          confirmLabel: 'Fast-forward',
        })
        if (ok) await fastForward(store, branch, onto)
        return
      }
    }
    toast('info', 'Nothing to rebase', 'The current branch has no commits after this one.')
    return
  }
  const steps: RebaseStep[] = shas.map((sha) => ({ sha, action: 'pick' }))
  store.getState().openView({ kind: 'rebase', onto, steps })
}

/** The actions a drop of `source` on `target` makes possible. */
export async function dropActions(store: StoreApi<RepoState>, source: DragSource, target: DragTarget): Promise<MenuItem[]> {
  const state = store.getState()
  const current = currentBranch(store)
  const isCurrent = (name: string) => name === current
  const sourceLabel = source.kind === 'branch' ? source.name : shortSha(source.sha)
  const targetLabel = target.kind === 'branch' ? target.name : shortSha(target.sha)
  const items: MenuItem[] = []

  if (source.kind === 'branch' && target.kind === 'branch' && source.name !== target.name) {
    const canFastForward = await api.git.canFastForward(state.path, target.name, source.sha).catch(() => false)
    if (canFastForward) {
      items.push({ label: `Fast-forward ${target.name} to ${source.name}`, icon: <ArrowDownToLine />, onSelect: () => void fastForward(store, target.name, source.sha) })
    }
    if (isCurrent(target.name)) {
      items.push({ label: `Merge ${source.name} into ${target.name}`, icon: <GitMerge />, onSelect: () => void mergeDialog(store, source.name) })
      items.push({ label: `Rebase ${target.name} onto ${source.name}…`, icon: <GitBranch />, onSelect: () => void startRebase(store, source.sha) })
    } else {
      // The target may be a remote branch: check it out as a local branch, never detached, so the
      // merge or rebase lands on a branch. When a local branch of that name exists, it is the one checked out.
      items.push({
        label: `Check out ${target.name} and merge ${source.name}`,
        icon: <GitMerge />,
        onSelect: () => void checkout(store, target.name, { createLocal: true }).then((ok) => (ok ? mergeDialog(store, source.name) : undefined)),
      })
      items.push({
        label: `Check out ${target.name} and rebase onto ${source.name}`,
        icon: <GitBranch />,
        onSelect: () => void checkout(store, target.name, { createLocal: true }).then((ok) => (ok ? startRebase(store, source.sha) : undefined)),
      })
    }
    // On the service the repository is hosted on, a pull request of one branch into the other: named there as on the remote.
    const forge = await forgeOf(state.path).catch(() => null)
    if (forge) {
      const onService = (name: string) => state.branches.find((branch) => branch.isRemote && branch.name === name)?.shortName ?? name
      const from = onService(source.name)
      const into = onService(target.name)
      if (from !== into) {
        items.push({ label: `Create ${forge.words.one} from ${from} into ${into}…`, icon: <GitPullRequest />, onSelect: () => void createPullRequestDialog(store, { from, into }) })
      }
    }
    return items
  }

  if (source.kind === 'commit' && target.kind === 'branch') {
    const cherryPickHere = () => void cherryPick(store, [source.sha])
    items.push(
      isCurrent(target.name)
        ? { label: `Cherry-pick ${sourceLabel} onto ${target.name}`, icon: <Cherry />, onSelect: cherryPickHere }
        : {
            label: `Check out ${target.name} and cherry-pick ${sourceLabel}`,
            icon: <Cherry />,
            onSelect: () => void checkout(store, target.name, { createLocal: true }).then((ok) => (ok ? cherryPick(store, [source.sha]) : undefined)),
          },
    )
    items.push({ label: `Move ${target.name} to ${sourceLabel}`, icon: <Milestone />, onSelect: () => void moveBranchTo(store, target.name, source.sha) })
    return items
  }

  if (source.kind === 'branch' && target.kind === 'commit' && source.sha !== target.sha) {
    if (isCurrent(source.name)) {
      items.push({ label: `Rebase ${source.name} onto ${targetLabel}…`, icon: <GitBranch />, onSelect: () => void startRebase(store, target.sha) })
    }
    items.push({ label: `Move ${source.name} to ${targetLabel}`, icon: <Milestone />, onSelect: () => void moveBranchTo(store, source.name, target.sha) })
    return items
  }

  // A commit dropped on the tip of the current branch is a cherry-pick.
  const head = state.status?.head
  if (source.kind === 'commit' && target.kind === 'commit' && source.sha !== target.sha && head && head.type !== 'unborn' && head.sha === target.sha) {
    items.push({ label: `Cherry-pick ${sourceLabel} onto ${current ?? 'HEAD'}`, icon: <Cherry />, onSelect: () => void cherryPick(store, [source.sha]) })
  }
  return items
}

/** Act on a drop: run the only possible action, or offer a menu when there are several. */
export async function handleDrop(store: StoreApi<RepoState>, source: DragSource, target: DragTarget): Promise<void> {
  const items = await dropActions(store, source, target)
  if (items.length === 0) return
  if (items.length === 1) {
    items[0].onSelect?.()
    return
  }
  openMenuAt(pointer.x, pointer.y, items)
}
