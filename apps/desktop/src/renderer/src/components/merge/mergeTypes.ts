import type { MergeStages } from '@opengit/core'
import type { AiConflictProposal, AiHunkProposal } from '@shared/types'
import type { MergeChatSelection } from './mergeChatContext'

export type { MergeChatSelection }

export interface MergeToolProps {
  path: string
  /** The three sides of the conflicted file and the working tree's marked-up content. */
  stages: MergeStages
  labels: { ours: string; theirs: string }
  /** Highlight changed words across Ours, Theirs, and unresolved conflicts; defaults to true. */
  wordDiff?: boolean
  onWordDiffChange?: (enabled: boolean) => void
  /** For image conflicts: blob ids of each side and a way to load them as data URLs. */
  images?: {
    base: string | null
    ours: string | null
    theirs: string | null
    load: (blob: string) => Promise<string | null>
  }
  /** Abort the merge, rebase, cherry-pick or revert in progress. */
  onCancel: () => void
  /** Text of the button that leaves the tool; `Abort` unless there is no operation to abort. */
  cancelLabel?: string
  /** Write the resolved content and stage the file. */
  onSave: (content: string) => Promise<void> | void
  /** Take one side wholesale, for files that cannot be merged as text. */
  onTakeSide?: (side: 'ours' | 'theirs' | 'base') => Promise<void> | void
  /** Resolve a modify/delete conflict by deleting the conflicted path. */
  onDeleteFile?: () => Promise<void> | void
  /** True when `git rerere` pre-resolved this file's conflicts automatically. */
  rerereApplied?: boolean
  /** Forget the recorded rerere resolution and restore git conflict markers. */
  onForgetRerere?: () => Promise<void> | void
  /**
   * The whole file as proposed from outside, as by a model: it takes the
   * place of what is in the result, to be read, edited and saved by the user.
   * `nonce` tells one proposal from another of the same text.
   */
  suggestion?: { text: string; nonce: number } | null
  /** Structured per-hunk AI proposal waiting for review before applying. */
  aiProposal?: AiConflictProposal | null
  onApplyAiHunk?: (hunk: AiHunkProposal) => void
  onApplyAllAi?: () => void
  onDismissAi?: (conflictIndex?: number) => void
  /** Ask AI to analyze one specific conflict hunk. */
  onAskAiHunk?: (conflictSlot: number) => void
  askingHunk?: number | null
  /** Ask for such a proposal; absent where there is none to ask. */
  onSuggest?: () => void
  suggesting?: boolean
  /** Attach highlighted lines and surrounding conflict context to Agent chat. */
  onAddToChat?: (selection: MergeChatSelection) => void
  className?: string
}
