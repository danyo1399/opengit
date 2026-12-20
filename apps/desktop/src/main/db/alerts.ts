/**
 * In-memory cache and broadcaster for main-to-renderer database alerts.
 *
 * Caching alerts here guarantees startup migration failures, newer-version
 * guards, or auto-restores are never missed even if a database opens before
 * the renderer mounts its event listener.
 */
import type { DatabaseAlert } from '../../shared/notifications'

const MAX_ALERTS = 50

const alerts: DatabaseAlert[] = []
let broadcaster: ((alert: DatabaseAlert) => void) | null = null

/** Connect a listener that forwards newly recorded database alerts to open windows. */
export function setDatabaseAlertBroadcaster(fn: ((alert: DatabaseAlert) => void) | null): void {
  broadcaster = fn
}

/** Cache a database alert (deduplicating by `id`) and forward it to the renderer. */
export function recordDatabaseAlert(alert: DatabaseAlert): DatabaseAlert {
  const existingIndex = alerts.findIndex((item) => item.id === alert.id)
  if (existingIndex >= 0) {
    alerts[existingIndex] = alert
  } else {
    alerts.push(alert)
    if (alerts.length > MAX_ALERTS) {
      alerts.splice(0, alerts.length - MAX_ALERTS)
    }
  }
  broadcaster?.(alert)
  return alert
}

/** Return cached database alerts in chronological order (oldest first). */
export function listDatabaseAlerts(): DatabaseAlert[] {
  return [...alerts]
}

/** Clear all cached database alerts (primarily for tests). */
export function clearDatabaseAlerts(): void {
  alerts.splice(0)
}
