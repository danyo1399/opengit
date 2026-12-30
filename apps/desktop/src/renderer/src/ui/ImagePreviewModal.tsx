import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, Trash2, X, ZoomIn, ZoomOut } from 'lucide-react'
import { fitZoom, formatZoomPercent, MAX_ZOOM, MIN_ZOOM, stepZoom } from '@renderer/components/code/imageUtils'
import { cx } from '@renderer/util/cx'
import { BOTS_CLOSE_OVERLAY_EVENT } from '@renderer/util/windowNavigation'
import { Button, IconButton } from './Button'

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

type ZoomMode = 'fit' | number

/**
 * Full-screen lightbox modal for previewing attached images/screenshots.
 * Supports fit/100% zoom, drag-to-pan, keyboard navigation (Escape, ArrowLeft, ArrowRight,
 * +, -, 0, 1), backdrop click to close, focus restoration, and optional attachment removal.
 */
export function ImagePreviewModal({ items, activeIndex, onSelect, onClose, onRemove }: ImagePreviewModalProps) {
  const modalRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const panRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    scrollLeft: number
    scrollTop: number
    dragged: boolean
  } | null>(null)
  const suppressClickRef = useRef(false)

  const [zoom, setZoom] = useState<ZoomMode>('fit')
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null)
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const [pannable, setPannable] = useState(false)
  const [panning, setPanning] = useState(false)

  const active = activeIndex >= 0 && activeIndex < items.length ? items[activeIndex] : undefined
  const activeSrc = active?.src
  const loadFailed = Boolean(active && failedSrc === active.src)

  const horizontalPadding = items.length > 1 ? 112 : 40
  const verticalPadding = 40
  const availableW = Math.max(1, viewportSize.width - horizontalPadding)
  const availableH = Math.max(1, viewportSize.height - verticalPadding)
  const effectiveScale =
    zoom === 'fit' ? fitZoom(naturalSize?.width ?? 0, naturalSize?.height ?? 0, availableW, availableH, 0) : zoom
  const effectiveScaleRef = useRef(effectiveScale)
  effectiveScaleRef.current = effectiveScale

  // Focus the modal on mount and restore focus to the trigger when unmounted.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    modalRef.current?.focus()
    return () => {
      if (previous?.isConnected) previous.focus()
    }
  }, [])

  // Close the lightbox before any underlying search bar or window on Cmd/Ctrl+W.
  useEffect(() => {
    const onCloseOverlay = (event: Event) => {
      if (event.defaultPrevented) return
      event.preventDefault()
      onClose()
    }
    window.addEventListener(BOTS_CLOSE_OVERLAY_EVENT, onCloseOverlay, true)
    return () => window.removeEventListener(BOTS_CLOSE_OVERLAY_EVENT, onCloseOverlay, true)
  }, [onClose])

  // Track stage dimensions so fit-mode percentage and zoom transitions stay accurate.
  useLayoutEffect(() => {
    if (!active) return
    const stage = stageRef.current
    if (!stage) return
    const update = () => {
      setViewportSize((prev) =>
        prev.width === stage.clientWidth && prev.height === stage.clientHeight
          ? prev
          : { width: stage.clientWidth, height: stage.clientHeight },
      )
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(stage)
    return () => observer.disconnect()
  }, [Boolean(active)])

  // Reset zoom/pan and measure intrinsic dimensions when the active image changes.
  useEffect(() => {
    setZoom('fit')
    panRef.current = null
    setPanning(false)
    suppressClickRef.current = false
    const stage = stageRef.current
    if (stage) {
      stage.scrollLeft = 0
      stage.scrollTop = 0
    }
    const img = imgRef.current
    if (activeSrc && img && img.complete && img.naturalWidth > 0) {
      setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight })
    } else {
      setNaturalSize(null)
    }
  }, [activeSrc])

  // Check whether the stage overflows so drag-to-pan cursor and handlers only engage when scrollable.
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage || loadFailed || !activeSrc) {
      setPannable(false)
      return
    }
    const checkOverflow = () => {
      const canPan = stage.scrollWidth > stage.clientWidth + 1 || stage.scrollHeight > stage.clientHeight + 1
      setPannable(canPan)
    }
    checkOverflow()
    const frame = requestAnimationFrame(checkOverflow)
    return () => cancelAnimationFrame(frame)
  }, [zoom, naturalSize, viewportSize, activeSrc, loadFailed])

  // Support Ctrl/Cmd+wheel and trackpad pinch-to-zoom over the preview stage.
  useEffect(() => {
    if (!active) return
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      if (event.deltaY === 0 || loadFailed) return
      const direction: 1 | -1 = event.deltaY < 0 ? 1 : -1
      setZoom((prev) => stepZoom(prev === 'fit' ? effectiveScaleRef.current : prev, direction))
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [Boolean(active), loadFailed])

  // Capture Escape, zoom keys, and arrow navigation before underlying dialogs or views handle them.
  useEffect(() => {
    if (!active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
        return
      }
      if (!event.metaKey && !event.ctrlKey && !event.altKey) {
        if (!loadFailed) {
          if (event.key === '+' || event.key === '=') {
            event.preventDefault()
            event.stopPropagation()
            setZoom((prev) => stepZoom(prev === 'fit' ? effectiveScaleRef.current : prev, 1))
            return
          }
          if (event.key === '-') {
            event.preventDefault()
            event.stopPropagation()
            setZoom((prev) => stepZoom(prev === 'fit' ? effectiveScaleRef.current : prev, -1))
            return
          }
          if (event.key === '0') {
            event.preventDefault()
            event.stopPropagation()
            setZoom('fit')
            return
          }
          if (event.key === '1') {
            event.preventDefault()
            event.stopPropagation()
            setZoom(1)
            return
          }
        }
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
  }, [active, activeIndex, items.length, loadFailed, onClose, onSelect])

  if (!active) return null

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || loadFailed) return
    const stage = stageRef.current
    if (!stage) return
    if (stage.scrollWidth <= stage.clientWidth + 1 && stage.scrollHeight <= stage.clientHeight + 1) return
    event.preventDefault()
    panRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      scrollLeft: stage.scrollLeft,
      scrollTop: stage.scrollTop,
      dragged: false,
    }
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const activePan = panRef.current
    const stage = stageRef.current
    if (!activePan || !stage) return
    const dx = event.clientX - activePan.startX
    const dy = event.clientY - activePan.startY
    if (!activePan.dragged && Math.hypot(dx, dy) > 4) {
      activePan.dragged = true
      setPanning(true)
      stage.setPointerCapture(activePan.pointerId)
    }
    if (activePan.dragged) {
      stage.scrollLeft = activePan.scrollLeft - dx
      stage.scrollTop = activePan.scrollTop - dy
    }
  }

  const endPan = () => {
    if (!panRef.current) return
    if (panRef.current.dragged) suppressClickRef.current = true
    panRef.current = null
    setPanning(false)
  }

  const hasIntrinsicSize = Boolean(naturalSize && naturalSize.width > 0 && naturalSize.height > 0)
  let imgStyle: CSSProperties | undefined
  let sizedByPixels = false
  if (typeof zoom === 'number') {
    if (hasIntrinsicSize && naturalSize) {
      imgStyle = {
        width: Math.max(1, Math.round(naturalSize.width * zoom)),
        height: Math.max(1, Math.round(naturalSize.height * zoom)),
      }
      sizedByPixels = true
    } else {
      imgStyle = {
        transform: `scale(${zoom})`,
        transformOrigin: 'center center',
      }
    }
  }

  const readoutLabel =
    zoom === 'fit' && effectiveScale < 0.99 ? `Fit (${formatZoomPercent(effectiveScale)})` : formatZoomPercent(effectiveScale)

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
            {(active.detail || (hasIntrinsicSize && naturalSize)) && (
              <div className="og-image-preview__submeta">
                {active.detail && (
                  <div className="og-image-preview__detail" data-testid="image-preview-detail" title={active.detail}>
                    {active.detail}
                  </div>
                )}
                {hasIntrinsicSize && naturalSize && (
                  <span className="og-image-preview__dimensions" data-testid="image-preview-dimensions">
                    {naturalSize.width} × {naturalSize.height}
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="og-image-preview__actions">
            {!loadFailed && (
              <div className="og-image-preview__zoom">
                <IconButton
                  icon={ZoomOut}
                  label="Zoom out"
                  tip="Zoom out (-)"
                  size="sm"
                  disabled={effectiveScale <= MIN_ZOOM + 1e-4}
                  data-testid="image-preview-zoom-out"
                  onClick={() => setZoom((prev) => stepZoom(prev === 'fit' ? effectiveScale : prev, -1))}
                />
                <button
                  type="button"
                  className="og-image-preview__zoom-readout"
                  data-testid="image-preview-zoom-readout"
                  data-tip="Toggle fit / 100%"
                  onClick={() => setZoom((prev) => (prev === 'fit' ? 1 : 'fit'))}
                >
                  {readoutLabel}
                </button>
                <IconButton
                  icon={ZoomIn}
                  label="Zoom in"
                  tip="Zoom in (+)"
                  size="sm"
                  disabled={effectiveScale >= MAX_ZOOM - 1e-4}
                  data-testid="image-preview-zoom-in"
                  onClick={() => setZoom((prev) => stepZoom(prev === 'fit' ? effectiveScale : prev, 1))}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  className={cx('og-image-preview__preset', zoom === 'fit' && 'og-image-preview__preset--active')}
                  aria-pressed={zoom === 'fit'}
                  data-testid="image-preview-zoom-fit"
                  data-tip="Fit to view (0)"
                  onClick={() => setZoom('fit')}
                >
                  Fit
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className={cx('og-image-preview__preset', zoom === 1 && 'og-image-preview__preset--active')}
                  aria-pressed={zoom === 1}
                  data-testid="image-preview-zoom-actual"
                  data-tip="Actual size (1)"
                  onClick={() => setZoom(1)}
                >
                  100%
                </Button>
              </div>
            )}
            {items.length > 1 && (
              <span className="og-image-preview__counter" data-testid="image-preview-counter">
                {activeIndex + 1} / {items.length}
              </span>
            )}
            {(onRemove || !loadFailed || items.length > 1) && <span className="og-image-preview__divider" aria-hidden />}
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
        <div className="og-image-preview__body">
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
          <div
            ref={stageRef}
            className={cx(
              'og-image-preview__stage',
              items.length > 1 && 'og-image-preview__stage--has-nav',
              pannable && 'og-image-preview__stage--pannable',
              panning && 'og-image-preview__stage--panning',
            )}
            data-testid="image-preview-stage"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endPan}
            onPointerCancel={endPan}
          >
            {loadFailed ? (
              <div className="og-image-preview__fallback" data-testid="image-preview-fallback">
                Preview unavailable for this image.
              </div>
            ) : (
              <img
                ref={imgRef}
                className={cx(
                  'og-image-preview__img',
                  sizedByPixels ? 'og-image-preview__img--sized' : 'og-image-preview__img--fit',
                  !pannable && (zoom === 'fit' ? 'og-image-preview__img--zoom-in' : 'og-image-preview__img--zoom-out'),
                )}
                style={imgStyle}
                data-testid="image-preview-img"
                src={active.src}
                alt={active.name}
                draggable={false}
                onClick={() => {
                  if (suppressClickRef.current) {
                    suppressClickRef.current = false
                    return
                  }
                  setZoom((prev) => (prev === 'fit' ? (effectiveScale < 0.99 ? 1 : 2) : 'fit'))
                }}
                onLoad={(event) => {
                  const { naturalWidth, naturalHeight } = event.currentTarget
                  setNaturalSize({ width: naturalWidth, height: naturalHeight })
                  if (failedSrc === active.src) setFailedSrc(null)
                }}
                onError={() => {
                  setNaturalSize(null)
                  setFailedSrc(active.src)
                }}
              />
            )}
          </div>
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
