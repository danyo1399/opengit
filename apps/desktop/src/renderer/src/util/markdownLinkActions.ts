/**
 * Renderer wiring for Markdown link actions (opening external URLs, opening/revealing
 * local `file://` paths, copying URLs/paths, and surfacing error toasts).
 */
import { api, errorMessage } from '@renderer/api/client'
import { openContextMenu, toast } from '@renderer/state/uiStore'
import { writeClipboardText } from '@renderer/util/clipboard'
import {
  attachLinkContextMenuItems,
  buildMarkdownLinkContextMenuItems,
  type ContextMenuEventLike,
  type MarkdownLinkContextMenuActions,
  type MarkdownLinkTarget,
} from '@renderer/util/markdownLinks'

/** Build standard renderer handlers for opening, revealing, and copying Markdown links. */
export function createMarkdownLinkActions(
  onOpenFile: (file: string) => void | Promise<void> = () => undefined,
): MarkdownLinkContextMenuActions {
  return {
    openExternal: (url) => api.app.openExternal(url),
    openPath: (localPath) => api.app.openPath(localPath),
    showItemInFolder: (localPath) => api.app.showItemInFolder(localPath),
    onOpenFile,
    fileExists: async (absolutePath) =>
      api.app?.readTextFile
        ? (await api.app.readTextFile(absolutePath, { maxBytes: 1 }).catch(() => null)) !== null
        : false,
    copyText: async (text, label) => {
      try {
        await writeClipboardText(text)
      } catch (cause) {
        toast('error', `Could not copy ${label}`, errorMessage(cause))
      }
    },
    onError: (title, cause) => {
      toast('error', title, errorMessage(cause))
    },
  }
}

/**
 * Open a context menu for a Markdown link and attach its items to the bubbling event
 * so enclosing transcript handlers can compose message actions beneath them.
 */
export function openMarkdownLinkContextMenu(
  event: ContextMenuEventLike & { clientX: number; clientY: number; preventDefault(): void },
  target: MarkdownLinkTarget,
  actions: MarkdownLinkContextMenuActions,
): void {
  const items = buildMarkdownLinkContextMenuItems(target, actions)
  if (items.length === 0) return
  attachLinkContextMenuItems(event, items)
  openContextMenu(event, items)
}
