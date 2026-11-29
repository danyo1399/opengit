import type { ReactNode } from 'react'
import type { Commit, GraphLayout, Sha } from '@opengit/core'

/** A ref label drawn next to a commit's node. */
export interface RefBadge {
  name: string
  /** Index into the branch colour palette. */
  color: number
  kind: 'local' | 'remote' | 'tag' | 'stash' | 'head'
  /** The checked-out branch. */
  current?: boolean
  /** Remote branches at the same commit as this local one, shown on its label rather than on labels of their own. */
  remotes?: readonly string[]
  /** The open pull request, or merge request, the branch is the head of. */
  pullRequest?: { number: number; title: string }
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
  changes?: { modified: number; added: number; deleted: number; conflicted: number }
}

/** A linked worktree with uncommitted changes or an agent at work, drawn as a WIP row of its own above the history. */
export interface WorktreeWipRow {
  /** The worktree's folder, which names the row. */
  path: string
  /** Its branch, or its folder's name when HEAD is detached. */
  label: string
  color: number
  /** Lane the row's node is drawn in: that of the commit the worktree is on, where it is shown. */
  lane: number
  /** Files changed there, staged or not, and untracked ones. */
  changed: number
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
  /** Drawn as a first row when there are uncommitted changes. */
  wip: WipRow | null
  selected: readonly Sha[]
  /** Avatars of commit authors by lower-case email, drawn as the commits' nodes; null where there is none. */
  avatars?: ReadonlyMap<string, string | null>
  showDate: boolean
  formatDate: (commit: Commit) => string
  /** A click or keyboard move changed the selection. */
  onSelect: (shas: readonly Sha[], primary: Sha, event: SelectionEvent) => void
  onSelectWip?: () => void
  /** Linked worktrees drawn as WIP rows of their own, at the top. */
  worktrees?: readonly WorktreeWipRow[]
  /** A worktree's WIP row was clicked. */
  onSelectWorktree?: (path: string) => void
  /** Right click on a commit row, or on empty space when `sha` is null. */
  onContext: (sha: Sha | null, event: { clientX: number; clientY: number }) => void
  /** Right click on a branch label. */
  onContextBranch?: (name: string, sha: Sha, event: { clientX: number; clientY: number }) => void
  /** Right click on a tag label. */
  onContextTag?: (name: string, sha: Sha, event: { clientX: number; clientY: number }) => void
  /** A commit or branch label was dropped on a commit row or branch label. */
  onDrop: (source: DragSource, target: DragTarget) => void
  /** The user scrolled close to the end of the loaded history. */
  onLoadMore?: () => void
  /** Shown instead of the rows when there are no commits. */
  emptyState?: ReactNode
  className?: string
}
