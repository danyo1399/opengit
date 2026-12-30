import { app, BrowserWindow, Notification } from 'electron'
import { promises as fs } from 'node:fs'
import type { NotificationSource, SystemNotificationInput } from '../shared/notifications'
import { recordActivityError } from './activity'
import { logger } from './log'
import { broadcast } from './rpc'

const log = logger('notifications')

/** Keep active Electron Notification instances alive until closed or clicked so GC cannot drop handlers. */
const activeNotifications = new Set<Notification>()

/** Remember source metadata by notification id so clicks route to Bots or primary accurately. */
const MAX_TRACKED_NOTIFICATION_SOURCES = 500
const notificationSources = new Map<string, NotificationSource | undefined>()

type NotificationClickHandler = (id: string, source: NotificationSource | undefined) => void | Promise<void>
let clickHandler: NotificationClickHandler | null = null

/** Register a role-aware OS notification click router (wired by `index.ts`). */
export function setNotificationClickHandler(handler: NotificationClickHandler | null): void {
  clickHandler = handler
}

function rememberNotificationSource(id: string, source: NotificationSource | undefined): void {
  if (notificationSources.has(id)) notificationSources.delete(id)
  notificationSources.set(id, source)
  while (notificationSources.size > MAX_TRACKED_NOTIFICATION_SOURCES) {
    const oldest = notificationSources.keys().next().value
    if (oldest === undefined) break
    notificationSources.delete(oldest)
  }
}

function focusFallbackWindow(): void {
  if (process.env.OPENGIT_HIDDEN_WINDOW === '1') return
  if (process.platform === 'darwin') app.focus({ steal: true })
  const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

/** Route an OS notification click by id using its remembered source metadata. */
export async function handleSystemNotificationClick(id: string, explicitSource?: NotificationSource): Promise<void> {
  const source = explicitSource ?? notificationSources.get(id)
  if (clickHandler) {
    await clickHandler(id, source)
    return
  }
  focusFallbackWindow()
  broadcast('notification:clicked', { id })
}

/**
 * Post an operating system notification, or write to `OPENGIT_NOTIFICATIONS_LOG`
 * when running under automated E2E tests.
 */
export async function showSystemNotification(input: SystemNotificationInput): Promise<void> {
  rememberNotificationSource(input.id, input.source)

  const testLog = process.env.OPENGIT_NOTIFICATIONS_LOG
  if (testLog) {
    await fs.appendFile(testLog, `${JSON.stringify(input)}\n`, 'utf8')
    return
  }

  if (process.env.OPENGIT_HIDDEN_WINDOW === '1') return
  if (!Notification.isSupported()) {
    log.debug('system notifications not supported on this platform')
    return
  }

  const notification = new Notification({
    title: input.title,
    body: input.body,
  })
  activeNotifications.add(notification)

  const release = () => activeNotifications.delete(notification)
  notification.on('show', () => {
    log.debug('system notification shown', { id: input.id })
  })
  notification.on('close', release)
  notification.on('failed', (_event, error) => {
    release()
    const hint =
      process.platform === 'darwin' && error.includes('UNErrorDomain')
        ? 'macOS notifications require a signed app bundle and notification permission in System Settings -> Notifications.'
        : undefined
    log.warn('system notification failed', { id: input.id, error, ...(hint ? { hint } : {}) })
    recordActivityError({ label: 'System notification', detail: input.title, error: hint ? `${error}\n${hint}` : error })
  })
  notification.on('click', () => {
    release()
    void handleSystemNotificationClick(input.id, input.source)
  })

  notification.show()
}
