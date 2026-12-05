import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, Trash2, X } from 'lucide-react'
import { IconButton } from './Button'

export interface ImagePreviewItem {
  key: number | string
  name: string
  src: string
  detail?: string
}

export interface ImagePreviewModalProps {
  items: readonly ImagePreviewItem[]
  activeIndex: number
  onSelect: (index: number) => void
  onClose: () => void
  onRemove?: (item: ImagePreviewItem) => void
}

/**
 * Full-screen lightbox modal for previewing attached images/screenshots.
 * Supports keyboard navigation (Escape, ArrowLeft, ArrowRight), backdrop click to close,
 * focus restoration, and optional attachment removal.
 */
export function ImagePreviewModal({ items, activeIndex, onSelect, onClose, onRemove }: ImagePreviewModalProps) {
  const modalRef = useRef<HTMLDivElement>(null)
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const active = activeIndex >= 0 && activeIndex < items.length ? items[activeIndex] : undefined
  const loadFailed = Boolean(active && failedSrc === active.src)

  // Focus the modal on mount and restore focus to the trigger when unmounted.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    modalRef.current?.focus()
    return () => {
      if (previous?.isConnected) previous.focus()
    }
  }, [])

  // Capture Escape and arrow keys before underlying dialogs or views handle them.
  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
        return
      }
      if (items.length <= 1) return
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        event.stopPropagation()
        onSelect((activeIndex - 1 + items.length) % items.length)
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        event.stopPropagation()
        onSelect((activeIndex + 1) % items.length)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [active, activeIndex, items.length, onClose, onSelect])

  if (!active) return null

  return createPortal(
    <div
      ref={modalRef}
      className="og-image-preview"
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${active.name}`}
      data-testid="image-preview-modal"
      data-escape-layer="true"
      tabIndex={-1}
      onMouseDown={(event) => {
        event.stopPropagation()
        if (event.target === event.currentTarget) onClose()
      }}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="og-image-preview__frame">
        <div className="og-image-preview__header">
          <div className="og-image-preview__meta">
            <div className="og-image-preview__name" data-testid="image-preview-name">
              {active.name}
            </div>
            {active.detail && (
              <div className="og-image-preview__detail" data-testid="image-preview-detail" title={active.detail}>
                {active.detail}
              </div>
            )}
          </div>
          <div className="og-image-preview__actions">
            {items.length > 1 && (
              <span className="og-image-preview__counter" data-testid="image-preview-counter">
                {activeIndex + 1} / {items.length}
              </span>
            )}
            {onRemove && (
              <IconButton
                icon={Trash2}
                label={`Remove ${active.name}`}
                tip="Remove attachment"
                size="sm"
                data-testid="image-preview-remove"
                onClick={() => onRemove(active)}
              />
            )}
            <IconButton
              icon={X}
              label="Close preview"
              tip="Close (Esc)"
              size="sm"
              data-testid="image-preview-close"
              onClick={onClose}
            />
          </div>
        </div>
        <div className="og-image-preview__stage">
          {items.length > 1 && (
            <button
              type="button"
              className="og-image-preview__nav og-image-preview__nav--prev"
              aria-label="Previous image"
              data-testid="image-preview-prev"
              onClick={() => onSelect((activeIndex - 1 + items.length) % items.length)}
            >
              <ChevronLeft aria-hidden />
            </button>
          )}
          {loadFailed ? (
            <div className="og-image-preview__fallback" data-testid="image-preview-fallback">
              Preview unavailable for this image.
            </div>
          ) : (
            <img
              className="og-image-preview__img"
              data-testid="image-preview-img"
              src={active.src}
              alt={active.name}
              onError={() => setFailedSrc(active.src)}
            />
          )}
          {items.length > 1 && (
            <button
              type="button"
              className="og-image-preview__nav og-image-preview__nav--next"
              aria-label="Next image"
              data-testid="image-preview-next"
              onClick={() => onSelect((activeIndex + 1) % items.length)}
            >
              <ChevronRight aria-hidden />
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}
