/**
 * Links from the system: the `opengit://` address another program asked the
 * app to open. They are kept until the interface has started and asked for
 * them; from then on each is sent as it comes.
 */
import { app } from 'electron'
import { LINK_SCHEME, parseLink } from '../shared/links'
import { broadcast } from './rpc'

let waiting: string[] = []
let listening = false

/** Send on what was kept while the interface was not there yet. */
function flush(): void {
  if (!listening) return
  for (const text of waiting) {
    const link = parseLink(text)
    if (link) broadcast('app:link', { link })
  }
  waiting = []
}

/** A link the system handed over, now or before the interface was ready. */
export function takeLink(text: string): void {
  waiting.push(text)
  flush()
}

/** Called by the interface once it listens: what came before it is returned, and the rest is sent from now on. */
export function listenForLinks(): string[] {
  listening = true
  const before = waiting
  waiting = []
  return before
}

const isLink = (text: string): boolean => text.trim().toLowerCase().startsWith(`${LINK_SCHEME}://`)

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
