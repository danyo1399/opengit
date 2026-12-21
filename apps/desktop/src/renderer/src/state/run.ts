/**
 * Shared plumbing for git operations started from the UI: error reporting,
 * refreshes, and the ref snapshots that make operations undoable.
 */
import type { RefSnapshot } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { describeGitStatus } from '@shared/gitStatus'
import type { GitStatus } from '@shared/types'
import { ApiError, api, errorMessage } from '@renderer/api/client'
import { toast } from '@renderer/state/uiStore'
import { countLabel } from '@renderer/util/format'
import { confirm } from '@renderer/ui/confirm'
import type { RepoState } from './repoStore'
import { log, plainError } from '@renderer/util/log'

/** Git's own output for a failed command, when there is any. */
export function errorDetail(error: unknown): string | undefined {
  if (error instanceof ApiError && error.details && typeof error.details === 'object') {
    const { stderr, stdout } = error.details as { stderr?: string; stdout?: string }
    const output = (stderr ?? '').trim() || (stdout ?? '').trim()
    if (output && output !== error.message) return output
  }
  return undefined
}

/** Show a clear error toast when a Git-dependent action is attempted while Git is unavailable or unsupported. */
export function reportGitUnavailable(gitStatus: GitStatus, action?: string): void {
  const description = describeGitStatus(gitStatus)
  const title = action ? `${description.headline} — cannot ${action}` : description.headline
  const recovery =
    gitStatus.status === 'invalid-custom-path'
      ? 'Open Preferences › Git to choose a valid Git executable or clear the custom path.'
      : gitStatus.status === 'unsupported-version'
        ? `Upgrade to Git ${gitStatus.minVersion} or newer, or choose a newer executable in Preferences › Git.`
        : 'Install Git or configure the Git executable path in Preferences › Git.'
  toast('error', title, description.detail ? `${description.detail}\n\n${recovery}` : recovery)
}

/** Report a failed operation as an error toast; `title` names the operation. */
export function reportError(error: unknown, title: string): void {
  log.warn('operation', `${title} failed`, { error: plainError(error) })
  if (!(error instanceof ApiError)) {
    log.error('activity', `${title}: ${errorMessage(error)}`, { label: title, error: plainError(error) })
  }
  const detail = errorDetail(error)
  // A one-line reason is the message itself: errorDetail leaves it out, but the toast still needs it.
  const multiLine = error instanceof Error && error.message.includes('\n') ? error.message : errorMessage(error) || undefined
  if (error instanceof ApiError && error.kind === 'GitNotFoundError') {
    toast('error', `${title} failed: Git was not found`, 'Install Git or configure the Git executable path in Preferences › Git.')
    void api.app.recheckGit().catch(() => undefined)
    return
  }
  // Git's own wording here is long and technical; what it means is that the sign-in was refused.
  if (error instanceof ApiError && error.kind === 'AuthError') {
    // Where the app knows what went wrong (a token GitHub revoked, say), that is said in place of the general advice.
    const hint = (error.details as { hint?: unknown } | undefined)?.hint
    const advice = typeof hint === 'string' && hint ? hint : 'Check your credentials, or the SSH key Git uses.'
    toast('error', `${title} failed: Git could not sign in to the remote`, `${advice}\n\n${detail ?? multiLine ?? ''}`)
    return
  }
  toast('error', `${title} failed`, detail ?? multiLine)
}

/**
 * Run an operation with the usual bookkeeping: failures become error toasts,
 * and the repository is refreshed afterwards either way. Resolves to whether
 * the operation succeeded.
 */
export async function runOperation(
  store: StoreApi<RepoState>,
  title: string,
  operation: () => Promise<void>,
  refresh: 'refs' | 'worktree' = 'refs',
): Promise<boolean> {
  try {
    await operation()
    await store.getState().refresh(refresh)
    return true
  } catch (error) {
    reportError(error, title)
    await store.getState().refresh('worktree')
    return false
  }
}

/** True when the error is git refusing to go ahead because uncommitted changes would be lost. */
export function isOverwriteError(error: unknown): boolean {
  const text = error instanceof ApiError ? JSON.stringify(error.details ?? error.message) : String(error)
  return /would be overwritten|Please commit (?:your changes )?or stash them|cannot \w+: You have unstaged changes|CheckoutConflictError|overwritten by (checkout|merge)/i.test(
    text,
  )
}

/**
 * Git refuses to merge or rebase while uncommitted changes are in the way.
 * Offer to stash them for the operation and apply them again afterwards.
 * True when the user agreed; false when git refused for another reason or they declined.
 */
export async function offerAutostash(error: unknown, operation: string): Promise<boolean> {
  if (!isOverwriteError(error)) return false
  return confirm({
    title: 'Uncommitted changes are in the way',
    description: `Git refused to ${operation} because it would overwrite uncommitted changes. Stash them first, and apply them again once it is done? Should applying them again cause a conflict, they are kept in the stash.`,
    confirmLabel: 'Stash and continue',
  })
}

/**
 * Tell the user about changes stashed for an operation that could not be applied
 * again once it had succeeded. True when there were any.
 */
export function reportStashConflicts(outcome: { conflicted: string[]; stashConflicts?: boolean }, operation: string): boolean {
  if (!outcome.stashConflicts) return false
  toast(
    'warning',
    'Your saved changes need attention',
    `The ${operation} is done, but the changes stashed for it conflicted when they were applied again. Resolve the ${countLabel(
      outcome.conflicted.length,
      'file',
    )}; a copy of them is kept in the stash.`,
  )
  return true
}

/** Remember where every ref points, so the operation that follows can be undone. */
export async function snapshotRefs(store: StoreApi<RepoState>): Promise<RefSnapshot> {
  return api.git.snapshot(store.getState().path)
}

/**
 * Undo an operation: put every ref back, and if the current branch moved,
 * reset it to where it was. `soft` keeps the operation's changes staged (for
 * commits); `merge` discards them but keeps unrelated uncommitted edits;
 * `refs` only restores refs, leaving HEAD and the working tree alone.
 */
export async function restoreSnapshot(
  store: StoreApi<RepoState>,
  snapshot: RefSnapshot,
  mode: 'soft' | 'merge' | 'refs',
): Promise<void> {
  const path = store.getState().path
  if (mode !== 'refs') {
    const head = await api.git.head(path)
    if (snapshot.head.type !== 'unborn' && head.type !== 'unborn' && head.sha !== snapshot.head.sha) {
      await api.git.reset(path, snapshot.head.sha, mode)
    }
  }
  await api.git.restoreRefs(path, snapshot)
  await store.getState().refresh('refs')
}

export interface TrackedOperation<T> {
  /** Names the operation in error messages and the undo history, e.g. "Merge feature". */
  title: string
  /**
   * How undoing restores the repository; see `restoreSnapshot`. `none` records
   * no undo entry, for background work the user did not ask for.
   */
  mode: 'soft' | 'merge' | 'refs' | 'none'
  /** Tells the user what undoing will do, given the snapshot taken before the operation. */
  describe: (snapshot: RefSnapshot) => string
  run: () => Promise<T>
  /** Runs again for redo; defaults to `run`. */
  redo?: () => Promise<T>
  /** Runs after the operation or after its undo, e.g. to restore the commit message. */
  settle?: (phase: 'run' | 'undo', result: T | undefined) => void
  /**
   * Called with the error when `run` fails, before the failure is reported.
   * Returning a function retries the operation with it, e.g. after asking the
   * user how to proceed; returning nothing reports the failure.
   */
  recover?: (error: unknown) => Promise<(() => Promise<T>) | undefined>
}

export type OperationResult<T> = { ok: true; result: T } | { ok: false }

/**
 * Run a git operation and record how to undo it. Failures are reported as
 * error toasts and never thrown.
 */
export async function runTracked<T>(store: StoreApi<RepoState>, operation: TrackedOperation<T>): Promise<OperationResult<T>> {
  let snapshot: RefSnapshot
  try {
    snapshot = await snapshotRefs(store)
  } catch (error) {
    reportError(error, operation.title)
    return { ok: false }
  }

  const attempt = (run: () => Promise<T>) => async (): Promise<T> => {
    const result = await run()
    operation.settle?.('run', result)
    await store.getState().refresh('refs')
    return result
  }
  const again = attempt(operation.run)

  let run: () => Promise<T> = again
  for (;;) {
    try {
      const result = await run()
      const mode = operation.mode
      // `none` is for background work such as an automatic fetch: not something the user undoes.
      if (mode !== 'none') {
        store.getState().pushUndo({
          label: operation.title,
          description: operation.describe(snapshot),
          undo: async () => {
            await restoreSnapshot(store, snapshot, mode)
            operation.settle?.('undo', undefined)
          },
          redo: async () => {
            await (operation.redo ?? again)()
          },
        })
      }
      return { ok: true, result }
    } catch (error) {
      // A recoverable failure, such as uncommitted changes in the way, runs again once the user has decided.
      const retry = operation.recover ? await operation.recover(error).catch(() => undefined) : undefined
      if (retry) {
        run = retry
        continue
      }
      reportError(error, operation.title)
      await store.getState().refresh('worktree')
      return { ok: false }
    }
  }
}

/** The name a checkout can return to: the branch, or the commit when HEAD was detached. */
export function headRef(head: RefSnapshot['head']): string {
  return head.type === 'branch' || head.type === 'unborn' ? head.name : head.sha
}
