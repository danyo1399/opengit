/**
 * Helpers for the FileView / CodeEditor Format Document action.
 */

/**
 * True when a keyboard event presses the Format Document shortcut:
 * `⌥⇧F` on macOS, `Alt+Shift+F` on Windows and Linux.
 *
 * On macOS, holding Option+Shift transforms `event.key` into a layout-specific
 * character (for example `Ï` on a US layout), so we fall back to `event.code === 'KeyF'`
 * when `event.key` is not an ASCII letter.
 */
export function isFormatDocumentShortcut(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'altKey' | 'shiftKey' | 'metaKey' | 'ctrlKey'>,
): boolean {
  if (!event.altKey || !event.shiftKey || event.metaKey || event.ctrlKey) return false
  if (/^[a-z]$/i.test(event.key)) return event.key.toLowerCase() === 'f'
  return event.code === 'KeyF'
}

/** Detail text shown in the info toast when no formatter is available for `filePath`. */
export function noFormatterDetail(filePath: string): string {
  const base = filePath.split(/[\\/]/).at(-1) ?? filePath
  const dot = base.lastIndexOf('.')
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : ''
  return ext ? `No formatter is available for ${ext} files.` : 'No formatter is available for this file.'
}
