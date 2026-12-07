import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { ImageOff, ZoomIn, ZoomOut } from 'lucide-react'
import { useUi } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, SegmentedControl } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { baseName, fileSize } from '@renderer/util/format'
import { fitZoom, formatZoomPercent, imageFormatLabel, MAX_ZOOM, MIN_ZOOM, stepZoom } from './imageUtils'
import './ImageView.css'

type ZoomMode = 'fit' | number
type BackdropMode = 'checker' | 'dark' | 'light'

interface ImageViewProps {
  /** Data URL (or SVG UTF-8 data URL) of the image to display. */
  src: string
  /** Repository-relative file path, used for accessible labels and format fallback. */
  path: string
  /** Detected MIME type of the image when known. */
  mimeType?: string
  /** Byte size of the image file when known. */
  byteSize?: number
}

/** Interactive viewer for raster images and rendered SVGs inside FileView. */
export function ImageView({ src, path, mimeType, byteSize }: ImageViewProps) {
  const stageRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const panRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    scrollLeft: number
    scrollTop: number
  } | null>(null)

  const [zoom, setZoom] = useState<ZoomMode>('fit')
  const [backdrop, setBackdrop] = useState<BackdropMode>('checker')
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null)
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const [pannable, setPannable] = useState(false)
  const [panning, setPanning] = useState(false)

  const loadError = failedSrc === src
  const effectiveScale =
    zoom === 'fit'
      ? fitZoom(naturalSize?.width ?? 0, naturalSize?.height ?? 0, viewportSize.width, viewportSize.height)
      : zoom
  const effectiveScaleRef = useRef(effectiveScale)
  effectiveScaleRef.current = effectiveScale

  // Track stage dimensions so fit-mode percentage and zoom transitions stay accurate.
  useLayoutEffect(() => {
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
  }, [])

  // Reset measured dimensions on source change and handle cached images that complete synchronously.
  useEffect(() => {
    const img = imgRef.current
    if (img && img.complete && img.naturalWidth > 0) {
      setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight })
    } else {
      setNaturalSize(null)
    }
  }, [src])

  // Check whether the stage overflows so drag-to-pan cursor and handlers only engage when scrollable.
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage || loadError) {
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
  }, [zoom, naturalSize, viewportSize, src, loadError])

  // Support Ctrl/Cmd+wheel and trackpad pinch-to-zoom over the image stage.
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      if (event.deltaY === 0) return
      const direction: 1 | -1 = event.deltaY < 0 ? 1 : -1
      setZoom((prev) => stepZoom(prev === 'fit' ? effectiveScaleRef.current : prev, direction))
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [])

  // Unmodified +, -, 0, 1 shortcuts control image zoom without colliding with app-wide Mod+zoom or Escape.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (useUi.getState().dialog || useUi.getState().menu) return
      const active = document.activeElement
      if (
        active instanceof Element &&
        active.closest('input, textarea, select, [contenteditable="true"], .og-terminal')
      ) {
        return
      }
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        setZoom((prev) => stepZoom(prev === 'fit' ? effectiveScaleRef.current : prev, 1))
      } else if (event.key === '-') {
        event.preventDefault()
        setZoom((prev) => stepZoom(prev === 'fit' ? effectiveScaleRef.current : prev, -1))
      } else if (event.key === '0') {
        event.preventDefault()
        setZoom('fit')
      } else if (event.key === '1') {
        event.preventDefault()
        setZoom(1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || loadError) return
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
    }
    setPanning(true)
    stage.setPointerCapture(event.pointerId)
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const activePan = panRef.current
    const stage = stageRef.current
    if (!activePan || !stage) return
    stage.scrollLeft = activePan.scrollLeft - (event.clientX - activePan.startX)
    stage.scrollTop = activePan.scrollTop - (event.clientY - activePan.startY)
  }

  const endPan = () => {
    if (!panRef.current) return
    panRef.current = null
    setPanning(false)
  }

  const toggleDoubleClickZoom = () => {
    if (loadError) return
    setZoom((prev) => (prev === 'fit' ? (effectiveScale < 0.99 ? 1 : 2) : 'fit'))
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

  const pixelated = effectiveScale >= 2 && mimeType !== 'image/svg+xml'
  const readoutLabel =
    zoom === 'fit' && effectiveScale < 0.99 ? `Fit (${formatZoomPercent(effectiveScale)})` : formatZoomPercent(effectiveScale)

  return (
    <div className="og-imageview" data-testid="image-view">
      <div
        ref={stageRef}
        className={cx(
          'og-imageview__stage',
          pannable && 'og-imageview__stage--pannable',
          panning && 'og-imageview__stage--panning',
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPan}
        onPointerCancel={endPan}
      >
        {loadError ? (
          <div className="og-imageview__error">
            <EmptyState icon={ImageOff} title="This image could not be displayed">
              The file could not be decoded as an image.
            </EmptyState>
          </div>
        ) : (
          <div
            className={cx(
              'og-imageview__frame',
              `og-imageview__frame--${backdrop}`,
              zoom === 'fit' && 'og-imageview__frame--fit',
            )}
            data-testid="image-view-frame"
            data-backdrop={backdrop}
            onDoubleClick={toggleDoubleClickZoom}
          >
            <img
              ref={imgRef}
              className={cx(
                'og-imageview__img',
                sizedByPixels ? 'og-imageview__img--sized' : 'og-imageview__img--fit',
                pixelated && 'og-imageview__img--pixelated',
              )}
              style={imgStyle}
              src={src}
              alt={baseName(path)}
              draggable={false}
              data-testid="image-view-img"
              onLoad={(event) => {
                const { naturalWidth, naturalHeight } = event.currentTarget
                setNaturalSize({ width: naturalWidth, height: naturalHeight })
                if (failedSrc === src) setFailedSrc(null)
              }}
              onError={() => {
                setNaturalSize(null)
                setFailedSrc(src)
              }}
            />
          </div>
        )}
      </div>

      <div className="og-imageview__bar" data-testid="image-view-bar">
        <div className="og-imageview__meta">
          <span className="og-imageview__format" data-testid="image-view-format">
            {imageFormatLabel(mimeType, path)}
          </span>
          {hasIntrinsicSize && naturalSize && (
            <span data-testid="image-view-dimensions">
              {naturalSize.width} × {naturalSize.height}
            </span>
          )}
          {byteSize !== undefined && <span data-testid="image-view-size">{fileSize(byteSize)}</span>}
        </div>

        <div className="og-imageview__controls">
          <SegmentedControl
            label="Image background"
            className="og-imageview__backdrop"
            value={backdrop}
            onChange={setBackdrop}
            options={[
              { value: 'checker', label: 'Grid', tip: 'Checkerboard background' },
              { value: 'dark', label: 'Dark', tip: 'Dark background' },
              { value: 'light', label: 'Light', tip: 'Light background' },
            ]}
          />
          <IconButton
            icon={ZoomOut}
            label="Zoom out"
            tip="Zoom out (-)"
            size="sm"
            disabled={loadError || effectiveScale <= MIN_ZOOM + 1e-4}
            data-testid="image-zoom-out"
            onClick={() => setZoom((prev) => stepZoom(prev === 'fit' ? effectiveScale : prev, -1))}
          />
          <button
            type="button"
            className="og-imageview__zoom-readout"
            data-testid="image-zoom-readout"
            data-tip="Toggle fit / 100%"
            disabled={loadError}
            onClick={() => setZoom((prev) => (prev === 'fit' ? 1 : 'fit'))}
          >
            {readoutLabel}
          </button>
          <IconButton
            icon={ZoomIn}
            label="Zoom in"
            tip="Zoom in (+)"
            size="sm"
            disabled={loadError || effectiveScale >= MAX_ZOOM - 1e-4}
            data-testid="image-zoom-in"
            onClick={() => setZoom((prev) => stepZoom(prev === 'fit' ? effectiveScale : prev, 1))}
          />
          <Button
            size="sm"
            variant="ghost"
            className={cx('og-imageview__preset', zoom === 'fit' && 'og-imageview__preset--active')}
            aria-pressed={zoom === 'fit'}
            data-testid="image-zoom-fit"
            data-tip="Fit to view (0)"
            disabled={loadError}
            onClick={() => setZoom('fit')}
          >
            Fit
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className={cx('og-imageview__preset', zoom === 1 && 'og-imageview__preset--active')}
            aria-pressed={zoom === 1}
            data-testid="image-zoom-actual"
            data-tip="Actual size (1)"
            disabled={loadError}
            onClick={() => setZoom(1)}
          >
            100%
          </Button>
        </div>
      </div>
    </div>
  )
}
