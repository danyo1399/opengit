/**
 * How text typed in the app is written to a file. The editor works in LF and
 * without a byte-order mark; the file keeps the line endings it was read
 * with. Its encoding, and with it any byte-order mark, is the writer's: a
 * draft is saved in the encoding it names.
 */
import type { FileDraft } from '@renderer/state/repoStore'

/** The line ending a text uses: CRLF where more of its lines end that way than not, and LF otherwise. */
export function lineEndingOf(text: string): '\r\n' | '\n' {
  const crlf = text.match(/\r\n/g)?.length ?? 0
  const lf = text.match(/(?<!\r)\n/g)?.length ?? 0
  return crlf > lf ? '\r\n' : '\n'
}

/** The text written to the file for a draft, in the line endings it was read with. */
export function fileTextOf(draft: FileDraft): string {
  // The editor holds LF; a CR in the typed text came from a paste.
  return draft.text.replace(/\r\n|\r/g, '\n').replace(/\n/g, lineEndingOf(draft.base))
}

/** Normalize text the way `CodeEditor` holds it: no BOM and LF line endings. */
export function normalizeEditorText(text: string): string {
  return text.replace(/^\ufeff/, '').replace(/\r\n|\r/g, '\n')
}

/** True when a file's draft differs from the base content or encoding it started with. */
export function isDraftDirty(draft: FileDraft | undefined): boolean {
  if (!draft) return false
  return draft.text !== normalizeEditorText(draft.base) || draft.encoding !== draft.readAs
}

/** Why a new file cannot be created at `path`, or undefined when it can. */
export function newPathError(path: string): string | undefined {
  if (!path.trim()) return 'Enter a path.'
  const outside = path.startsWith('/') || path.includes('\\') || path.split('/').includes('..') || path.endsWith('/')
  return outside ? 'Enter a path inside the repository.' : undefined
}
