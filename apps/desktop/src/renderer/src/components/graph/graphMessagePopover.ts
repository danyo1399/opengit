/** Dwell-hover timing and viewport placement helpers for the commit message popover. */

export const MESSAGE_POPOVER_DELAY = 1000
export const MESSAGE_POPOVER_CLOSE_DELAY = 150
export const POPOVER_GAP = 4
export const POPOVER_EDGE = 8
export const POPOVER_MAX_HEIGHT = 360

export interface PopoverAnchor {
  left: number
  top: number
  bottom: number
}

export interface PopoverPlacement {
  left: number
  top: number
  maxHeight: number
  placement: 'below' | 'above'
}

export interface MessageHoverController<T> {
  pointerMove: (key: string | null, x: number, y: number, payload: T | null) => void
  pointerLeaveTrigger: (enteredPopover: boolean) => void
  pointerEnterPopover: () => void
  pointerLeavePopover: (enteredOpenTrigger: boolean) => void
  dismiss: () => void
  dispose: () => void
}

export interface MessageHoverControllerOptions<T> {
  onOpen: (target: T) => boolean | void
  onClose: () => void
  openDelay?: number
  closeDelay?: number
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value))
}

/**
 * Position a commit message popover relative to its row message cell and pointer X coordinate.
 * Keeps the popover aligned to the message column unless the pointer is outside its bounds,
 * prefers placing below the row when it fits (or when there is at least as much space below),
 * and clamps all edges inside the viewport.
 */
export function positionCommitMessagePopover(
  anchor: PopoverAnchor,
  pointerX: number,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): PopoverPlacement {
  let left = anchor.left
  if (pointerX < left + 16 || pointerX > left + size.width - 16) {
    left = Math.round(pointerX - size.width / 2)
  }
  const maxLeft = Math.max(POPOVER_EDGE, viewport.width - POPOVER_EDGE - size.width)
  left = clamp(left, POPOVER_EDGE, maxLeft)

  const spaceBelow = Math.max(0, viewport.height - anchor.bottom - POPOVER_GAP - POPOVER_EDGE)
  const spaceAbove = Math.max(0, anchor.top - POPOVER_GAP - POPOVER_EDGE)
  const placement: 'below' | 'above' = size.height <= spaceBelow || spaceBelow >= spaceAbove ? 'below' : 'above'
  const available = placement === 'below' ? spaceBelow : spaceAbove
  const maxHeight = Math.max(60, Math.min(POPOVER_MAX_HEIGHT, available) - 2)
  const effectiveHeight = Math.min(size.height, maxHeight + 2)
  const top =
    placement === 'below'
      ? anchor.bottom + POPOVER_GAP
      : Math.max(POPOVER_EDGE, anchor.top - POPOVER_GAP - effectiveHeight)

  return { left, top, maxHeight, placement }
}

/**
 * Create a state machine that opens a popover after hovering still for `openDelay` ms,
 * resets on pointer motion, keeps open while hovered over the trigger or popover,
 * and closes after a short grace period (`closeDelay`) upon leaving.
 */
export function createMessageHoverController<T>({
  onOpen,
  onClose,
  openDelay = MESSAGE_POPOVER_DELAY,
  closeDelay = MESSAGE_POPOVER_CLOSE_DELAY,
}: MessageHoverControllerOptions<T>): MessageHoverController<T> {
  let openKey: string | null = null
  let pendingKey: string | null = null
  let lastX = 0
  let lastY = 0
  let overPopover = false
  let openTimer: ReturnType<typeof setTimeout> | undefined
  let closeTimer: ReturnType<typeof setTimeout> | undefined

  const clearOpenTimer = () => {
    if (openTimer !== undefined) {
      clearTimeout(openTimer)
      openTimer = undefined
    }
  }

  const clearCloseTimer = () => {
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer)
      closeTimer = undefined
    }
  }

  const scheduleClose = () => {
    if (closeTimer !== undefined) return
    closeTimer = setTimeout(() => {
      closeTimer = undefined
      if (openKey !== null) {
        openKey = null
        onClose()
      }
    }, closeDelay)
  }

  return {
    pointerMove(key, x, y, payload) {
      if (key !== null && payload !== null) {
        if (openKey === key) {
          clearCloseTimer()
          return
        }
        if (openKey !== null && openKey !== key) {
          clearCloseTimer()
          openKey = null
          onClose()
        }
        if (pendingKey === key && x === lastX && y === lastY) {
          return
        }
        clearOpenTimer()
        pendingKey = key
        lastX = x
        lastY = y
        openTimer = setTimeout(() => {
          openTimer = undefined
          pendingKey = null
          openKey = onOpen(payload) === false ? null : key
        }, openDelay)
      } else {
        clearOpenTimer()
        pendingKey = null
        if (openKey !== null && !overPopover) {
          scheduleClose()
        }
      }
    },

    pointerLeaveTrigger(enteredPopover) {
      clearOpenTimer()
      pendingKey = null
      if (openKey !== null && !enteredPopover && !overPopover) {
        scheduleClose()
      }
    },

    pointerEnterPopover() {
      overPopover = true
      clearCloseTimer()
    },

    pointerLeavePopover(enteredOpenTrigger) {
      overPopover = false
      if (openKey !== null && !enteredOpenTrigger) {
        scheduleClose()
      }
    },

    dismiss() {
      clearOpenTimer()
      clearCloseTimer()
      pendingKey = null
      overPopover = false
      if (openKey !== null) {
        openKey = null
        onClose()
      }
    },

    dispose() {
      clearOpenTimer()
      clearCloseTimer()
      openKey = null
      pendingKey = null
      overPopover = false
    },
  }
}
