/** Pure helpers for arrow-key recall of sent messages in chat composers. */
import type { AgentTranscript } from '@shared/agentChat'

/** Maximum number of deduplicated user-sent messages retained per conversation. */
export const MESSAGE_HISTORY_RECALL_LIMIT = 50

export interface ExtractSentMessageHistoryOptions {
  /** Maximum number of most recent messages to retain. Defaults to 50. */
  limit?: number
  /** Whether to include currently queued user messages (used by Agent Chat). */
  includeQueued?: boolean
}

/**
 * Extract user-sent message history from a transcript in newest-first order.
 * Excludes non-user items and bot/system-origin messages, trims whitespace,
 * drops empty entries, collapses consecutive duplicates, and caps at `limit`.
 */
export function extractSentMessageHistory(
  transcript: AgentTranscript | null | undefined,
  options: ExtractSentMessageHistoryOptions = {},
): string[] {
  if (!transcript) return []
  const limit = options.limit ?? MESSAGE_HISTORY_RECALL_LIMIT
  const deduped: string[] = []

  const push = (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed) return
    if (deduped.at(-1) === trimmed) return
    deduped.push(trimmed)
  }

  for (const item of transcript.items) {
    if (item.kind !== 'user') continue
    if (item.origin && item.origin.kind !== 'user') continue
    push(item.text)
  }

  if (options.includeQueued && transcript.queued?.length) {
    for (const queued of transcript.queued) {
      push(queued.text)
    }
  }

  const capped = limit > 0 ? deduped.slice(-limit) : []
  return capped.reverse()
}

/** True when two string arrays contain the exact same elements in order. */
export function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** True when the composer input is eligible for arrow-key history recall. */
export function canTriggerMessageRecall(value: string, disabled = false): boolean {
  return !disabled && value.trim().length === 0
}

/**
 * Advance the active recall index within a newest-first history list.
 * Index `0` is the most recent message; `null` means no ghost preview (real draft).
 */
export function stepRecallIndex(
  currentIndex: number | null,
  historyLength: number,
  direction: 'up' | 'down',
): number | null {
  if (historyLength <= 0) return null
  if (direction === 'up') {
    return currentIndex === null ? 0 : (currentIndex + 1) % historyLength
  }
  if (currentIndex === null) return historyLength - 1
  return currentIndex === 0 ? null : currentIndex - 1
}

export interface RecallKeyDownInput {
  key: string
  shiftKey: boolean
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  isComposing: boolean
  disabled?: boolean
  value: string
  history: readonly string[]
  activeIndex: number | null
}

export type RecallKeyDownAction =
  | { type: 'cycle'; nextIndex: number | null }
  | { type: 'accept'; text: string }
  | { type: 'dismiss' }
  | { type: 'block_enter' }
  | { type: 'noop' }

/** Decide how a textarea keydown event interacts with message history recall. */
export function evaluateRecallKeyDown(input: RecallKeyDownInput): RecallKeyDownAction {
  if (input.disabled || input.isComposing) return { type: 'noop' }
  const hasAnyModifier = input.shiftKey || input.ctrlKey || input.altKey || input.metaKey

  if (input.activeIndex !== null) {
    if (input.key === 'Escape' && !input.ctrlKey && !input.altKey && !input.metaKey) {
      return { type: 'dismiss' }
    }
    if (input.key === 'Tab' && !hasAnyModifier) {
      const text = input.history[input.activeIndex]
      if (text !== undefined) return { type: 'accept', text }
    }
    if (input.key === 'Enter' && !hasAnyModifier) {
      return { type: 'block_enter' }
    }
  }

  if ((input.key === 'ArrowUp' || input.key === 'ArrowDown') && !hasAnyModifier) {
    if (canTriggerMessageRecall(input.value, input.disabled) && input.history.length > 0) {
      return {
        type: 'cycle',
        nextIndex: stepRecallIndex(
          input.activeIndex,
          input.history.length,
          input.key === 'ArrowUp' ? 'up' : 'down',
        ),
      }
    }
  }

  return { type: 'noop' }
}
