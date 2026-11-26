import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { clipboard, type ClipboardItem } from 'electron'

/**
 * What the clipboard holds as files, for pasting into a terminal. A terminal
 * window pastes a copied file as its path, and a copied image (a screenshot,
 * say) has no text at all, which the page's own paste cannot pass on.
 */

/** A format of the system's own clipboard, as Electron names it. */
const osFormat = (name: string): string => `electron application/osclipboard;format="${name}"`

/** The paths in a macOS `NSFilenamesPboardType` property list. */
export function pathsFromPlist(plist: string): string[] {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
  return [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map(([, text]) =>
    text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, name: string) => {
      if (/^#x/i.test(name)) return String.fromCodePoint(Number.parseInt(name.slice(2), 16))
      if (name.startsWith('#')) return String.fromCodePoint(Number.parseInt(name.slice(1), 10))
      return entities[name] ?? whole
    }),
  )
}

/** The local files in a `text/uri-list` (or GNOME's copied-files list), one URL a line. */
export function pathsFromUriList(list: string): string[] {
  return list
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('file://'))
    .flatMap((url) => {
      try {
        return [fileURLToPath(url)]
      } catch {
        return []
      }
    })
}

/** The bytes the clipboard holds in a format, or nothing when it has none. */
async function bytesOf(item: ClipboardItem, type: string): Promise<Buffer | null> {
  const wanted = type.toLowerCase()
  const found = item.types.find((candidate) => candidate.toLowerCase() === wanted)
  if (!found) return null
  const blob = await item.getType(found).catch(() => null)
  return blob instanceof Blob ? Buffer.from(await blob.arrayBuffer()) : null
}

/** The files copied, as the system's file manager puts them on the clipboard. */
async function copiedFiles(item: ClipboardItem): Promise<string[]> {
  if (process.platform === 'darwin') {
    const plist = await bytesOf(item, osFormat('NSFilenamesPboardType'))
    const list = plist ? pathsFromPlist(plist.toString('utf8')) : []
    if (list.length) return list
  }
  const uris = (await bytesOf(item, 'text/uri-list')) ?? (await bytesOf(item, osFormat('x-special/gnome-copied-files')))
  return uris ? pathsFromUriList(uris.toString('utf8')) : []
}

/** An image on the clipboard, as PNG bytes. */
async function copiedImage(item: ClipboardItem): Promise<Buffer | null> {
  for (const type of ['image/png', osFormat('Apple PNG pasteboard type'), osFormat('public.png'), osFormat('PNG')]) {
    const bytes = await bytesOf(item, type)
    if (bytes?.length) return bytes
  }
  return null
}

/**
 * The clipboard's files as paths: the files copied, or else, with `images`,
 * an image, saved as a PNG in the temporary folder. Empty when it holds neither.
 */
export async function clipboardFilePaths(images: boolean): Promise<string[]> {
  const [item] = await clipboard.read()
  if (!item) return []
  // A file copied in the Finder comes with its icon as an image too: the file itself is what was meant.
  const files = await copiedFiles(item)
  if (files.length || !images) return files
  const image = await copiedImage(item)
  if (!image) return []
  const saved = path.join(tmpdir(), `opengit-clipboard-${randomUUID()}.png`)
  await writeFile(saved, image)
  return [saved]
}
