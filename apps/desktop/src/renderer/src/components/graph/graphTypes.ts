import type { ReactNode } from 'react'
import type { Commit, GraphLayout, Sha } from '@opengit/core'
import type { ChangeCounts, PullRequest } from '@shared/types'

/** A ref label drawn next to a commit's node. */
export interface RefBadge {
  name: string
  /** Index into the branch colour palette. */
  color: number
  kind: 'local' | 'remote' | 'tag' | 'stash' | 'head'
  /** True when the ref sits on the tip commit that started its lane; false for followers on that lane. */
  tip?: boolean
  /** The checked-out branch. */
  current?: boolean
  /** Pinned to the leftmost lane of the commit graph. */
  pinned?: boolean
  /** Name of the linked worktree this local branch is checked out in, when it is. */
  worktree?: string
  /** Remote branches at the same commit as this local one, shown on its label rather than on labels of their own. */
  remotes?: readonly string[]
  /**
   * How a local branch stands against its upstream, when they are at different commits: the upstream's
   * name and the commits each has that the other lacks.
   */
  tracking?: { upstream: string; ahead: number; behind: number }
  /** The open or recently merged pull request, or merge request, the branch is the head of. */
  pullRequest?: {
    number: number
    title: string
    state?: PullRequest['state']
    draft?: boolean
    checks?: PullRequest['checks']
    reviewDecision?: PullRequest['reviewDecision']
    mergeable?: PullRequest['mergeable']
    isReviewer?: boolean
  }
}

/** The working directory row drawn above the history when there are uncommitted changes. */
export interface WipRow {
  /** Branch name shown on the row. */
  label: string
  color: number
  /** Lane the row's node is drawn in; `wipLane` finds one its line can run down. */
  lane: number
  /** Index of the commit the working directory is on (HEAD), or -1 when it is not loaded. Defaults to 0. */
  headRow?: number
  /** Whether the right panel shows the working tree's changes, which marks the row as selected. */
  selected?: boolean
  /** How many files are changed, by kind, shown on the row. */
  changes?: ChangeCounts
  /** Optional status label shown when there are no file counts (e.g. clean-tree merge ready to commit). */
  note?: string
}

/** Another worktree with uncommitted changes, drawn inline above the commit it sits on. */
export interface WorktreeWipRow {
  /** The worktree's folder, which names the row. */
  path: string
  /** Its branch, or its folder's name when HEAD is detached. */
  label: string
  color: number
  /** Index of the commit the worktree is on in the loaded history, or -1 when not loaded. */
  baseRow: number
  /** Files changed there, staged or not, and untracked ones. */
  changed: number
  /** Breakdown of `changed` by kind, shown with the same icons as the working tree's WIP row. */
  changes?: ChangeCounts
  /** What the agent at work there last told, when one is. */
  status?: string
  /** The agent waits for the user. */
  waiting?: boolean
}

export type DragSource = { kind: 'commit'; sha: Sha } | { kind: 'branch'; name: string; sha: Sha }

export type DragTarget = DragSource

export interface SelectionEvent {
  shiftKey: boolean
  metaKey: boolean
  ctrlKey: boolean
  /** What caused the selection: a click on a row, or the arrow keys. */
  source?: 'pointer' | 'keyboard'
}

export interface CommitGraphProps {
  /** Commits in display order: row index equals array index. */
  commits: readonly Commit[]
  layout: GraphLayout
  /** Labels drawn on each commit's row. */
  refsBySha: ReadonlyMap<Sha, readonly RefBadge[]>
  /** Stash entries by commit SHA, drawn with a stash node and clean stash message. */
  stashesBySha?: ReadonlyMap<Sha, { index: number; message: string }>
  /** Drawn as a first row when there are uncommitted changes. */
  wip: WipRow | null
  selected: readonly Sha[]
  /** Incremented on explicit jump-to-commit requests so the graph scrolls even when the commit is already selected. */
  revealRequest?: number
  /** Avatars of commit authors by lower-case email, drawn as the commits' nodes; null where there is none. */
  avatars?: ReadonlyMap<string, string | null>
  showRefs?: boolean
  showGraph?: boolean
  showMessage?: boolean
  showAuthor?: boolean
  showDate: boolean
  showSha?: boolean
  /** Draw commit nodes as compact dots on narrower lanes instead of author avatars. */
  compact?: boolean
  formatDate: (commit: Commit) => string
  /** A click or keyboard move changed the selection. */
  onSelect: (shas: readonly Sha[], primary: Sha, event: SelectionEvent) => void
  onSelectWip?: () => void
  /** Linked worktrees drawn as WIP rows of their own, at the top. */
  worktrees?: readonly WorktreeWipRow[]
  /** A worktree's WIP row was clicked. */
  onSelectWorktree?: (path: string) => void
  /** Right click on the column header bar. */
  onContextHeader?: (event: { clientX: number; clientY: number }, actions: { resetRefsWidth: () => void }) => void
  /** Right click on a commit row, or on empty space when `sha` is null. */
  onContext: (sha: Sha | null, event: { clientX: number; clientY: number }) => void
  /** Right click on a branch label. */
  onContextBranch?: (name: string, sha: Sha, event: { clientX: number; clientY: number }) => void
  /** Double click on a local branch label. */
  onDoubleClickBranch?: (name: string, sha: Sha) => void
  /** Right click on a tag label. */
  onContextTag?: (name: string, sha: Sha, event: { clientX: number; clientY: number }) => void
  /** Right click on a worktree WIP row. */
  onContextWorktree?: (path: string, event: { clientX: number; clientY: number }) => void
  /** A commit or branch label was dropped on a commit row or branch label. */
  onDrop: (source: DragSource, target: DragTarget) => void
  /** The user scrolled close to the end of the loaded history. */
  onLoadMore?: () => void
  /** Shown instead of the rows when there are no commits. */
  emptyState?: ReactNode
  /** Changing this value scrolls the graph back to the top (e.g. when a search filter changes). */
  scrollResetKey?: string | number
  /** When defined, commit search highlighting is active: commits in the set match and all other rows dim. */
  searchMatches?: ReadonlySet<Sha>
  className?: string
}
