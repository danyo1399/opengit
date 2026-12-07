export interface AutoGrowMetrics {
  contentHeight: number
  minHeight: number
  maxHeight: number
}

export interface AutoGrowResult {
  height: number
  overflows: boolean
}

/** Compute the clamped height and overflow state for an auto-growing textarea. */
export function computeAutoGrowHeight({ contentHeight, minHeight, maxHeight }: AutoGrowMetrics): AutoGrowResult {
  const floor = Math.max(0, Math.ceil(minHeight))
  const ceiling = Math.max(floor, Math.floor(maxHeight))
  const target = Math.max(floor, Math.ceil(contentHeight))
  const height = Math.min(target, ceiling)
  const overflows = target > ceiling + 1
  return { height, overflows }
}

/**
 * Resize a dialog textarea to fit its content up to the available vertical space inside
 * `.og-dialog__body` before scrolling internally, avoiding an outer dialog scrollbar.
 */
export function syncDialogTextAreaHeight(textarea: HTMLTextAreaElement): void {
  if (textarea.offsetWidth === 0) {
    textarea.style.removeProperty('height')
    textarea.style.removeProperty('overflow-y')
    return
  }

  const prevScrollTop = textarea.scrollTop
  const style = getComputedStyle(textarea)
  const borderY = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0)
  const minHeight = parseFloat(style.minHeight) || 0

  // Reset height and overflow so scrollHeight reflects natural content without a transient scrollbar.
  textarea.style.height = 'auto'
  textarea.style.overflowY = 'hidden'
  const contentHeight = textarea.scrollHeight + borderY

  const dialog = textarea.closest<HTMLElement>('.og-dialog')
  const dialogBody = textarea.closest<HTMLElement>('.og-dialog__body')
  let maxHeight = Math.max(minHeight, Math.floor(window.innerHeight * 0.5))

  if (dialog && dialogBody) {
    const dialogStyle = getComputedStyle(dialog)
    const parsedMaxDialog = parseFloat(dialogStyle.maxHeight)
    const maxDialogHeight = Number.isFinite(parsedMaxDialog) ? parsedMaxDialog : window.innerHeight - 64
    const dialogBorderY =
      (parseFloat(dialogStyle.borderTopWidth) || 0) + (parseFloat(dialogStyle.borderBottomWidth) || 0)

    // Measure unscaled layout heights (offsetHeight) because .og-dialog runs a scale transform animation on mount.
    let dialogChromeHeight = dialogBorderY
    for (const child of dialog.children) {
      if (child === dialogBody || !(child instanceof HTMLElement)) continue
      const childStyle = getComputedStyle(child)
      const marginY = (parseFloat(childStyle.marginTop) || 0) + (parseFloat(childStyle.marginBottom) || 0)
      dialogChromeHeight += child.offsetHeight + marginY
    }

    const bodyStyle = getComputedStyle(dialogBody)
    const bodyBorderY = (parseFloat(bodyStyle.borderTopWidth) || 0) + (parseFloat(bodyStyle.borderBottomWidth) || 0)
    const maxBodyClientHeight = maxDialogHeight - dialogChromeHeight - bodyBorderY
    const otherBodyHeight = dialogBody.scrollHeight - textarea.offsetHeight
    maxHeight = Math.max(minHeight, Math.floor(maxBodyClientHeight - otherBodyHeight))
  }

  const result = computeAutoGrowHeight({ contentHeight, minHeight, maxHeight })
  textarea.style.height = `${result.height}px`
  textarea.style.overflowY = result.overflows ? 'auto' : 'hidden'

  if (dialogBody && result.height > minHeight) {
    const outerOverflow = dialogBody.scrollHeight - dialogBody.clientHeight
    if (outerOverflow > 0) {
      const adjusted = computeAutoGrowHeight({
        contentHeight,
        minHeight,
        maxHeight: result.height - outerOverflow,
      })
      textarea.style.height = `${adjusted.height}px`
      textarea.style.overflowY = adjusted.overflows ? 'auto' : 'hidden'
      textarea.scrollTop = adjusted.overflows ? prevScrollTop : 0
      return
    }
  }

  textarea.scrollTop = result.overflows ? prevScrollTop : 0
}
