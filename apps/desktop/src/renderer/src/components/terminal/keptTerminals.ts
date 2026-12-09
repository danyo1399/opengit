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
  const entry = kept.get(id)
  if (!entry) return
  kept.delete(id)
  entry.element.remove()
  entry.dispose()
}
