/**
 * Links from the system: the `opengit://` address another program asked the
 * app to open. They are kept until the primary interface has started and asked
 * for them; from then on each is routed directly to the primary window
 * (recreating it if it was closed while the Bots window remained open).
 */
import { app } from 'electron'
import { LINK_SCHEME, parseLink, type RepoLink } from '../shared/links'
import { broadcast } from './rpc'

type LinkDispatcher = (link: RepoLink, primaryListening: boolean) => boolean

let waiting: string[] = []
let listening = false
let dispatcher: LinkDispatcher | null = null

/** Register a role-aware link dispatcher (wired by `WindowManager`). */
export function setLinkDispatcher(handler: LinkDispatcher | null): void {
  dispatcher = handler
}

/** Reset listening state when the primary window closes so subsequent links queue until recreated. */
export function resetLinkListener(): void {
  listening = false
}

/** Send on what was kept while the primary interface was not there yet. */
function flush(): void {
  if (!listening) {
    if (dispatcher && waiting.length > 0) {
      const first = waiting.map((text) => parseLink(text)).find((link): link is RepoLink => link !== null)
      if (first) dispatcher(first, false)
    }
    return
  }
  const remaining: string[] = []
  for (const text of waiting) {
    const link = parseLink(text)
    if (!link) continue
    if (dispatcher) {
      const delivered = dispatcher(link, true)
      if (!delivered) remaining.push(text)
    } else {
      broadcast('app:link', { link })
    }
  }
  waiting = remaining
}

/** Flush any queued links now that the primary window is ready. */
export function flushLinks(): void {
  flush()
}

/** A link the system handed over, now or before the interface was ready. */
export function takeLink(text: string): void {
  waiting.push(text)
  flush()
}

/** Called by the primary interface once it listens: what came before it is returned, and the rest is sent from now on. */
export function listenForLinks(): string[] {
  listening = true
  const before = waiting
  waiting = []
  return before
}

export const isLink = (text: string): boolean => text.trim().toLowerCase().startsWith(`${LINK_SCHEME}://`)

/** True when any argument in `argv` is an `opengit://` deep link. */
export function hasLinkInArgv(argv: readonly string[]): boolean {
  return argv.some((item) => isLink(item))
}

/** Take links from wherever the system gives them to an app. */
export function watchLinks(): void {
  // macOS hands the address to the running app.
  app.on('open-url', (event, url) => {
    event.preventDefault()
    takeLink(url)
  })
  // Windows and Linux start the app again with the address on its command line.
  app.on('second-instance', (_event, argv) => {
    for (const item of argv) if (isLink(item)) takeLink(item)
  })
  // The address this launch itself was given, on its command line or, where the system cannot hand one to a
  // test, in OPENGIT_OPEN_LINK, one a line.
  for (const item of [...process.argv, ...(process.env.OPENGIT_OPEN_LINK ?? '').split('\n')]) if (isLink(item)) takeLink(item)
}
