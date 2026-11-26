import type { FileDiff, LineSelection } from '@opengit/core'

export type DiffLayout = 'split' | 'inline'

/** Actions offered on each hunk, for working tree diffs only. */
export interface HunkActions {
  /** What the buttons do, e.g. "Stage hunk". */
  verb: 'Stage' | 'Unstage' | 'Discard'
  onHunk: (hunkIndex: number) => void | Promise<void>
  /** Offered when individual lines can be acted on too; called with the lines the user picked. */
  onLines?: (selection: LineSelection) => void | Promise<void>
}

export interface DiffViewProps {
  file: FileDiff
  layout: DiffLayout
  /** Highlight the words that changed inside a modified line. */
  wordDiff: boolean
  /**
   * `file` was diffed with the whole file as context and is shown whole. Its changes are grouped into
   * hunks with this many lines around them, as `regroupHunks` makes them, and hunk actions name those.
   */
  wholeFileContext?: number
  /** Wrap long lines instead of scrolling sideways. */
  wrap?: boolean
  oldLabel?: string
  newLabel?: string
  hunkActions?: HunkActions
  /** Image content for a blob id or `rev:path`, as a data URL. */
  loadImage?: (blob: string) => Promise<string | null>
  className?: string
}
