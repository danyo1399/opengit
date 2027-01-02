import { create } from 'zustand'
import type { ReactNode } from 'react'
import type { DialogOptions, DialogResult } from '@renderer/ui/dialogs'
import { log } from '@renderer/util/log'

export interface MenuItem {
  type?: 'item' | 'separator' | 'label'
  label?: string
  tip?: string
  icon?: ReactNode
  /** Optional stable selector forwarded as `data-testid` on the menuitem button. */
  testId?: string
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
  /** Optional auto-dismiss duration in ms (ignored for errors and sticky toasts). */
  durationMs?: number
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

export type LeftPanelView = 'list' | 'agents'

export interface LeftPanelForceExpand {
  id: number
  repoPath?: string
}

export interface GraphSearchRequest {
  id: number
  repoPath?: string
}

const LEFT_PANEL_VIEW_KEY = 'opengit.left-panel'
const LEFT_COLLAPSED_KEY = 'opengit.left-collapsed'
export const GRAPH_HIDDEN_KEY = 'opengit.graph-hidden'

function readStorage(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value)
  } catch {
    // Remembering left-panel presentation is a convenience only.
  }
}

function readLeftPanelView(): LeftPanelView {
  return readStorage(LEFT_PANEL_VIEW_KEY) === 'agents' ? 'agents' : 'list'
}

function readLeftPanelCollapsed(): boolean {
  return readStorage(LEFT_COLLAPSED_KEY) === 'true'
}

export function readGraphHidden(): boolean {
  return readStorage(GRAPH_HIDDEN_KEY) === 'true'
}

export interface UiState {
  menu: MenuState | null
  dialog: OpenDialog | null
  toasts: Toast[]
  tooltip: TooltipState | null
  /** Shared File Explorer clipboard entry, preserved across repository tabs and worktrees. */
  explorerClipboard: ExplorerClipboard | null
  /** Active tab in the repository left panel (`list` or `agents`), shared across tabs and restarts. */
  leftPanelView: LeftPanelView
  /** Whether the user folded the repository left panel away on non-file views. */
  leftPanelCollapsed: boolean
  /** One-shot request for a repository view to expand the left panel, even over a file or diff view. */
  leftPanelForceExpand: LeftPanelForceExpand | null
  /** Whether the user prefers to hide the center commit graph pane when a right-side panel is open. */
  graphHidden: boolean
  /** Consumable one-shot request to reveal the commit graph and focus its search input. */
  graphSearchRequest: GraphSearchRequest | null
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
  setLeftPanelView: (view: LeftPanelView) => void
  setLeftPanelCollapsed: (collapsed: boolean) => void
  clearLeftPanelForceExpand: (id: number) => void
  setGraphHidden: (hidden: boolean) => void
  clearGraphSearchRequest: (id: number) => void
}

let nextId = 1
let nextDialogId = 1
let nextLeftExpandId = 1
let nextGraphSearchId = 1
const toastTimers = new Map<number, ReturnType<typeof setTimeout>>()

function clearToastTimer(id: number): void {
  const timer = toastTimers.get(id)
  if (timer !== undefined) {
    clearTimeout(timer)
    toastTimers.delete(id)
  }
}

function scheduleToastAutoDismiss(toast: Toast, get: () => UiState): void {
  clearToastTimer(toast.id)
  // Errors and progress stay until dismissed; everything else disappears on its own.
  if (toast.kind === 'error' || toast.sticky) return
  const delayMs =
    typeof toast.durationMs === 'number' && Number.isFinite(toast.durationMs) && toast.durationMs > 0
      ? toast.durationMs
      : toast.kind === 'success'
        ? 3500
        : 6000
  const timer = setTimeout(() => {
    toastTimers.delete(toast.id)
    const current = get().toasts.find((item) => item.id === toast.id)
    if (current && !current.sticky && current.kind !== 'error') get().dismissToast(toast.id)
  }, delayMs)
  toastTimers.set(toast.id, timer)
}

export const useUi = create<UiState>()((set, get) => ({
  menu: null,
  dialog: null,
  toasts: [],
  tooltip: null,
  explorerClipboard: null,
  leftPanelView: readLeftPanelView(),
  leftPanelCollapsed: readLeftPanelCollapsed(),
  leftPanelForceExpand: null,
  graphHidden: readGraphHidden(),
  graphSearchRequest: null,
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
    const created: Toast = { ...toast, id }
    const evicted = get().toasts.slice(0, Math.max(0, get().toasts.length - 3))
    for (const item of evicted) clearToastTimer(item.id)
    set((state) => ({ toasts: [...state.toasts.slice(-3), created] }))
    scheduleToastAutoDismiss(created, get)
    return id
  },

  updateToast: (id, patch) => {
    let updated: Toast | null = null
    set((state) => ({
      toasts: state.toasts.map((toast) => {
        if (toast.id !== id) return toast
        updated = { ...toast, ...patch }
        return updated
      }),
    }))
    if (updated) scheduleToastAutoDismiss(updated, get)
  },

  dismissToast: (id) => {
    clearToastTimer(id)
    set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }))
  },

  showTooltip: (tooltip) => set({ tooltip }),

  setExplorerClipboard: (explorerClipboard) => set({ explorerClipboard }),

  setLeftPanelView: (leftPanelView) => {
    writeStorage(LEFT_PANEL_VIEW_KEY, leftPanelView)
    set({ leftPanelView })
  },

  setLeftPanelCollapsed: (leftPanelCollapsed) => {
    writeStorage(LEFT_COLLAPSED_KEY, String(leftPanelCollapsed))
    set({ leftPanelCollapsed })
  },

  clearLeftPanelForceExpand: (id) =>
    set((state) => (state.leftPanelForceExpand?.id === id ? { leftPanelForceExpand: null } : state)),

  setGraphHidden: (graphHidden) => {
    writeStorage(GRAPH_HIDDEN_KEY, String(graphHidden))
    set({ graphHidden })
  },

  clearGraphSearchRequest: (id) =>
    set((state) => (state.graphSearchRequest?.id === id ? { graphSearchRequest: null } : state)),
}))

/** Reveal the commit graph and record a consumable request to focus its search box. */
export function requestGraphSearch(repoPath?: string): number {
  const id = nextGraphSearchId++
  writeStorage(GRAPH_HIDDEN_KEY, 'false')
  useUi.setState({
    graphHidden: false,
    graphSearchRequest: { id, ...(repoPath ? { repoPath } : {}) },
  })
  return id
}

/** Ask the left panel filter box to take focus. */
export function requestLeftFilter(): void {
  useUi.setState((state) => ({ leftFilterRequests: state.leftFilterRequests + 1 }))
}

/** Ask the repository view to fold its left panel away, or open it again. */
export function requestLeftPanelToggle(): void {
  useUi.setState((state) => ({ leftPanelToggles: state.leftPanelToggles + 1 }))
}

/**
 * Switch the repository left panel to the Agents list and ensure it is expanded,
 * including when the target repository tab currently displays a file or diff view.
 */
export function showLeftAgentsPanel(repoPath?: string): void {
  writeStorage(LEFT_PANEL_VIEW_KEY, 'agents')
  writeStorage(LEFT_COLLAPSED_KEY, 'false')
  useUi.setState({
    leftPanelView: 'agents',
    leftPanelCollapsed: false,
    leftPanelForceExpand: { id: nextLeftExpandId++, ...(repoPath ? { repoPath } : {}) },
  })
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
export function openDropdown(
  anchor: HTMLElement,
  items: MenuItem[],
  options?: { onClose?: () => void },
): void {
  const rect = anchor.getBoundingClientRect()
  useUi.getState().openMenu({
    items,
    x: rect.left,
    y: rect.bottom + 4,
    anchor,
    ...(options?.onClose ? { onClose: options.onClose } : {}),
  })
}

/** Open a menu rising above an element, e.g. from a button in the status bar. */
export function openDropup(anchor: HTMLElement, items: MenuItem[]): void {
  const rect = anchor.getBoundingClientRect()
  useUi.getState().openMenu({ items, x: rect.left, y: rect.top - 4, anchor, above: true })
}

export function toast(
  kind: ToastKind,
  message: string,
  detail?: string,
  options?: { sticky?: boolean; durationMs?: number },
): number {
  // What the user was told went wrong, word for word: where a diagnosis starts.
  if (kind === 'error' || kind === 'warning') log[kind === 'error' ? 'error' : 'warn']('toast', message, detail ? { detail } : undefined)
  return useUi.getState().pushToast({
    kind,
    message,
    detail,
    ...(options?.sticky !== undefined ? { sticky: options.sticky } : {}),
    ...(options?.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
  })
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
