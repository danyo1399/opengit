import { api } from '@renderer/api/client'

/** Read plain text from the OS clipboard, falling back to the browser API when IPC is unavailable. */
export async function readClipboardText(): Promise<string> {
  try {
    if (typeof api.app?.readClipboardText === 'function') {
      return await api.app.readClipboardText()
    }
  } catch {
    // Fall back to navigator.clipboard below.
  }
  try {
    return (await navigator.clipboard?.readText()) ?? ''
  } catch {
    return ''
  }
}

/** Write plain text to the OS clipboard, falling back to the browser API when IPC is unavailable. */
export async function writeClipboardText(text: string): Promise<void> {
  try {
    if (typeof api.app?.writeClipboardText === 'function') {
      await api.app.writeClipboardText(text)
      return
    }
  } catch {
    // Fall back to navigator.clipboard below.
  }
  await navigator.clipboard?.writeText(text)
}
