import { create } from 'zustand'
import type { ReactNode } from 'react'
import type { DialogOptions, DialogResult } from '@renderer/ui/dialogs'
import { log } from '@renderer/util/log'

export interface MenuItem {
  type?: 'item' | 'separator' | 'label'
  label?: string
  tip?: string
  icon?: ReactNode
  /** Shortcut shown on the right, already formatted for this platform. */
  shortcut?: string
  strong?: boolean
  danger?: boolean
  disabled?: boolean
  checked?: boolean
  onSelect?: () => void
  submenu?: MenuItem[]
}

export interface MenuState {
  items: MenuItem[]
  /** Point to open the menu at (a context menu's cursor position). */
  x: number
  y: number
  /** Open below this element instead, aligned to its left edge. */
  anchor?: HTMLElement
  /** Element where a pointer/context menu was opened, used for scroll ownership without anchor semantics. */
  origin?: Node | null
  /** Open upward: the menu's bottom edge at `y`, as from a button at the bottom of the window. */
  above?: boolean
  /** Minimum width in px for the top-level menu (e.g. matching a select trigger). */
  minWidth?: number
  /** Maximum height in px for the top-level menu. */
  maxHeight?: number
  /** Render the filter bar immediately on open with a focusable input. */
  showFilter?: boolean
  /** Placeholder text for the filter input when `showFilter` is true. */
  filterPlaceholder?: string
  /** Index of the item highlighted on open. */
  initialActiveIndex?: number
  onClose?: () => void
}

export type ToastKind = 'info' | 'success' | 'warning' | 'error'

/** A dialog currently on screen: its options plus the promise it resolves. */
export type OpenDialog = DialogOptions<DialogResult> & {
  resolve: (value: DialogResult) => void
  /** Distinguishes successive dialogs, so that each gets a form of its own. */
  id: number
}

export interface Toast {
  id: number
  kind: ToastKind
  message: string
  /** Longer text shown under the message, e.g. git's output for an error. */
  detail?: string
  /** Stay until dismissed, e.g. while an operation reports progress. */
  sticky?: boolean
}

export type TooltipSide = 'left' | 'right'

export interface TooltipState {
  text: string
  /** Optional pill badges rendered beneath `text` inside the tooltip (e.g. issue labels). */
  pills?: string[]
  /** Horizontal centre of the anchor. */
  x: number
  /** Top and bottom edges of the anchor, to place the tooltip above or below it. */
  top: number
  bottom: number
  /** Left and right edges of the anchor, to place the tooltip beside it. */
  left?: number
  right?: number
  /** Preferred horizontal side when placing the tooltip beside its anchor. */
  side?: TooltipSide
}

export interface ExplorerClipboard {
  mode: 'copy' | 'cut'
  /** Working-tree root path of the repository where the entry was copied or cut. */
  repoPath: string
  /** Display name of the source repository or worktree. */
  repoName: string
  /** Repository-relative POSIX path of the copied or cut entry. */
  path: string
  kind: 'file' | 'dir'
}

export interface UiState {
  menu: MenuState | null
  dialog: OpenDialog | null
  toasts: Toast[]
  tooltip: TooltipState | null
  /** Shared File Explorer clipboard entry, preserved across repository tabs and worktrees. */
  explorerClipboard: ExplorerClipboard | null
  /** Increases each time something asks for the commit history search to be focused. */
  graphSearchRequests: number
  /** Increases each time something asks for the left panel filter to be focused. */
  leftFilterRequests: number
  /** Increases each time something asks for the left panel to be folded away or opened again. */
  leftPanelToggles: number
  openMenu: (menu: MenuState) => void
  closeMenu: () => void
  showDialog: (options: DialogOptions<DialogResult>) => Promise<DialogResult>
  closeDialog: (value: DialogResult) => void
  /** Show a notification and return its id, so it can be updated or dismissed later. */
  pushToast: (toast: Omit<Toast, 'id'>) => number
  updateToast: (id: number, patch: Partial<Omit<Toast, 'id'>>) => void
  dismissToast: (id: number) => void
  showTooltip: (tooltip: TooltipState | null) => void
  setExplorerClipboard: (clipboard: ExplorerClipboard | null) => void
}

let nextId = 1
let nextDialogId = 1

export const useUi = create<UiState>()((set, get) => ({
  menu: null,
  dialog: null,
  toasts: [],
  tooltip: null,
  explorerClipboard: null,
  graphSearchRequests: 0,
  leftFilterRequests: 0,
  leftPanelToggles: 0,

  openMenu: (menu) => {
    const origin =
      menu.origin !== undefined
        ? menu.origin
        : !menu.anchor && typeof document !== 'undefined' && typeof document.elementFromPoint === 'function'
          ? document.elementFromPoint(menu.x, menu.y)
          : undefined
    set({
      menu: origin !== undefined ? { ...menu, origin } : menu,
      tooltip: null,
    })
  },

  closeMenu: () => {
    const { menu } = get()
    set({ menu: null })
    menu?.onClose?.()
  },

  showDialog: (options) =>
    new Promise((resolve) => {
      // Only one dialog at a time: resolve the previous one as cancelled.
      get().dialog?.resolve(null)
      set({ dialog: { ...options, resolve, id: nextDialogId++ }, menu: null, tooltip: null })
    }),

  closeDialog: (value) => {
    const { dialog, menu } = get()
    set({ dialog: null, menu: null })
    menu?.onClose?.()
    dialog?.resolve(value)
  },

  pushToast: (toast) => {
    const id = nextId++
    set((state) => ({ toasts: [...state.toasts.slice(-3), { ...toast, id }] }))
    // Errors and progress stay until dismissed; everything else disappears on its own.
    if (toast.kind !== 'error' && !toast.sticky) {
      setTimeout(() => {
        const current = get().toasts.find((item) => item.id === id)
        if (current && !current.sticky && current.kind !== 'error') get().dismissToast(id)
      }, toast.kind === 'success' ? 3500 : 6000)
    }
    return id
  },

  updateToast: (id, patch) =>
    set((state) => ({ toasts: state.toasts.map((toast) => (toast.id === id ? { ...toast, ...patch } : toast)) })),

  dismissToast: (id) => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) })),

  showTooltip: (tooltip) => set({ tooltip }),

  setExplorerClipboard: (explorerClipboard) => set({ explorerClipboard }),
}))

/** Ask the commit history search to take focus. */
export function requestGraphSearch(): void {
  useUi.setState((state) => ({ graphSearchRequests: state.graphSearchRequests + 1 }))
}

/** Ask the left panel filter box to take focus. */
export function requestLeftFilter(): void {
  useUi.setState((state) => ({ leftFilterRequests: state.leftFilterRequests + 1 }))
}

/** Ask the repository view to fold its left panel away, or open it again. */
export function requestLeftPanelToggle(): void {
  useUi.setState((state) => ({ leftPanelToggles: state.leftPanelToggles + 1 }))
}

/** Open a context menu at the pointer. */
export function openContextMenu(
  event: { clientX: number; clientY: number; target?: EventTarget | null; preventDefault(): void },
  items: MenuItem[],
): void {
  event.preventDefault()
  const origin = typeof Node !== 'undefined' && event.target instanceof Node ? event.target : null
  openMenuAt(event.clientX, event.clientY, items, origin)
}

/** Open a menu at a point in the window. */
export function openMenuAt(x: number, y: number, items: MenuItem[], origin?: Node | null): void {
  useUi.getState().openMenu(origin !== undefined ? { items, x, y, origin } : { items, x, y })
}

/** Open a menu hanging below an element, e.g. from a dropdown button. */
export function openDropdown(anchor: HTMLElement, items: MenuItem[]): void {
  const rect = anchor.getBoundingClientRect()
  useUi.getState().openMenu({ items, x: rect.left, y: rect.bottom + 4, anchor })
}

/** Open a menu rising above an element, e.g. from a button in the status bar. */
export function openDropup(anchor: HTMLElement, items: MenuItem[]): void {
  const rect = anchor.getBoundingClientRect()
  useUi.getState().openMenu({ items, x: rect.left, y: rect.top - 4, anchor, above: true })
}

export function toast(kind: ToastKind, message: string, detail?: string): number {
  // What the user was told went wrong, word for word: where a diagnosis starts.
  if (kind === 'error' || kind === 'warning') log[kind === 'error' ? 'error' : 'warn']('toast', message, detail ? { detail } : undefined)
  return useUi.getState().pushToast({ kind, message, detail })
}

/**
 * Tell the user an operation they started has finished. With `system` set, for the slow ones
 * such as a push, it is also posted to the system's notifications when the window is in the
 * background, as the toast would go unseen there.
 */
export function notifyDone(message: string, detail?: string, options: { system?: boolean } = {}): void {
  toast('success', message, detail)
  if (!options.system || document.hasFocus() || typeof Notification === 'undefined') return
  try {
    const notification = new Notification(message, { body: detail, silent: true })
    notification.onclick = () => window.focus()
  } catch {
    // Notifications are a courtesy: the toast is still there when the window is next looked at.
  }
}
