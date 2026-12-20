import type { Ref } from 'react'
import type { FileDiff, LineSelection } from '@opengit/core'
import type { DiffChatSelection } from './diffActions'
import type { FileContextLines } from './diffModel'
import type { DiffFindState } from './diffSearch'

export type { DiffChatSelection, DiffFindState }

export type DiffLayout = 'split' | 'inline'

/** Imperative navigation controls exposed by `DiffView`. */
export interface DiffViewHandle {
  /** Scroll to the previous or next change block in the diff. */
  stepChange: (direction: 'previous' | 'next') => void
  /** Open and focus the in-diff find bar. */
  openFind: () => void
  /** Close the in-diff find bar. */
  closeFind: () => void
  /** Toggle the in-diff find bar. */
  toggleFind: () => void
}

/** Actions offered on each hunk, for working tree diffs only. */
export interface HunkActions {
  /** Primary action: staging an unstaged diff, or unstaging a staged one. */
  mode: 'stage' | 'unstage'
  /** Stage or unstage a whole hunk (by source hunk index). */
  onHunk: (hunkIndex: number) => void | Promise<void>
  /** Stage or unstage selected lines (may span one or more hunks). */
  onLines?: (selections: LineSelection[]) => void | Promise<void>
  /** Discard a whole hunk (unstaged tracked files only). */
  onDiscardHunk?: (hunkIndex: number) => void | Promise<void>
  /** Discard selected lines (unstaged tracked files only; may span one or more hunks). */
  onDiscardLines?: (selections: LineSelection[]) => void | Promise<void>
}

export interface DiffViewProps {
  ref?: Ref<DiffViewHandle>
  file: FileDiff
  layout: DiffLayout
  /** Highlight the words that changed inside a modified line. */
  wordDiff: boolean
  /**
   * `file` was diffed with the whole file as context and is shown whole. Its changes are grouped into
   * hunks with this many lines around them, as `regroupHunks` makes them, and hunk actions name those.
   */
  wholeFileContext?: number
  /** Full lines of the old file, enabling hunk-view context expansion above, between and below hunks. */
  contextLines?: FileContextLines | null
  /** Wrap long lines instead of scrolling sideways. */
  wrap?: boolean
  oldLabel?: string
  newLabel?: string
  hunkActions?: HunkActions
  /** Image content for a blob id or `rev:path`, as a data URL. */
  loadImage?: (blob: string) => Promise<string | null>
  /** Reports how many navigable change blocks the current diff has. */
  onChangeCount?: (count: number) => void
  /** Attach the highlighted diff lines and surrounding context to Agent chat. */
  onAddToChat?: (selection: DiffChatSelection) => void
  /** Register Mod+F / Escape / F3 keyboard shortcuts for the find bar. */
  findShortcuts?: boolean
  /** Controlled find bar state (preserves query/options across diff reloads). */
  findState?: DiffFindState
  /** Notified whenever the in-diff find bar state changes. */
  onFindStateChange?: (next: DiffFindState) => void
  /** Optional 1-based new-file line number to scroll into view when the diff opens. */
  targetLine?: number
  className?: string
}
