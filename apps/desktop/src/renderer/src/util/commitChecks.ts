/**
 * Pure commit-panel helpers: commit message checks, smart-amend state transitions,
 * and TODO scan result grouping/navigation helpers.
 */
import type { Sha, SmartAmendInfo, TodoChangeSource, TodoMatch } from '@opengit/core'
import { splitCommitMessage } from './fileTree'

/** The length past which a commit subject gets cut off in most places that show it. */
export const COMMIT_SUMMARY_LIMIT = 72

export interface CommitMessageChecks {
  /** Characters left before the 72-character subject limit (negative when exceeded). */
  summaryRemaining: number
  /** Length of the subject line in characters. */
  summaryLength: number
  /** True when the subject line is longer than 72 characters. */
  subjectTooLong: boolean
  /** True when a non-whitespace summary is present and the description is empty or whitespace-only. */
  missingDescription: boolean
}

/**
 * Evaluate non-blocking commit message checks (subject length and missing description),
 * sharing the 72-character summary limit with the character counter.
 */
export function checkCommitMessage(message: string): CommitMessageChecks {
  const { summary, description } = splitCommitMessage(message)
  const summaryLength = summary.length
  const summaryRemaining = COMMIT_SUMMARY_LIMIT - summaryLength
  return {
    summaryRemaining,
    summaryLength,
    subjectTooLong: summaryRemaining < 0,
    missingDescription: summary.trim().length > 0 && description.trim().length === 0,
  }
}

export interface SmartAmendSlice {
  commitMessage: string
  amend: boolean
  /** HEAD SHA currently auto-amended by smart amend, or null when amend is off or manually toggled. */
  smartAmendSha: Sha | null
  /** Exact message auto-prefilled by smart amend so Undo clears untouched prefills without discarding user edits. */
  smartAmendPrefilledMessage: string | null
  /** HEAD SHA for which smart amend was dismissed (Undo/uncheck) or just committed, preventing re-activation. */
  smartAmendSuppressedSha: Sha | null
}

/**
 * Compute the state patch for a smart-amend eligibility check result, or null when no state change is needed.
 */
export function reconcileSmartAmend(
  slice: SmartAmendSlice,
  info: SmartAmendInfo,
  options: { enabled: boolean; hasOperation: boolean },
): Partial<SmartAmendSlice> | null {
  if (!options.enabled || options.hasOperation || !info.eligible || !info.headSha) {
    if (slice.smartAmendSha === null) return null
    const shouldClearMessage =
      slice.smartAmendPrefilledMessage !== null && slice.commitMessage === slice.smartAmendPrefilledMessage
    return {
      amend: false,
      smartAmendSha: null,
      smartAmendPrefilledMessage: null,
      ...(shouldClearMessage ? { commitMessage: '' } : {}),
    }
  }

  // Already auto-amending this exact HEAD.
  if (slice.smartAmendSha === info.headSha && slice.amend) return null

  // Suppressed for this HEAD (user undid/unchecked it, or just committed it in-app).
  if (slice.smartAmendSuppressedSha === info.headSha) {
    if (slice.smartAmendSha === null) return null
    return { smartAmendSha: null, smartAmendPrefilledMessage: null }
  }

  // HEAD moved to a different eligible commit while smart-amending the previous HEAD.
  if (slice.smartAmendSha !== null && slice.smartAmendSha !== info.headSha) {
    const untouched =
      slice.smartAmendPrefilledMessage !== null && slice.commitMessage === slice.smartAmendPrefilledMessage
    if (untouched) {
      const prefill = info.headMessage ?? ''
      return {
        amend: true,
        commitMessage: prefill,
        smartAmendSha: info.headSha,
        smartAmendPrefilledMessage: prefill,
      }
    }
    return { smartAmendSha: null, smartAmendPrefilledMessage: null }
  }

  // Never overwrite a drafted message or hijack an existing manual/squash amend.
  if (slice.amend || slice.commitMessage.trim().length > 0) return null

  const prefill = info.headMessage ?? ''
  return {
    amend: true,
    commitMessage: prefill,
    smartAmendSha: info.headSha,
    smartAmendPrefilledMessage: prefill,
  }
}

/**
 * State patch when clicking the one-click Undo action on the "Amending HEAD" hint.
 */
export function undoSmartAmendState(slice: SmartAmendSlice, currentHeadSha: Sha | null): Partial<SmartAmendSlice> {
  const suppressedSha = slice.smartAmendSha ?? currentHeadSha ?? slice.smartAmendSuppressedSha
  const shouldClearMessage =
    slice.smartAmendPrefilledMessage !== null && slice.commitMessage === slice.smartAmendPrefilledMessage
  return {
    amend: false,
    smartAmendSha: null,
    smartAmendPrefilledMessage: null,
    smartAmendSuppressedSha: suppressedSha,
    ...(shouldClearMessage ? { commitMessage: '' } : {}),
  }
}

/**
 * State patch when the user manually toggles the "Amend previous commit" checkbox.
 */
export function manualToggleAmendState(
  slice: SmartAmendSlice,
  nextAmend: boolean,
  fallbackHeadMessage: string | undefined,
  currentHeadSha: Sha | null,
): Partial<SmartAmendSlice> {
  if (!nextAmend) {
    if (slice.smartAmendSha !== null) {
      return undoSmartAmendState(slice, currentHeadSha)
    }
    return { amend: false, smartAmendSha: null, smartAmendPrefilledMessage: null }
  }
  const prefill = !slice.commitMessage && fallbackHeadMessage ? fallbackHeadMessage : slice.commitMessage
  return {
    commitMessage: prefill,
    amend: true,
    smartAmendSha: null,
    smartAmendPrefilledMessage: null,
  }
}

export interface TodoFileGroup {
  path: string
  matches: TodoMatch[]
}

/** Group TODO matches by file path, preserving scan order within each file. */
export function groupTodoMatchesByFile(matches: readonly TodoMatch[]): TodoFileGroup[] {
  const groups = new Map<string, TodoMatch[]>()
  for (const match of matches) {
    const existing = groups.get(match.path)
    if (existing) existing.push(match)
    else groups.set(match.path, [match])
  }
  return [...groups.entries()].map(([path, fileMatches]) => ({ path, matches: fileMatches }))
}

/** Split a trimmed line into text before, during, and after the matched TODO marker for highlighting. */
export function splitTodoHighlight(
  text: string,
  column: number,
  length = 4,
): { before: string; marker: string; after: string } {
  const trimmedStart = text.length - text.trimStart().length
  const trimmed = text.trim()
  const index = Math.max(0, column - 1 - trimmedStart)
  if (index >= trimmed.length) return { before: trimmed, marker: '', after: '' }
  const end = Math.min(trimmed.length, index + Math.max(1, length))
  return {
    before: trimmed.slice(0, index),
    marker: trimmed.slice(index, end),
    after: trimmed.slice(end),
  }
}

/** Human-readable badge label for a TODO match's change source. */
export function todoSourceLabel(source: TodoChangeSource): string {
  switch (source) {
    case 'staged':
      return 'Staged'
    case 'unstaged':
      return 'Unstaged'
    case 'untracked':
      return 'Untracked'
  }
}

/** Center-view navigation payload to jump from a TODO match straight to its file diff and line. */
export function todoDiffNavigation(match: TodoMatch): {
  kind: 'diff'
  target: { kind: 'staged' | 'unstaged' }
  path: string
  oldPath?: string
  line: number
} {
  return {
    kind: 'diff',
    target: { kind: match.source === 'staged' ? 'staged' : 'unstaged' },
    path: match.path,
    ...(match.oldPath ? { oldPath: match.oldPath } : {}),
    line: match.line,
  }
}
