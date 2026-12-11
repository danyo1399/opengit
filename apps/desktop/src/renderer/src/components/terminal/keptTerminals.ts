/**
 * The drawn terminals, kept by shell for as long as the shell's tab is open.
 *
 * A repository's view is taken down while another app tab is on show, and its
 * terminal panel with it. Were each view to make its own xterm, coming back
 * would find an empty one: what the shell had printed, and what it printed
 * meanwhile, gone, and a program that only redraws on a change (an agent at
 * its prompt) showing a blank screen until a key is pressed. So the xterm, and
 * what feeds it, outlive the view; a view coming back takes up the one there is.
 */
import type { FitAddon } from '@xterm/addon-fit'
import type { Terminal } from '@xterm/xterm'

export interface KeptTerminal {
  terminal: Terminal
  fit: FitAddon
  /** What xterm draws into, moved from view to view. */
  element: HTMLDivElement
  /** Clear any hover tooltip currently owned by this terminal's link handler. */
  clearLinkTooltip: () => void
  /** Stop listening to the shell and let the xterm go. */
  dispose: () => void
}

const kept = new Map<string, KeptTerminal>()

const MAX_BUFFERED_BYTES = 512 * 1024

interface PendingBuffer {
  chunks: string[]
  bytes: number
  stop: () => void
}

const buffered = new Map<string, PendingBuffer>()

function pushBufferedChunk(entry: PendingBuffer, chunk: string): void {
  if (!chunk) return
  entry.chunks.push(chunk)
  entry.bytes += chunk.length
  while (entry.bytes > MAX_BUFFERED_BYTES && entry.chunks.length > 1) {
    const dropped = entry.chunks.shift()!
    entry.bytes -= dropped.length
  }
}

/**
 * Start buffering shell output for `id` before its xterm view mounts, so
 * background sessions keep what they print until the user opens that worktree.
 */
export function bufferTerminalOutput(id: string): void {
  if (kept.has(id) || buffered.has(id)) return
  if (typeof window === 'undefined' || typeof window.opengit?.on !== 'function') return
  const entry: PendingBuffer = {
    chunks: [],
    bytes: 0,
    stop: () => {},
  }
  const offData = window.opengit.on('terminal:data', (event) => {
    if (event.id === id) pushBufferedChunk(entry, event.data)
  })
  const offExit = window.opengit.on('terminal:exit', (event) => {
    if (event.id === id) pushBufferedChunk(entry, `\x1b[90m[Process exited with code ${event.exitCode}]\x1b[0m\r\n`)
  })
  entry.stop = () => {
    offData()
    offExit()
  }
  buffered.set(id, entry)
}

/** Drain and stop buffering any pre-mount output collected for shell `id`. */
export function takeBufferedTerminalOutput(id: string): string[] {
  const entry = buffered.get(id)
  if (!entry) return []
  buffered.delete(id)
  entry.stop()
  return entry.chunks
}

/** The terminal kept for shell `id`, made by `make` the first time it is asked for. */
export function keptTerminal(id: string, make: () => KeptTerminal): KeptTerminal {
  let entry = kept.get(id)
  if (!entry) {
    entry = make()
    kept.set(id, entry)
  }
  return entry
}

/** Let the terminal of shell `id` go, its tab being closed. */
export function releaseTerminal(id: string): void {
  const pending = buffered.get(id)
  if (pending) {
    buffered.delete(id)
    pending.stop()
  }
  const entry = kept.get(id)
  if (!entry) return
  kept.delete(id)
  entry.element.remove()
  entry.dispose()
}
