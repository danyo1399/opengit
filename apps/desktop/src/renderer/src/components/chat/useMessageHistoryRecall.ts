/** Reusable React hook for arrow-key sent-message recall via ghost-text preview. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'
import type { AgentTranscript } from '@shared/agentChat'
import {
  evaluateRecallKeyDown,
  extractSentMessageHistory,
  sameStringList,
} from './messageHistoryRecall'

export interface UseMessageHistoryRecallOptions {
  transcript: AgentTranscript | null | undefined
  /** Scope identifier (e.g. session key or bot id); changing it dismisses any active ghost. */
  scopeKey: string
  value: string
  onAccept: (text: string) => void
  textareaRef: RefObject<HTMLTextAreaElement | null>
  disabled?: boolean
  includeQueued?: boolean
  limit?: number
}

export interface MessageHistoryRecallResult {
  ghostText: string | null
  isActive: boolean
  /** Returns true when the hook handled the key event and the caller should return early. */
  onKeyDown: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => boolean
  dismiss: () => void
}

interface ActiveRecallState {
  index: number
  scopeKey: string
  history: readonly string[]
  valueAtActivation: string
}

/**
 * Provides ghost-text recall of previously sent user messages when the composer
 * is empty or whitespace-only. Stabilizes history across streaming deltas so an
 * active ghost preview is not dismissed while the model replies.
 */
export function useMessageHistoryRecall({
  transcript,
  scopeKey,
  value,
  onAccept,
  textareaRef,
  disabled = false,
  includeQueued = false,
  limit,
}: UseMessageHistoryRecallOptions): MessageHistoryRecallResult {
  const rawHistory = extractSentMessageHistory(transcript, { limit, includeQueued })
  const historyRef = useRef<string[]>(rawHistory)
  if (!sameStringList(historyRef.current, rawHistory)) {
    historyRef.current = rawHistory
  }
  const history = historyRef.current

  const [active, setActive] = useState<ActiveRecallState | null>(null)
  const pendingCaretRef = useRef<number | null>(null)

  const activeIndex =
    active &&
    !disabled &&
    active.scopeKey === scopeKey &&
    active.history === history &&
    active.valueAtActivation === value &&
    value.trim().length === 0 &&
    active.index >= 0 &&
    active.index < history.length
      ? active.index
      : null

  useEffect(() => {
    if (active && activeIndex === null) {
      setActive(null)
    }
  }, [active, activeIndex])

  useLayoutEffect(() => {
    if (pendingCaretRef.current === null) return
    const pos = pendingCaretRef.current
    pendingCaretRef.current = null
    const el = textareaRef.current
    if (!el) return
    const clamped = Math.min(pos, el.value.length)
    el.setSelectionRange(clamped, clamped)
    el.scrollTop = el.scrollHeight
  }, [value, textareaRef])

  const dismiss = useCallback(() => {
    setActive(null)
  }, [])

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
      const action = evaluateRecallKeyDown({
        key: event.key,
        shiftKey: event.shiftKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
        isComposing: event.nativeEvent.isComposing,
        disabled,
        value,
        history,
        activeIndex,
      })

      switch (action.type) {
        case 'cycle':
          event.preventDefault()
          setActive(
            action.nextIndex === null
              ? null
              : {
                  index: action.nextIndex,
                  scopeKey,
                  history,
                  valueAtActivation: value,
                },
          )
          return true
        case 'accept':
          event.preventDefault()
          pendingCaretRef.current = action.text.length
          setActive(null)
          onAccept(action.text)
          return true
        case 'dismiss':
          event.preventDefault()
          event.stopPropagation()
          setActive(null)
          return true
        case 'block_enter':
          event.preventDefault()
          return true
        case 'noop':
          return false
      }
    },
    [activeIndex, disabled, history, onAccept, scopeKey, value],
  )

  return {
    ghostText: activeIndex !== null ? (history[activeIndex] ?? null) : null,
    isActive: activeIndex !== null,
    onKeyDown,
    dismiss,
  }
}
