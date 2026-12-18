import type { ReactNode } from 'react'
import { CheckCircle2, Cloud, GitBranch, Info, TriangleAlert, type LucideIcon } from 'lucide-react'
import { countLabel, shortSha } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'

/** The readout card in a delete-branch dialog: the branch's name, tip and kind. */
export function BranchCard({ name, sha, kind, remote }: { name: string; sha: string; kind: 'local' | 'remote'; remote?: string }) {
  return (
    <div className="og-dialog__card">
      <div className="og-dialog__card-icon" aria-hidden>
        {kind === 'remote' ? <Cloud /> : <GitBranch />}
      </div>
      <div className="og-dialog__card-main">
        <div className="og-dialog__card-name" title={name}>
          {name}
        </div>
        <div className="og-dialog__card-meta">
          {kind === 'remote' ? `on ${remote ?? 'remote'} · ` : ''}tip {shortSha(sha)}
        </div>
      </div>
      <span className="og-dialog__tag">{kind === 'remote' ? 'remote' : 'local'}</span>
    </div>
  )
}

/** A strip under the card, e.g. what deleting the branch will lose. */
export function DialogNote({
  tone,
  icon,
  testId,
  children,
}: {
  tone: 'danger' | 'warning' | 'success' | 'info'
  icon?: LucideIcon
  testId?: string
  children: ReactNode
}) {
  const Icon = icon ?? (tone === 'danger' || tone === 'warning' ? TriangleAlert : tone === 'success' ? CheckCircle2 : Info)
  return (
    <div className={cx('og-dialog__note', `og-dialog__note--${tone}`)} data-testid={testId}>
      <Icon aria-hidden />
      <div>{children}</div>
    </div>
  )
}

/** Warning strip displayed in worktree removal dialogs when AI agent chats or sessions are running. */
export function worktreeRunningAgentsWarningBody(warning: string): ReactNode {
  return (
    <DialogNote tone="danger" testId="worktree-running-agents-warning">
      {warning}
    </DialogNote>
  )
}

export type BranchDeleteBodyOptions =
  | {
      kind: 'remote'
      name: string
      sha: string
      remote?: string
    }
  | {
      kind: 'local'
      name: string
      sha: string
      merged: boolean
      /** Commits of the branch not reachable from the current branch; undefined if unknown. */
      unmergedCount?: number
      currentName?: string | null
    }

/**
 * What the delete-branch dialog shows: the branch's own card and a strip saying what deleting it will do.
 * `unmergedCount` is the number of commits of the branch not merged into the current branch; when `merged`
 * is true the strip says nothing will be lost instead of warning.
 */
export function branchDeleteBody(options: BranchDeleteBodyOptions): ReactNode {
  const { name, sha, kind } = options
  if (kind === 'remote') {
    const { remote } = options
    return (
      <>
        <BranchCard name={name} sha={sha} kind="remote" remote={remote} />
        <DialogNote tone="danger" icon={Cloud}>
          The branch is deleted on <strong>{remote ?? 'the server'}</strong>. This cannot be undone.
        </DialogNote>
      </>
    )
  }
  const { merged, unmergedCount, currentName } = options
  const current = currentName ?? 'the current branch'
  return (
    <>
      <BranchCard name={name} sha={sha} kind="local" />
      {merged ? (
        <DialogNote tone="success">
          Fully merged into <strong>{current}</strong>. Nothing will be lost.
        </DialogNote>
      ) : unmergedCount && unmergedCount > 0 ? (
        <DialogNote tone="danger">
          {countLabel(unmergedCount, 'commit')} not merged into <strong>{current}</strong>. They will no longer be reachable from any branch.
        </DialogNote>
      ) : (
        <DialogNote tone="danger">
          Commits of this branch are not merged into <strong>{current}</strong>. They will no longer be reachable from any branch.
        </DialogNote>
      )}
    </>
  )
}
