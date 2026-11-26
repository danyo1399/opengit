import { useState } from 'react'
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Info, X, XCircle } from 'lucide-react'
import { useUi, type Toast, type ToastKind } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'

const ICONS: Record<ToastKind, typeof Info> = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  error: XCircle,
}

function ToastItem({ toast }: { toast: Toast }) {
  const [expanded, setExpanded] = useState(false)
  const dismiss = useUi((state) => state.dismissToast)
  const Icon = ICONS[toast.kind]
  return (
    <div className={cx('og-toast', `og-toast--${toast.kind}`)} role={toast.kind === 'error' ? 'alert' : 'status'}>
      <Icon className="og-btn__icon" style={{ marginTop: 6 }} aria-hidden />
      <div className="og-toast__message">
        {toast.message}
        {toast.detail &&
          (expanded ? (
            <div className="og-toast__detail">{toast.detail}</div>
          ) : (
            <button type="button" className="og-btn og-btn--ghost og-btn--sm" onClick={() => setExpanded(true)}>
              <ChevronRight className="og-btn__icon" aria-hidden />
              Details
            </button>
          ))}
      </div>
      {toast.detail && expanded && (
        <button type="button" className="og-icon-btn og-icon-btn--sm" aria-label="Collapse details" onClick={() => setExpanded(false)}>
          <ChevronDown className="og-btn__icon" aria-hidden />
        </button>
      )}
      <button type="button" className="og-icon-btn og-icon-btn--sm" aria-label="Dismiss" onClick={() => dismiss(toast.id)}>
        <X className="og-btn__icon" aria-hidden />
      </button>
    </div>
  )
}

/** Notifications stacked at the bottom centre of the window. */
export function ToastHost() {
  const toasts = useUi((state) => state.toasts)
  return (
    <div className="og-toasts">
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} />
      ))}
    </div>
  )
}
