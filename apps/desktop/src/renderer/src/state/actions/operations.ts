/** Aborting, continuing and skipping a merge, rebase, cherry-pick or revert in progress. */
import type { StoreApi } from 'zustand'
import { api } from '@renderer/api/client'
import { runOperation } from '@renderer/state/run'
import type { RepoState } from '@renderer/state/repoStore'
import { notifyDone, toast } from '@renderer/state/uiStore'
import { countLabel } from '@renderer/util/format'
import { confirm } from '@renderer/ui/confirm'

const NAMES: Record<string, string> = { merge: 'merge', rebase: 'rebase', 'cherry-pick': 'cherry-pick', revert: 'revert' }

/** Put the repository back to how it was before the operation started. */
export async function abortOperation(store: StoreApi<RepoState>): Promise<void> {
  const operation = store.getState().operation
  if (!operation) return
  const name = NAMES[operation.type] ?? operation.type
  const confirmed = await confirm({
    title: `Abort the ${name}?`,
    description: 'The repository returns to the state it was in before the operation started. Work done since is discarded.',
    confirmLabel: `Abort ${name}`,
    danger: true,
  })
  if (!confirmed) return
  await runOperation(store, `Abort ${name}`, () => api.git.abortOperation(store.getState().path))
}

/** Go on with an operation that stopped on conflicts, once they are all resolved. */
export async function continueOperation(store: StoreApi<RepoState>): Promise<void> {
  const operation = store.getState().operation
  if (!operation) return
  const name = NAMES[operation.type] ?? operation.type
  let finished = false
  await runOperation(store, 'Continue', async () => {
    const path = store.getState().path
    const outcome = await api.git.continueOperation(path)
    if (outcome.status === 'conflicts') {
      toast('warning', 'Conflicts remain', `Resolve and stage ${countLabel(outcome.conflicted.length, 'file')} before continuing.`)
    } else {
      // A rebase can stop again at a later commit to edit: only once nothing is under way is it done.
      finished = (await api.git.operation(path).catch(() => null)) === null
    }
  })
  if (finished) notifyDone(`The ${name} is complete`)
}

/** Skip the commit that could not be applied. */
export async function skipCommit(store: StoreApi<RepoState>): Promise<void> {
  const operation = store.getState().operation
  if (!operation) return
  const name = NAMES[operation.type] ?? operation.type
  const confirmed = await confirm({
    title: `Skip this commit?`,
    description: `The changes of the commit that could not be applied are left out of the ${name}.`,
    confirmLabel: 'Skip commit',
    danger: true,
  })
  if (confirmed) await runOperation(store, 'Skip commit', () => api.git.skipCommit(store.getState().path))
}

/** English name of an operation in progress. */
export function operationName(type: string): string {
  return NAMES[type] ?? type
}
