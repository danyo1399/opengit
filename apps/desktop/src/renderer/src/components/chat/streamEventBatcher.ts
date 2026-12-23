/**
 * Animation-frame event batcher for streaming `AgentChatEvent` streams.
 *
 * High-frequency `text` and `thinking` deltas are coalesced per stream key and
 * flushed at most once per animation frame so the renderer does not re-render
 * and re-parse streaming Markdown on every individual token IPC event. Any
 * non-delta event flushes buffered deltas for that stream synchronously in
 * order together with the event so lifecycle transitions (`message_end`,
 * `tool_start`, `settled`, etc.) never observe stale text.
 */
import type { AgentChatEvent } from '@shared/agentChat'

export interface StreamFrameScheduler {
  requestFrame: (callback: () => void) => number
  cancelFrame: (id: number) => void
}

export interface StreamEventBatcher<K> {
  /** Enqueue an event for `key`; deltas batch per frame, non-deltas flush immediately in order. */
  push: (key: K, event: AgentChatEvent) => void
  /** Synchronously flush buffered events for `key` (or all keys when omitted). */
  flush: (key?: K) => void
  /** Discard buffered events for `key` without invoking `onFlush`. */
  clear: (key: K) => void
  /** Discard all buffered events and cancel any pending animation frame. */
  clearAll: () => void
  /** True when at least one buffered event is awaiting a frame flush. */
  hasPending: (key?: K) => boolean
}

type DeltaEvent = Extract<AgentChatEvent, { type: 'text' | 'thinking' }>

function isDeltaEvent(event: AgentChatEvent): event is DeltaEvent {
  return event.type === 'text' || event.type === 'thinking'
}

function appendCoalesced(queue: AgentChatEvent[], event: DeltaEvent): void {
  const previous = queue.at(-1)
  if (previous && previous.type === event.type) {
    queue[queue.length - 1] = {
      ...previous,
      delta: previous.delta + event.delta,
      ...(event.at !== undefined ? { at: event.at } : {}),
    }
    return
  }
  queue.push(event)
}

function resolveDefaultScheduler(): StreamFrameScheduler | null {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    const raf = globalThis.requestAnimationFrame.bind(globalThis)
    const caf =
      typeof globalThis.cancelAnimationFrame === 'function'
        ? globalThis.cancelAnimationFrame.bind(globalThis)
        : () => undefined
    return { requestFrame: raf, cancelFrame: caf }
  }
  return null
}

/**
 * Create a per-key streaming event batcher.
 *
 * When `scheduler` is omitted, uses `globalThis.requestAnimationFrame` if
 * available (browser/Electron renderer) and falls back to synchronous delivery
 * in non-browser environments (such as Node unit tests without stubbed rAF).
 */
export function createStreamEventBatcher<K>(
  onFlush: (key: K, events: readonly AgentChatEvent[]) => void,
  scheduler?: StreamFrameScheduler | null,
): StreamEventBatcher<K> {
  const pending = new Map<K, AgentChatEvent[]>()
  let frameId: number | null = null
  let activeScheduler: StreamFrameScheduler | null = null

  const getScheduler = (): StreamFrameScheduler | null =>
    scheduler !== undefined ? scheduler : resolveDefaultScheduler()

  const cancelFrameIfIdle = () => {
    if (pending.size === 0 && frameId !== null) {
      activeScheduler?.cancelFrame(frameId)
      frameId = null
      activeScheduler = null
    }
  }

  const flushKey = (key: K) => {
    const queued = pending.get(key)
    if (!queued || queued.length === 0) return
    pending.delete(key)
    cancelFrameIfIdle()
    onFlush(key, queued)
  }

  const flushAll = () => {
    if (frameId !== null) {
      activeScheduler?.cancelFrame(frameId)
      frameId = null
      activeScheduler = null
    }
    if (pending.size === 0) return
    const entries = [...pending.entries()]
    pending.clear()
    for (const [key, queued] of entries) {
      if (queued.length > 0) onFlush(key, queued)
    }
  }

  const scheduleFrame = (frameScheduler: StreamFrameScheduler) => {
    if (frameId !== null) return
    activeScheduler = frameScheduler
    frameId = frameScheduler.requestFrame(() => {
      frameId = null
      activeScheduler = null
      if (pending.size === 0) return
      const entries = [...pending.entries()]
      pending.clear()
      for (const [key, queued] of entries) {
        if (queued.length > 0) onFlush(key, queued)
      }
    })
  }

  return {
    push(key, event) {
      if (isDeltaEvent(event)) {
        const frameScheduler = getScheduler()
        if (!frameScheduler) {
          onFlush(key, [event])
          return
        }
        let queue = pending.get(key)
        if (!queue) {
          queue = []
          pending.set(key, queue)
        }
        appendCoalesced(queue, event)
        scheduleFrame(frameScheduler)
        return
      }

      const queued = pending.get(key)
      if (queued && queued.length > 0) {
        pending.delete(key)
        cancelFrameIfIdle()
        onFlush(key, [...queued, event])
        return
      }
      onFlush(key, [event])
    },

    flush(key) {
      if (key !== undefined) flushKey(key)
      else flushAll()
    },

    clear(key) {
      pending.delete(key)
      cancelFrameIfIdle()
    },

    clearAll() {
      pending.clear()
      if (frameId !== null) {
        activeScheduler?.cancelFrame(frameId)
        frameId = null
        activeScheduler = null
      }
    },

    hasPending(key) {
      if (key !== undefined) return (pending.get(key)?.length ?? 0) > 0
      return pending.size > 0
    },
  }
}
