/**
 * Reusable Display / Zoom control for the Remote Web client.
 * Rendered directly inside the chat overflow sheet (`variant="menu"`) and inside
 * a mobile-friendly bottom-sheet / modal (`DisplayZoomSheet`) opened from the
 * Bots list topbar.
 */
import { useEffect } from 'react'
import { Minus, Plus, RotateCcw, X } from 'lucide-react'
import { cx } from '@renderer/util/cx'
import {
  canZoomIn,
  canZoomOut,
  formatZoomPercent,
  isDefaultZoom,
  REMOTE_ZOOM_MAX_PERCENT,
  REMOTE_ZOOM_MIN_PERCENT,
} from '../displayZoom'
import { useRemoteBots } from '../store'

export function DisplayZoomControl({ variant = 'sheet' }: { variant?: 'sheet' | 'menu' }) {
  const zoomPercent = useRemoteBots((state) => state.zoomPercent)
  const zoomOut = useRemoteBots((state) => state.zoomOut)
  const zoomIn = useRemoteBots((state) => state.zoomIn)
  const resetZoom = useRemoteBots((state) => state.resetZoom)

  const outEnabled = canZoomOut(zoomPercent)
  const inEnabled = canZoomIn(zoomPercent)
  const isDefault = isDefaultZoom(zoomPercent)
  const formatted = formatZoomPercent(zoomPercent)

  return (
    <div
      className={cx('rw-zoom-control', variant === 'menu' && 'rw-zoom-control--menu')}
      role="group"
      aria-label="Display zoom"
      data-testid="remote-zoom-control"
    >
      <div className="rw-zoom-control__header">
        <span className="rw-zoom-control__label">Display zoom</span>
        {variant === 'sheet' && (
          <span className="rw-zoom-control__range">
            {REMOTE_ZOOM_MIN_PERCENT}%–{REMOTE_ZOOM_MAX_PERCENT}%
          </span>
        )}
      </div>

      {variant === 'sheet' && (
        <p className="rw-zoom-control__hint">
          Adjust the interface size for this browser. Saved automatically across reloads.
        </p>
      )}

      <div className="rw-zoom-control__row">
        <div className="rw-zoom-control__stepper">
          <button
            type="button"
            className="rw-btn rw-zoom-control__step-btn"
            aria-label="Zoom out"
            title="Zoom out"
            disabled={!outEnabled}
            data-testid="remote-zoom-out"
            onClick={zoomOut}
          >
            <Minus className="rw-icon" aria-hidden />
          </button>
          <span
            className="rw-zoom-control__value"
            aria-live="polite"
            aria-atomic="true"
            data-testid="remote-zoom-value"
          >
            {formatted}
          </span>
          <button
            type="button"
            className="rw-btn rw-zoom-control__step-btn"
            aria-label="Zoom in"
            title="Zoom in"
            disabled={!inEnabled}
            data-testid="remote-zoom-in"
            onClick={zoomIn}
          >
            <Plus className="rw-icon" aria-hidden />
          </button>
        </div>

        <button
          type="button"
          className="rw-btn rw-btn--sm rw-zoom-control__reset"
          aria-label="Reset zoom to 100%"
          title="Reset zoom to 100%"
          disabled={isDefault}
          data-testid="remote-zoom-reset"
          onClick={resetZoom}
        >
          <RotateCcw className="rw-icon-xs" aria-hidden />
          <span>Reset</span>
        </button>
      </div>
    </div>
  )
}

export function DisplayZoomSheet({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return (
    <div
      className="rw-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Display zoom"
      data-testid="remote-zoom-sheet"
      onClick={onClose}
    >
      <div className="rw-sheet rw-sheet--sm" onClick={(e) => e.stopPropagation()}>
        <div className="rw-sheet__head">
          <h2>Display zoom</h2>
          <button
            type="button"
            className="rw-icon-btn"
            aria-label="Close display zoom"
            data-testid="remote-zoom-close"
            onClick={onClose}
          >
            <X className="rw-icon" aria-hidden />
          </button>
        </div>
        <div className="rw-sheet__body">
          <DisplayZoomControl variant="sheet" />
        </div>
      </div>
    </div>
  )
}
